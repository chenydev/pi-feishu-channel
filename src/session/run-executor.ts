/**
 * 单轮执行器 —— 从 ConversationManager 拆出的 `runOne`（一次 agent run 的完整生命周期：
 * 进度消息、流式卡片、事件订阅、空闲/总时长计时、最终交付、失败通知、收尾清账）。
 *
 * 会话表、队列、调度和命令都不在这里；执行器只通过 `RunHost` 访问管理器的少量能力，
 * 便于单独阅读和测试 "一轮是怎么跑完的"。
 */
import { chmodSync } from "node:fs";
import type { ResolvedTurnResources } from "../inbound/resource-resolver.js";
import { adaptAgentEvent } from "../outbound/agent-event-adapter.js";
import type { LiveChannel } from "../outbound/live-channel.js";
import { createRunMetrics, elapsedMs as metricsElapsedMs, recordUsage, stripMarkdown } from "../outbound/run-metrics.js";
import { safeCutIndex } from "../outbound/markdown-chunks.js";
import { StreamingCard } from "../outbound/streaming-card.js";
import type { RateBudget } from "../runtime/rate-budget.js";
import type { DeliveryTarget, PiImageContent } from "../types.js";
import type { AgentHandle, BridgeSession, ConversationManagerDeps, QueuedMessage } from "./conversation-manager.js";
import { PROGRESS_HEARTBEAT_MS, type ProgressTracker } from "./progress-tracker.js";
import { classifyRunError, newErrorId } from "./run-errors.js";
import { RunActivity, durationLabel, modelWaitNotice, type ModelWaitNotice } from "./run-activity.js";
import { extractAssistantText, stripContextPrefix, stripInjectedPrompt } from "./text-utils.js";

type RunMetrics = ReturnType<typeof createRunMetrics>;

/** 等模型状态（自动重试、长时间没有输出）的检查间隔；文案按分钟变化，这里只决定提示出现得多及时。 */
const MODEL_WAIT_CHECK_MS = 10_000;

/** 执行器需要的管理器能力（全部由 ConversationManager 在构造时提供）。 */
export interface RunHost {
	ownsTurn?(sess: BridgeSession, item: QueuedMessage): boolean;
	readonly shuttingDown: boolean;
	readonly runIdleTimeoutMs: number;
	readonly runMaxDurationMs: number;
	readonly progress: ProgressTracker;
	readonly liveChannel?: LiveChannel;
	readonly rateBudget: RateBudget;
	now(): number;
	ensureAgentSession(sess: BridgeSession): Promise<AgentHandle>;
	prepareAgentInput(item: QueuedMessage, conversationKey: string): Promise<{ text: string; images?: PiImageContent[]; resources?: ResolvedTurnResources }>;
	touchRunActivity(sess: BridgeSession): void;
	footerFor(metrics: RunMetrics, sess: BridgeSession): string;
	rememberSentFooter(footer: string): void;
	recordRunUsage(sess: BridgeSession, item: QueuedMessage, metrics: RunMetrics): Promise<void>;
	removeProcessingReaction(sess: BridgeSession, item: QueuedMessage): Promise<void>;
	clearPending(item: QueuedMessage): void;
	/** 取出 pi 侧尚未执行的 steer 文本（并清空）；老 SDK 不支持时返回 undefined。 */
	drainPiSteerQueue?(sess: BridgeSession): string[] | undefined;
	notify(chatId: string, text: string, opts?: { replyTo?: string; threadId?: string }, dedupeKey?: string, laneKey?: string, kind?: "error" | "notify"): Promise<boolean>;
}

export class RunExecutor {
	constructor(private readonly deps: ConversationManagerDeps, private readonly host: RunHost) {}

	async run(sess: BridgeSession, item: QueuedMessage): Promise<void> {
		// `/stop` 只对它按下时那一轮有效（回执也是这么说的：排队中的后续任务照常执行）。
		// 上一轮收尾期间（记用量、撤销审批卡、清理资源）到达的 `/stop` 会把标记留在会话上，
		// 下一条排队任务就会被当成「用户主动停止」—— 不加完成表情、错误路径按已取消处理。
		sess.stopRequested = false;
		const logMeta = (meta: Record<string, unknown> = {}): Record<string, unknown> => ({
			messageId: item.messageId,
			conversationKey: sess.conversationKey,
			runId: item.runId,
			...meta,
		});
		sess.lastActivityAt = this.host.now();
		sess.lastItem = item;
		sess.run = new RunActivity(this.host.now());
		const activity = sess.run;
		let loggedStale = false;
		const isCurrent = () => {
			const reason = this.host.shuttingDown ? "shutdown" : sess.run !== activity ? "retired"
				: this.host.ownsTurn?.(sess, item) === false ? "replaced" : sess.stopRequested ? "stopped" : undefined;
			if (reason && !loggedStale) {
				loggedStale = true;
				this.deps.log?.("debug", "feishu.conv.stale_output", logMeta({ reason }));
			}
			return !reason;
		};
		sess.runIdleInfo = undefined;
		const st = this.host.progress.state(sess.conversationKey);
		// 进度消息的回复目标：轮换新消息（编辑配额用尽）时沿用，保持阅读顺序。
		st.replyTo = item.replyTo;
		st.threadId = sess.threadId ?? item.threadId;
		st.status = undefined;
		let progressTimer: ReturnType<typeof setInterval> | undefined;
		let waitTimer: ReturnType<typeof setInterval> | undefined;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let unsubscribe: (() => void) | undefined;
		let activeAgent: BridgeSession["agent"];
		let durableHandled = false;
		let runSucceeded = false;
		let runTimedOut = false;
		let modelErrorOnly = false;
		// run 级指标（模型/耗时/token/费用估算），final 页脚用。
		const metrics = createRunMetrics();
		let resolvedResources: ResolvedTurnResources | undefined;
		// 流式卡片句柄（默认关闭）。声明在 try 外，finally 里才能收尾。
		let streamCard: StreamingCard | undefined;
		// 流式卡片启用时答案是卡片；进度仍然要有一条**自己的**可编辑消息。
		// 非聊天交付目标（云文档评论）—— 没有可编辑的会话消息：不发进度/卡片/页脚。
		const external = item.deliverTo;
		const cardMode = Boolean(this.deps.config.streamingCard?.enabled && this.deps.rawRequest) && !external;
		this.deps.log?.("debug", "feishu.conv.card_mode", {
			cardMode,
			configured: Boolean(this.deps.config.streamingCard?.enabled),
			hasRawRequest: Boolean(this.deps.rawRequest),
			throttleMs: this.deps.config.streamingCard?.throttleMs,
			progressMode: this.host.progress.mode,
		});
		try {
			// 进度消息：
			// - 非卡片模式：这条消息同时是**流式草稿的载体**（首 token 前显示进度、之后变成答案），
			//   所以与进度档位无关，必须发（否则连流式吐字一起没了）；
			// - 卡片模式：答案是卡片，进度需要自己的消息 —— 旧代码用 `if (!cardMode)` 把这段整段跳过，
			//   导致开了流式卡片后**完全没有执行进度**。
			if (cardMode && this.host.progress.mode !== "off") {
				// 卡片模式懒创建（首个工具行才发），计时从现在算
				st.lazy = true;
				st.startedAt = this.host.now();
			} else if (!cardMode && !external) {
				const sent = await this.deps.sender.send(item.chatId, "🤖 正在处理…", {
					replyTo: item.replyTo,
					threadId: sess.threadId ?? item.threadId,
				});
				if (!isCurrent()) {
					if (sent.success && sent.messageId) await this.host.progress.recallStale(sent.messageId);
					return;
				}
				if (sent.success && sent.messageId) {
					st.messageId = sent.messageId;
					st.startedAt = this.host.now();
					this.host.liveChannel?.open(sess.conversationKey, sent.messageId);
					st.liveTarget = true;
				}
			}
			if (!isCurrent()) return;

			activeAgent = await this.host.ensureAgentSession(sess);
			// shutdown 可能发生在异步 session 初始化完成之后、prompt 开始之前。
			if (this.host.shuttingDown || sess.agent !== activeAgent) throw new Error("bridge shutting down");

			if (!isCurrent()) return;
			// 流式/完成事件：从 subscribe 事件提取回复文本（pi SDK 的 prompt() 返回值
			// 结构不可靠，pi-feishu-link 同样走事件通道：message_update.text_delta 累积、
			// message_end.content 完整提取）。
			let streamedText = "";
			// 卡片用累积文本：`streamedText` 会在每轮 message_end/turn_end 清空
			// （多轮工具场景只保留最后一轮作为最终答案），但卡片要展示"到目前为止的全部输出"，
			// 所以单独维护一份不清空的累积值 —— 否则卡片永远只拿到空串（实测 deltaCount=1053 而 streamedLen=0）。
			let cardText = "";
			let deltaCount = 0;
			// 埋点：模型真实输出窗口（用来把「模型慢」和「卡片拖慢」分开）
			let firstDeltaAt: number | undefined;
			let lastDeltaAt: number | undefined;
			let lastEndText = "";
			let agentError: string | undefined;
			let sentFromEvent = false;
			// 等模型状态：写进卡片（正文末尾）和进度消息的状态行；收到任何事件后重新判断，多半就清掉了。
			let waitNotice: ModelWaitNotice | undefined;
			let quietLogged = false;
			const refreshWaitNotice = (): void => {
				if (!isCurrent()) return;
				const next = sess.run ? modelWaitNotice(sess.run, this.host.now(), this.host.runIdleTimeoutMs) : undefined;
				if (next?.text === waitNotice?.text) return;
				waitNotice = next;
				if (next?.kind === "quiet" && !quietLogged) {
					quietLogged = true;
					this.deps.log?.("warn", "feishu.conv.model_quiet", logMeta({ chatId: sess.chatId, quietMs: this.host.now() - (sess.run?.lastEventAt ?? 0) }));
				}
				st.status = next?.text;
				streamCard?.update(next ? (cardText ? `${cardText}\n\n${next.text}` : next.text) : cardText || "正在处理…");
				void this.host.progress.render(sess, st);
			};
			const preparedInput = await this.host.prepareAgentInput(item, sess.conversationKey);
			const injectedPrompt = preparedInput.text;
			resolvedResources = preparedInput.resources;
			if (!isCurrent()) return;
			const sendReply = async (text: string, needsReview = false): Promise<void> => {
				if (!isCurrent()) return;
				if (sentFromEvent || !text.trim()) return;
				try {
					this.deps.log?.("debug", "feishu.conv.send_reply_start", logMeta({ chatId: sess.chatId, textLen: text.length }));
					// 模型偶发复述注入的引用块/提示：剥离后发送
					const cleaned = stripInjectedPrompt(text, injectedPrompt);
					if (!cleaned.trim()) {
						// 纯引用残留（无实际内容）：静默跳过，不报错
						this.deps.log?.("debug", "feishu.conv.empty_after_strip", logMeta({ chatId: sess.chatId }));
						durableHandled = true;
						return;
					}
					if (external) {
						const delivered = await this.deliverExternal(external, cleaned, item);
						if (delivered) { sentFromEvent = true; durableHandled = true; }
						return;
					}
					// 回复挂用户消息（hermes: reply_to = source.message_id）；
					// 话题会话发送到话题（threadId 优先会话级，其次消息级）
					const liveMessageId = await this.host.liveChannel?.claimFinalTarget(sess.conversationKey);
					if (!isCurrent()) return;
					const sendOpts = {
						replyTo: item.replyTo,
						threadId: sess.threadId ?? item.threadId,
						editMessageId: liveMessageId,
					};
					let envelopeId: string | undefined;
					const res = this.deps.durableOutbox
						? (() => {
							const ids = this.deps.durableOutbox!.enqueue(sess.chatId, cleaned, sendOpts, {
								dedupeKey: `${item.messageId}:final`, laneKey: sess.conversationKey, kind: "final",
								...(needsReview ? { needsReview: true } : {}),
							});
							envelopeId = ids[0];
							return { success: ids.length > 0, messageId: undefined, error: undefined, fallback: undefined };
						})()
						: await this.deps.sender.send(sess.chatId, cleaned, sendOpts);
					if (res.success) {
						sentFromEvent = true;
						durableHandled = true;
						if (liveMessageId) st.messageId = undefined;
					}
					this.deps.log?.("info", "feishu.conv.reply_sent", logMeta({
						chatId: sess.chatId,
						envelopeId,
						success: res.success,
						sentMessageId: res.messageId,
						error: res.error,
						fallback: res.fallback,
						textLen: text.trim().length,
					}));
				} catch (err) {
					this.deps.log?.("error", "feishu.conv.send_error", logMeta({
						chatId: sess.chatId,
						error: err instanceof Error ? err.message : String(err),
					}));
				}
			};
			unsubscribe = activeAgent.subscribe((ev) => {
				if (!isCurrent()) return;
				// 任何事件都算「有产出」：先记下在跑什么工具（决定空闲时限），再重置空闲计时器
				sess.run?.record(ev, this.host.now());
				this.host.touchRunActivity(sess);
				// message_update 风暴降噪：只打非 text_delta 的 update（tool 事件等）
				const evType = (ev as { type?: string })?.type ?? "?";
				if (evType === "message_update") {
					const ame = (ev as { assistantMessageEvent?: { type?: string } })?.assistantMessageEvent;
					if (ame?.type === "text_delta") {
						// 静默：纯流式文本
					} else {
						this.deps.log?.("debug", "feishu.conv.event", logMeta({
							chatId: sess.chatId,
							type: evType,
							sub: ame?.type ?? (ev as { delta?: unknown }).delta !== undefined ? "delta" : "other",
						}));
					}
				} else {
					this.deps.log?.("debug", "feishu.conv.event", logMeta({
						chatId: sess.chatId,
						type: evType,
					}));
				}
				const adapted = adaptAgentEvent(ev);
				if (adapted?.type === "retry_start") {
					this.deps.log?.("warn", "feishu.conv.model_retry", logMeta({
						chatId: sess.chatId, attempt: adapted.attempt, maxAttempts: adapted.maxAttempts,
						delayMs: adapted.delayMs, error: adapted.errorMessage.slice(0, 300),
					}));
				}
				refreshWaitNotice();
				// 工具进度：订阅回调本来就在会话上下文里（不用猜 sessionId），
				// 因此这是主路径；`pi.on` 全局钩子是退路，两边靠 toolCallId 去重。
				if (adapted?.type === "tool_start") {
					this.host.progress.append(sess, adapted.toolName, adapted.args, adapted.toolCallId);
					return;
				}
				if (adapted?.type === "tool_end") {
					// 追加式日志：结束不改写已落地的行；只记失败次数（终态摘要）
					if (adapted.isError) st.toolErrors += 1;
					return;
				}
				if (adapted?.type === "text_delta") {
					deltaCount += 1;
					const nowMs = this.host.now();
					firstDeltaAt ??= nowMs;
					lastDeltaAt = nowMs;
					streamedText += adapted.delta;
					cardText += adapted.delta;
					this.host.liveChannel?.append(sess.conversationKey, adapted.delta);
					streamCard?.update(cardText);
					return;
				}
				if (adapted?.type === "message_end") {
					// 关键：user 消息也会触发 message_end（role=user），须先检查 role
					// （对齐 pi-feishu-link handleMessageEnd 的 role==='assistant' 检查）。
					// 多轮 agent：工具轮（stopReason=toolUse）也会 message_end——
					// 只记最后一轮文本，prompt() resolve（= agent 全部结束）后统一发送，
					// 避免中间轮文本（如"好的，再展开一层…"）被当最终回复发出。
					if (adapted.role !== "assistant") return;
					// assistant 用量按 messageId 去重后累加（跨工具多轮，重投不重复）
					recordUsage(metrics, {
						messageId: adapted.messageId, provider: adapted.provider,
						model: adapted.model, usage: adapted.usage,
					});
					if (adapted.stopReason === "error") {
						agentError = adapted.errorMessage?.trim() || "模型未返回具体错误信息";
						this.deps.log?.("error", "feishu.conv.agent_error_event", logMeta({
							chatId: sess.chatId,
							error: agentError,
							agentMessageId: adapted.messageId,
						}));
					} else {
						// SDK 重试可能在错误轮后补发成功轮；最终成功结果应清除暂存错误。
						agentError = undefined;
					}
					const text = adapted.text;
					this.deps.log?.("debug", "feishu.conv.message_end_extract", logMeta({
						chatId: sess.chatId,
						textLen: text?.length ?? 0,
						agentMessageId: adapted.messageId,
					}));
					if (text) lastEndText = text;
					streamedText = ""; // 新一轮从零累积
					return;
				}
				// 思考摘要仅在开启时累积（不持久化完整 reasoning）
				if (adapted?.type === "reasoning_delta" && this.deps.config.progress?.showThinking) {
					st.thinking = `${st.thinking ?? ""}${adapted.delta}`.slice(-500);
				}
				if (adapted?.type === "turn_end" && adapted.text) {
					lastEndText = adapted.text;
					streamedText = "";
				}
			});

			// 组装提示词（回复链路可见性）——对齐 hermes 的回复注入格式：
			// `[Replying to: "原文"]` 方括号元信息（非对话内容，模型不易复述）；
			// 区分回复自己消息 vs 回复他人消息；原文截断 500、占位转 @。
			// 启用时先建流式卡片；失败就静默降级（下面走原文本通道）
			if (cardMode) {
				streamCard = new StreamingCard({
					rawRequest: (opts) => { const rr = this.deps.rawRequest; if (!rr) throw new Error("rawRequest unavailable"); return rr(opts); },
					log: (level, message, meta) => this.deps.log?.(level, message, meta),
					throttleMs: this.deps.config.streamingCard?.throttleMs,
					printFrequencyMs: this.deps.config.streamingCard?.printFrequencyMs,
					printStep: this.deps.config.streamingCard?.printStep,
					budget: this.host.rateBudget,
					budgetScope: sess.conversationKey,
				});
				const started = await streamCard.start({
					chatId: sess.chatId,
					replyTo: item.replyTo,
					threadId: sess.threadId ?? item.threadId,
				}, "正在处理…", { withMetrics: this.deps.config.footer.enabled });
				if (!started) streamCard = undefined;
			}

			if (!isCurrent()) return;
			// 周期刷新进度消息（增量更新：长时间处理时持续展示耗时与工具状态）
			progressTimer = setInterval(() => {
				if (!isCurrent()) return;
				void this.host.progress.render(sess, st);
			}, PROGRESS_HEARTBEAT_MS);
			waitTimer = setInterval(refreshWaitNotice, MODEL_WAIT_CHECK_MS);
			waitTimer.unref?.();

			// 双计时器：
			// - 空闲计时器：每次事件重置；长时间无产出才判卡死（默认 10 分钟）
			// - 总时长上限：仅当显式配置 > 0 时生效（默认不限，避免长任务被硬杀）
			const timeout = new Promise<never>((_, reject) => {
				sess.runIdleReject = reject;
				this.host.touchRunActivity(sess);
				if (this.host.runMaxDurationMs > 0) {
					timeoutTimer = setTimeout(() => reject(new Error("run max duration exceeded")), this.host.runMaxDurationMs);
				}
			});
			const result = await Promise.race([activeAgent.prompt(injectedPrompt, preparedInput.images), timeout]);
			if (!isCurrent()) return;
			if (agentError) {
				// 模型侧错误（限流、上下文超限、提供方 5xx）不代表会话坏了 ——
				// 不必 dispose 整个会话（下一条消息重建要重新发现全部扩展与技能）。
				modelErrorOnly = true;
				throw new Error(agentError);
			}

			// 最终发送：最后一轮 message_end 文本优先，其次流式累积/返回值
			// 超长回答（开启时）正文只放开头，全文作为 .md 附件经持久 outbox 发送
			const answer = lastEndText || streamedText.trim() || extractAssistantText(result);
			const rawText = external ? answer : this.maybeReplyAsFile(answer, item, sess);
			// 评论区回复不带页脚（那是给聊天用的运行指标）
			const footer = external ? "" : this.host.footerFor(metrics, sess);
			// 卡片模式：页脚走**独立元素**（分割线 + 小号淡色块），不拼进答案正文
			const footerBlock = footer.replace(/^———\n/, "");
			// 留一份本轮快照，`/feishu usage` 用（会话被回收后自然消失）
			sess.lastRun = {
				...(metrics.model ? { model: metrics.model } : {}),
				tokens: { ...metrics.usage },
				cost: metrics.cost,
				hasCost: metrics.hasCost,
				elapsedMs: metricsElapsedMs(metrics),
			};
			// 文本通道不解析 markdown、也没有分割线元素：同一份页脚落到纯文本前要先剥标记
			// 与 `———` 标记（那是给卡片/引用剥离用的内部标记，不是给人看的字面内容）
			const footerPlain = footer ? stripMarkdown(footer.replace(/^———\n/, "")) : "";
			if (footerPlain) this.host.rememberSentFooter(footerPlain);
			const text = rawText && footerPlain ? `${rawText}\n\n${footerPlain}` : rawText;
			this.deps.log?.("info", "feishu.conv.stream_stats", logMeta({
				chatId: sess.chatId,
				deltaCount,
				streamedLen: streamedText.length,
				lastEndLen: lastEndText.length,
				textLen: text?.length ?? 0,
				cardActive: Boolean(streamCard),
				modelWindowMs: firstDeltaAt && lastDeltaAt ? lastDeltaAt - firstDeltaAt : 0,
				modelCharsPerSec: firstDeltaAt && lastDeltaAt && lastDeltaAt > firstDeltaAt
					? Math.round((cardText.length / ((lastDeltaAt - firstDeltaAt) / 1000)) * 10) / 10 : 0,
			}));
			let cardDelivered = false;
			let needsReview = false;
			if (streamCard && text && rawText && rawText.length > streamCard.maxCharsLimit &&
				this.deps.config.streamingCard?.continuation && this.deps.durableOutbox) {
				if (!isCurrent()) return;
				const continuation = await streamCard.prepareHandoff();
				if (!isCurrent()) return;
				if (continuation) {
					try {
						const ids = this.deps.durableOutbox.enqueue(sess.chatId, text, {
							replyTo: item.replyTo, threadId: sess.threadId ?? item.threadId,
						}, { dedupeKey: `${item.messageId}:final`, laneKey: sess.conversationKey, kind: "final", continuation });
						if (ids.length) {
							streamCard.commitHandoff();
							durableHandled = cardDelivered = true;
						}
					} catch (error) {
						this.deps.log?.("warn", "feishu.conv.send_error", logMeta({
							chatId: sess.chatId, stage: "continuation", error: error instanceof Error ? error.message : String(error),
						}));
					}
					if (!cardDelivered) {
						// 原子入队未成功，改用同一去重键登记全文。两次都失败时保留 pending。
						await sendReply(text);
						if (!isCurrent()) return;
						if (!durableHandled) {
							const warning = "⚠️ 完整回答未能保存到投递队列，以下仅为开头。请联系管理员检查队列容量和磁盘。\n\n";
							const room = streamCard.maxCharsLimit - warning.length;
							const cut = safeCutIndex(rawText, room);
							await streamCard.abandon(warning + (cut <= room ? rawText.slice(0, cut) : ""));
							return;
						}
						await streamCard.abandon("长回答已转为普通消息投递。");
					}
					streamCard = undefined;
				}
			}
			if (streamCard && text) {
				// 卡片承载最终答案：成功则不再重复发文本（失败则落回下面的 durable 文本通道）。
				// 正文与页脚分开传：页脚是元信息，写进独立元素（见 StreamingCard.finish）。
				cardDelivered = await streamCard.finish(rawText || text, footerBlock ? { metrics: footerBlock } : undefined);
				if (!isCurrent()) return;
				if (cardDelivered && streamCard.sentMessageId) {
					this.deps.onCardDelivered?.(streamCard.sentMessageId, sess.conversationKey, rawText || text);
				}
				if (cardDelivered && streamCard.overflowed) {
					// 卡片只放得下前段 —— 全文走 durable 文本通道（分片、可重试），
					// 交付成功与否以它为准，而不是以"卡片写成功"为准。
					this.deps.log?.("info", "feishu.stream_card.overflow_to_text", logMeta({ chatId: sess.chatId, textLen: text.length }));
					cardDelivered = false;
					await sendReply(text);
				} else if (cardDelivered) {
					// 卡内容已由飞书侧持久化，等价于「final 已交付」；
					// 必须同时置 durableHandled，否则待处理记录不会 ack，重启后会把同一条消息重放成重复任务。
					durableHandled = true;
				} else {
					needsReview = streamCard.needsReview;
					if (!needsReview) this.deps.log?.("warn", "feishu.stream_card.fallback_to_text", logMeta({ chatId: sess.chatId }));
				}
				streamCard = undefined;
			}
			if (text && !cardDelivered && !sentFromEvent) await sendReply(text, needsReview);
			else if (!text) durableHandled = true;
			if (!isCurrent()) return;
			runSucceeded = true;
			this.autoName(activeAgent, item);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const isRunTimeout = msg === "run idle timeout" || msg === "run max duration exceeded";
			if (isRunTimeout) runTimedOut = true;
			if (activeAgent && sess.agent === activeAgent && !modelErrorOnly) {
				if (isRunTimeout) {
					try { await activeAgent.abort(); } catch { /* best effort */ }
				}
				try { await activeAgent.dispose(); } catch { /* best effort */ }
				sess.agent = undefined;
				sess.sessionId = undefined;
			}
			if (sess.stopRequested) {
				// 用户主动 /stop：确认消息由命令路径负责，当前 turn 不再伪装成执行错误。
				durableHandled = true;
				this.deps.log?.("info", "feishu.conv.run_cancelled_by_user", logMeta({ chatId: sess.chatId }));
			} else if (this.host.shuttingDown) {
				// shutdown/abort 不是面向用户的执行失败；pending 保留供重启恢复。
				this.deps.log?.("info", "feishu.conv.run_cancelled_by_shutdown", logMeta({
					chatId: sess.chatId,
					messageId: item.messageId,
					conversationKey: sess.conversationKey,
				}));
			} else {
				// 卡片还在：失败说明直接写进卡片（用户正盯着的就是它），写不进去再另发文字。
				// 卡片内容由飞书持久化，和 final 一样算已交付。
				const deliverFailure = async (text: string, dedupeKey: string): Promise<boolean> => {
					if (external) return this.deliverExternal(external, text, item);
					const card = streamCard;
					streamCard = undefined;
					if (card && await card.abandon(text)) return true;
					if (!isCurrent()) return false;
					return this.host.notify(sess.chatId, text, {
						replyTo: item.replyTo,
						threadId: sess.threadId ?? item.threadId,
					}, dedupeKey, sess.conversationKey, "error");
				};
				if (isRunTimeout) {
					// 说明「多久没动静」而不是「总共跑了多久」——两者语义不同，用户需要能区分；也说清卡在工具还是模型
					const info = sess.runIdleInfo as BridgeSession["runIdleInfo"];
					const idleLabel = durationLabel(info?.idleMs ?? this.host.runIdleTimeoutMs);
					const timeoutText = msg !== "run idle timeout"
						? "任务超过配置的最长执行时间，已中止。"
						: info?.phase === "tool"
							? `工具 ${info.tool ?? ""} 已 ${idleLabel}没有输出，已中止（不是总时长限制）。确实需要更久的话把 runToolIdleTimeoutMs 调大。`
							: `已 ${idleLabel}没有收到模型的任何输出，已中止（不是总时长限制）。多半是模型服务卡住了，可以 /retry；需要的话把 runIdleTimeoutMs 调大。`;
					durableHandled = await deliverFailure(timeoutText, `${item.messageId}:timeout`);
				} else {
					// 原始错误只进日志；群里给类别文案 + 下一步建议 + 错误编号
					const errorId = newErrorId(this.host.now());
					const classified = classifyRunError(msg, errorId);
					this.deps.log?.("error", "feishu.conv.run_error", logMeta({ chatId: sess.chatId, error: msg, errorId, category: classified.category }));
					durableHandled = await deliverFailure(classified.text, `${item.messageId}:error`);
				}
			}
		} finally {
			const steered = sess.steered.splice(0);
			// 判断每条 steer 有没有真的被执行：
			// - pi 侧队列还在 = 一定没执行（run 已结束，队列里的东西没人管了）；
			// - 老 SDK 拿不到队列时按 turn 边界，但要求这轮**确实有过** turn 结束事件：
			//   一个事件都没有的会话（老 SDK、不吐事件的实现）看不出真假，保守按「已消费」处理，
			//   宁可维持旧行为也不要凭猜测重复执行。
			// 按出现次数核对：两条文本相同的 steer 只执行了一条时，队列里只剩一份，只能退回一条
			const leftoverSteers = this.host.drainPiSteerQueue?.(sess);
			const turnEndsAtEnd = sess.run?.turnEnds ?? 0;
			const unconsumed = (steeredItem: QueuedMessage): boolean => {
				if (leftoverSteers === undefined) return turnEndsAtEnd > 0 && turnEndsAtEnd <= (steeredItem.steeredAtTurnEnds ?? 0);
				const at = steeredItem.steerText ? leftoverSteers.lastIndexOf(steeredItem.steerText) : -1;
				if (at < 0) return false;
				leftoverSteers.splice(at, 1);
				return true;
			};
			const requeued = sess.stopRequested
				? [] // /stop：用户明确取消当前任务，并入的消息一并作废
				: steered.filter((steeredItem) => !runSucceeded || unconsumed(steeredItem));
			if (requeued.length > 0) {
				// 当前 run 异常时，已并入当前轮的 steer 降级为独立 FIFO turn，避免静默丢失。
				sess.queue.unshift(...requeued);
			}
			if (streamCard) {
				// run 异常结束时收尾卡片，避免它永远停在「正在处理…」
				await streamCard.abandon(runSucceeded ? "已完成" : "任务已中止，未产出最终答案。").catch(() => {});
				streamCard = undefined;
			}
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (sess.runIdleTimer) { clearTimeout(sess.runIdleTimer); sess.runIdleTimer = undefined; }
			sess.runIdleReject = undefined;
			sess.run = undefined;
			if (progressTimer) clearInterval(progressTimer);
			if (waitTimer) clearInterval(waitTimer);
			try { unsubscribe?.(); } catch { /* best effort */ }
			// 先取快照：下面会把 stopRequested 复位，之后再读它就永远是 false。
			const stopped = Boolean(sess.stopRequested);
			// 退回队列的那些不算「完成」，不能同时确认它们的待处理记录
			const completedSteers = stopped ? steered : steered.filter((steeredItem) => !requeued.includes(steeredItem));
			await Promise.allSettled([
				this.host.removeProcessingReaction(sess, item),
				this.host.progress.finish(sess, st, runSucceeded ? "ok" : stopped ? "stopped" : "failed"),
				...completedSteers.map((steeredItem) => this.host.removeProcessingReaction(sess, steeredItem)),
				...requeued.map((steeredItem) => this.restoreProcessingReaction(sess, steeredItem)),
			]);
			// 结束要有明确标记（先撤 Typing / +1 再加，避免同时显示"处理中"和结果）：
			// 成功 → 完成表情；失败 → 失败表情。用户主动 /stop 与关闭重启两样都不加。
			if (runSucceeded && !stopped) await this.markDone([item, ...completedSteers]);
			else if (!runSucceeded && !stopped && !this.host.shuttingDown) await this.markFailed(item);
			if (durableHandled || stopped) {
				this.host.clearPending(item);
				for (const steeredItem of completedSteers) this.host.clearPending(steeredItem);
			}
			sess.stopRequested = false;
			// run 退出后未决审批一律失效（旧卡不得再授予 session/always 权限）。
			this.deps.onApprovalInvalidate?.({
				conversationKey: sess.conversationKey,
				runId: item.runId,
				reason: runSucceeded ? "completed" : stopped ? "stopped" : this.host.shuttingDown ? "shutdown" : runTimedOut ? "timeout" : "failed",
			});
			try { resolvedResources?.cleanup(); } catch { /* best effort */ }
			try { await this.host.recordRunUsage(sess, item, metrics); } catch { /* 记账失败不影响交付 */ }
			// Pi 以 0644 创建会话文件，而它含对话全文 —— 每轮结束收紧一次（幂等、便宜）
			try { chmodSync(sess.sessionFile, 0o600); } catch { /* 文件可能还没落盘 */ }
		}
	}

	/** 交付到非聊天目标（失败只记日志；返回是否送达）。 */
	private async deliverExternal(target: DeliveryTarget, text: string, item: QueuedMessage): Promise<boolean> {
		if (!this.deps.deliverExternal) return false;
		try {
			const ok = await this.deps.deliverExternal(target, text);
			this.deps.log?.(ok ? "info" : "warn", "feishu.conv.external_delivered", { messageId: item.messageId, kind: target.kind, ok, textLen: text.length });
			return ok;
		} catch (error) {
			this.deps.log?.("error", "feishu.conv.external_delivery_failed", { messageId: item.messageId, kind: target.kind, error: error instanceof Error ? error.message : String(error) });
			return false;
		}
	}

	/** 超长回答转文件（可选能力提供；没有时原样返回）。返回要在正文/卡片里展示的文本。 */
	private maybeReplyAsFile(text: string | undefined, item: QueuedMessage, sess: BridgeSession): string | undefined {
		if (!text || !this.deps.replyAsFile) return text;
		return this.deps.replyAsFile({
			text, messageId: item.messageId, chatId: sess.chatId, conversationKey: sess.conversationKey,
			replyTo: item.replyTo, threadId: sess.threadId ?? item.threadId,
		});
	}

	/**
	 * 会话第一轮成功后自动命名（首条消息前 20 字，不额外调用模型）。
	 * 用户 /name 过的名字优先（已有名字就不动）。
	 */
	private autoName(agent: AgentHandle | undefined, item: QueuedMessage): void {
		if (!agent?.setSessionName || agent.sessionName?.()) return;
		const name = stripContextPrefix(item.text).replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 20);
		if (!name) return;
		try { agent.setSessionName(name); } catch { /* 命名失败无所谓 */ }
	}


	private async markFailed(item: QueuedMessage): Promise<void> {
		await this.addResultReaction([item], this.deps.config.reaction?.failureEmoji ?? "CrossMark");
	}

	/** 这一轮成功结束：主消息和并入的消息都打完成表情。 */
	private async markDone(items: QueuedMessage[]): Promise<void> {
		await this.addResultReaction(items, this.deps.config.reaction?.doneEmoji);
	}

	/** 结果表情加在每条原始消息上（合批的几条都加，不只是带「处理中」的那条）；合成消息不加。 */
	private async addResultReaction(items: QueuedMessage[], emoji: string | undefined): Promise<void> {
		const reactions = this.deps.reactions;
		if (!emoji || !this.deps.config.reaction?.enabled || !reactions) return;
		const ids = new Set(items.filter((item) => !item.synthetic)
			.flatMap((item) => item.sourceMessageIds?.length ? item.sourceMessageIds : [item.messageId])
			.filter(Boolean));
		await Promise.allSettled([...ids].map((id) => reactions.add(id, emoji))); // 表情失败不影响交付
	}

	/**
	 * 并入的消息退回队列重跑：+1 换回「处理中」（它已不属于任何一轮）。
	 * 关闭时只撤不加：队列不再执行，重启恢复时会重新加。
	 */
	private async restoreProcessingReaction(sess: BridgeSession, item: QueuedMessage): Promise<void> {
		const reaction = this.deps.config.reaction;
		if (!reaction?.steerEmoji || !reaction.enabled || !this.deps.reactions || item.synthetic) return;
		await this.host.removeProcessingReaction(sess, item);
		if (this.host.shuttingDown) return;
		try { item.emojiReactionId = await this.deps.reactions.add(item.messageId, reaction.processingEmoji) ?? ""; } catch { /* best effort */ }
	}
}
