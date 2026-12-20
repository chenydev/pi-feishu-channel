/**
 * 会话生命周期辅助：空闲句柄回收、群模式切换释放、优雅关闭、启动恢复、撤回取消与会话文件路径决策。
 *
 * 与 `session-views.ts` / `history-ops.ts` 一样，通过显式传入的宿主状态操作会话表，
 * 让 `ConversationManager` 主干聚焦于入站路由与单轮执行编排。
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { FeishuInboundMessage, ReloadSummary } from "../types.js";
import { buildConversationKey } from "./conversation-key.js";
import type { ConversationPointer, ConversationStore } from "./conversation-store.js";
import type { PendingStore } from "./pending-store.js";
import type { ProgressTracker } from "./progress-tracker.js";
import type { SessionTable } from "./session-table.js";
import type { BridgeSession, ConversationManagerDeps, QueuedMessage, ResetOutcome } from "./session-types.js";

/**
 * 决定会话文件 —— 有持久指针则用它；否则用确定性路径并写入 generation=1。
 * 首次采用确定性路径时写指针失败只记日志：不得因此指向其他会话。
 */
export function resolveSessionFile(
	sessionDir: string,
	key: string,
	inMemorySuffix: string | undefined,
	pointer: ConversationPointer | undefined,
	store: ConversationStore | undefined,
	log?: ConversationManagerDeps["log"],
): string {
	if (pointer) return pointer.sessionFile;
	const sessionFile = join(sessionDir, `${key.replace(/[^a-zA-Z0-9_-]/g, "_")}${inMemorySuffix ?? ""}.jsonl`);
	if (store) {
		try {
			store.set({ conversationKey: key, sessionFile, generation: 1 });
		} catch (error) {
			log?.("error", "feishu.conv.pointer_init_failed", {
				conversationKey: key,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return sessionFile;
}

/** 回复目标：合成消息按 replyTarget（null = 不挂回复）；真实消息就是它自己。 */
export function replyTargetOf(msg: Pick<FeishuInboundMessage, "messageId" | "replyTarget">): string | undefined {
	if (msg.replyTarget === null) return undefined;
	return msg.replyTarget ?? msg.messageId;
}

/** 有界等待：任务结束或超时即返回（不抛错；用于关闭与回收这类"尽力而为"的清理）。 */
export async function boundedWait(task: Promise<unknown>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
	try { await Promise.race([task.then(() => undefined, () => undefined), timeout]); }
	finally { if (timer) clearTimeout(timer); }
}

/** `/reload` 的回执：数量、技能增减、加载问题（各最多列 10 条）。 */
export function formatReloadSummary(summary: ReloadSummary): string {
	const list = (names: string[]) => names.length > 10 ? `${names.slice(0, 10).join("、")} 等 ${names.length} 个` : names.join("、");
	const lines = [`已重新加载：扩展 ${summary.extensions} 个、技能 ${summary.skills.length} 个、提示模板 ${summary.prompts} 个；对话历史不变`];
	if (summary.addedSkills.length) lines.push(`新增技能：${list(summary.addedSkills)}`);
	if (summary.removedSkills.length) lines.push(`移除技能：${list(summary.removedSkills)}`);
	if (summary.problems.length) {
		lines.push(`有 ${summary.problems.length} 处加载问题：`, ...summary.problems.slice(0, 10).map((problem) => `· ${problem.slice(0, 200)}`));
	}
	return lines.join("\n");
}

export interface ReclaimHost {
	sessions: SessionTable<BridgeSession>;
	activeItems: Map<string, QueuedMessage>;
	idleTtlMs: number;
	maxResidentSessions: number;
	liveChannel?: { discard(key: string): void };
	pendingApprovalCount?: (key: string) => number;
	pendingClarificationCount?: (key: string) => number;
	log?: ConversationManagerDeps["log"];
}

/** 没有在跑、排队、待审批的事，释放句柄不影响任何进行中的工作。 */
export function isSessionQuiet(host: ReclaimHost, key: string, session: BridgeSession): boolean {
	if (session.activeRun || session.creatingAgent) return false;
	if (session.queue.length > 0 || session.steered.length > 0) return false;
	if (host.activeItems.has(key)) return false;
	if ((host.pendingApprovalCount?.(key) ?? 0) > 0) return false;
	// 有提问在等作答：短时间内算忙（别把等待中的会话回收掉），超窗口后照常回收
	return (host.pendingClarificationCount?.(key) ?? 0) === 0;
}

function canReclaimSession(host: ReclaimHost, key: string, session: BridgeSession, now: number): boolean {
	if (!isSessionQuiet(host, key, session)) return false;
	const idleSince = session.lastActivityAt ?? session.createdAt;
	return now - idleSince >= host.idleTtlMs;
}

/** 回收单个会话句柄：先从索引移除，再（有界等待）dispose，失败只记日志。 */
export async function retireSessionHandle(host: ReclaimHost, key: string, session: BridgeSession): Promise<void> {
	host.sessions.delete(key);
	host.liveChannel?.discard(key);
	const agent = session.agent;
	session.agent = undefined;
	session.sessionId = undefined;
	if (!agent) return;
	await boundedWait(agent.dispose(), 3_000);
	host.log?.("info", "feishu.conv.session_reclaimed", {
		conversationKey: key,
		resident: host.sessions.size,
	});
}

/**
 * 回收空闲会话句柄（不删除 Pi 历史、pending 或 outbox）。
 * 可回收条件：无 active run、无排队/steer、无未决审批、不在初始化中，且空闲超 TTL。
 * 超过驻留上限时按 LRU 再回收一批（与 maxActiveSessions 的并发上限语义分开）。
 */
export async function reclaimIdleSessions(host: ReclaimHost, now: number): Promise<number> {
	let reclaimed = 0;
	for (const [key, session] of [...host.sessions]) {
		if (!canReclaimSession(host, key, session, now)) continue;
		await retireSessionHandle(host, key, session);
		reclaimed += 1;
	}
	// 驻留上限：仍超限则按最近活动时间升序回收（不触碰不可回收者）
	if (host.sessions.size > host.maxResidentSessions) {
		const candidates = [...host.sessions.entries()]
			.filter(([key, session]) => canReclaimSession(host, key, session, Number.POSITIVE_INFINITY))
			.sort((a, b) => (a[1].lastActivityAt ?? a[1].createdAt) - (b[1].lastActivityAt ?? b[1].createdAt));
		for (const [key, session] of candidates) {
			if (host.sessions.size <= host.maxResidentSessions) break;
			await retireSessionHandle(host, key, session);
			reclaimed += 1;
		}
	}
	return reclaimed;
}

/**
 * 会话模式变了的会话（群共享 `<chatId>` 和群里各人的 `<chatId>:u:*`）不等空闲超时，现在就释放句柄。
 */
export async function releaseChatSessions(
	host: ReclaimHost,
	changed: (chatId: string) => boolean,
): Promise<{ released: string[]; busy: string[] }> {
	const released: string[] = [];
	const busy: string[] = [];
	for (const [key, session] of [...host.sessions]) {
		if (key !== session.chatId && !key.startsWith(`${session.chatId}:u:`)) continue;
		if (!changed(session.chatId)) continue;
		if (!isSessionQuiet(host, key, session)) {
			busy.push(key);
			continue;
		}
		await retireSessionHandle(host, key, session);
		released.push(key);
	}
	return { released, busy };
}

export interface ShutdownHost {
	sessions: SessionTable<BridgeSession>;
	activeItems: Map<string, QueuedMessage>;
	progress: ProgressTracker;
	scheduler: { clearWaiting(): void; runningPumps(): Promise<unknown>[] };
	recallMessage?: (messageId: string) => Promise<boolean>;
	reactions?: ConversationManagerDeps["reactions"];
	shutdownTimeoutMs: number;
}

/** 优雅关闭：撤回所有进行中的进度消息与处理中表情，并有界等待 agent dispose 与运行中 pump 落定。 */
export async function shutdownAllSessions(host: ShutdownHost): Promise<void> {
	host.scheduler.clearWaiting();
	const tasks: Promise<unknown>[] = [];
	for (const [key, sess] of host.sessions) {
		const st = host.progress.get(key);
		if (st?.messageId && host.recallMessage) {
			const messageId = st.messageId;
			st.messageId = undefined;
			// 先 drain 再撤回，避免关闭期间还有迟到写入落到已撤回消息上。
			tasks.push((async () => {
				await host.progress.drain(messageId);
				await host.recallMessage!(messageId);
			})().catch(() => false));
		}
		for (const item of sess.queue) {
			if (item.emojiReactionId && host.reactions) {
				tasks.push(host.reactions.remove(item.messageId, item.emojiReactionId).catch(() => false));
			}
		}
		// 未开始的消息保留在 pending ledger，交给下次启动恢复；关闭期间不得继续消费。
		sess.queue.length = 0;
		const activeItem = host.activeItems.get(key);
		if (activeItem?.emojiReactionId && host.reactions) {
			tasks.push(host.reactions.remove(activeItem.messageId, activeItem.emojiReactionId).catch(() => false));
			activeItem.emojiReactionId = undefined;
		}
		if (sess.agent) {
			const agent = sess.agent;
			sess.agent = undefined;
			sess.sessionId = undefined;
			tasks.push((async () => {
				if (sess.activeRun) {
					try { await agent.abort(); } catch { /* best effort */ }
				}
				try { await agent.dispose(); } catch { /* best effort */ }
			})());
		}
	}
	host.progress.clear();
	await Promise.allSettled(tasks.map((task) => boundedWait(task, host.shutdownTimeoutMs)));
	await Promise.allSettled(host.scheduler.runningPumps().map((task) => boundedWait(task, host.shutdownTimeoutMs)));
}

export interface RecoverHost {
	pendingStore?: PendingStore;
	recoveryNotes: Map<string, string>;
	notify: (
		chatId: string,
		text: string,
		opts: { replyTo?: string; threadId?: string },
		dedupeKey: string,
		laneKey: string,
		kind: "error" | "notify",
	) => Promise<boolean>;
	route: (msg: FeishuInboundMessage, options: { pendingClaimed: boolean; conversationKey: string }) => Promise<unknown>;
	log?: ConversationManagerDeps["log"];
}

/** 启动时恢复上次中断的未完成消息（hermes resume_pending）。 */
export async function recoverPendingMessages(host: RecoverHost, maxAutoReplays: number): Promise<number> {
	const entries = host.pendingStore?.recoverable() ?? [];
	for (const e of entries) {
		const exhausted = e.replayPolicy !== "manual" && e.attempts > maxAutoReplays;
		host.log?.(exhausted ? "error" : "warn", exhausted ? "feishu.conv.recover_pending_exhausted" : "feishu.conv.recover_pending", {
			chatId: e.message.chatId, messageId: e.message.messageId, attempts: e.attempts,
		});
		if (exhausted) {
			const handled = await host.notify(
				e.message.chatId,
				`这条消息已经 ${e.attempts - 1} 次在启动恢复时中断（可能是它触发的任务让进程退出）。为避免反复重启，不再自动重跑；请确认现场后重新发送。`,
				{ replyTo: replyTargetOf(e.message), threadId: e.message.threadId },
				`${e.message.messageId}:recovery-exhausted`,
				e.conversationKey,
				"error",
			);
			if (handled) host.pendingStore?.ack(e.id);
			continue;
		}
		if (e.replayPolicy === "manual") {
			const handled = await host.notify(
				e.message.chatId,
				"上次任务在工具执行期间中断。为避免重复副作用，系统未自动重跑；请确认现场后重新发送任务。",
				{ replyTo: replyTargetOf(e.message), threadId: e.message.threadId },
				`${e.message.messageId}:recovery-manual`,
				e.conversationKey,
				"error",
			);
			host.recoveryNotes.set(e.conversationKey,
				"[系统提示：本会话上次在工具执行期间被中断。不要重新执行对话历史中未完成的工具调用；"
				+ "如果用户要求继续，先确认当前实际状态再决定下一步。]");
			if (handled) host.pendingStore?.ack(e.id);
			continue;
		}
		await host.route({ ...e.message, raw: undefined }, { pendingClaimed: true, conversationKey: e.conversationKey });
	}
	return entries.length;
}

export interface ResetHost {
	discardProgress: (key: string) => Promise<void>;
	deps: ConversationManagerDeps;
	sessions: SessionTable<BridgeSession>;
	activeItems: Map<string, QueuedMessage>;
	conversationStore?: ConversationStore;
	nextSessionSuffix: Map<string, string>;
	clearPending: (item: QueuedMessage) => void;
}

/** `/new`：切换到新会话（原子落盘新指针 → 清理队列与待处理记录 → 释放旧句柄 → 撤销旧审批卡）。 */
export async function resetConversationSession(
	host: ResetHost,
	msg: FeishuInboundMessage,
	options: { force?: boolean } = {},
): Promise<ResetOutcome> {
	const key = buildConversationKey(msg, host.deps.config);
	const session = host.sessions.get(key);
	const pending = (session?.queue.length ?? 0)
		+ (session?.steered.length ?? 0)
		+ (host.activeItems.has(key) ? 1 : 0);
	if (pending > 0 && !options.force) return { status: "busy", pending };

	const previous = host.conversationStore?.get(key);
	const previousName = session?.agent?.sessionName?.();
	const generation = (previous?.generation ?? 0) + 1;
	const base = key.replace(/[^a-zA-Z0-9_-]/g, "_");
	const sessionFile = join(host.deps.sessionDir, `${base}-${randomUUID()}.jsonl`);

	// ① 先落盘新指针：失败则不切换（否则重启会回退到旧会话）。
	if (host.conversationStore) {
		try {
			host.conversationStore.set({ conversationKey: key, sessionFile, generation });
		} catch (error) {
			host.deps.log?.("error", "feishu.conv.pointer_write_failed", {
				conversationKey: key,
				error: error instanceof Error ? error.message : String(error),
			});
			return { status: "error", reason: "会话指针写入失败" };
		}
	} else {
		// 未配置持久指针时退化为进程内的后缀（重启后仍会回退，已由日志可见）。
		host.nextSessionSuffix.set(key, `-${randomUUID()}`);
	}

	// ② force 路径：取消执行/排队中的任务，并为每条落终态（从待处理记录移除）。
	const cancelled = [...(session?.queue ?? []), ...(session?.steered ?? [])];
	if (session) {
		session.stopRequested = true;
		const active = host.activeItems.get(key);
		if (active) {
			host.activeItems.delete(key);
			host.clearPending(active);
		}
		session.queue.length = 0;
		session.steered.length = 0;
	}
	for (const item of cancelled) host.clearPending(item);

	// ③ 切运行态。
	host.sessions.delete(key);
	const cleanup = host.discardProgress(key);
	// 撤销必须早于异步 abort，否则旧卡仍可授权，迟到的清理还会撤销新会话的卡片。
	host.deps.onApprovalInvalidate?.({ conversationKey: key, reason: "reset" });
	if (session?.agent) {
		if (session.activeRun) { try { await session.agent.abort(); } catch { /* best effort */ } }
		try { await session.agent.dispose(); } catch { /* best effort */ }
		session.agent = undefined;
	}
	await cleanup;
	return {
		status: "reset", generation, cancelled: cancelled.length,
		...(previousName ? { previousName } : {}),
		hadPrevious: Boolean(previous && host.conversationStore && existsSync(previous.sessionFile)),
	};
}

export interface CancelHost {
	onApprovalInvalidate?: ConversationManagerDeps["onApprovalInvalidate"];
	sessions: SessionTable<BridgeSession>;
	activeItems: Map<string, QueuedMessage>;
	progress: ProgressTracker;
	clearPending: (item: QueuedMessage) => void;
	removeProcessingReaction: (sess: BridgeSession, item: QueuedMessage) => Promise<void>;
	log?: ConversationManagerDeps["log"];
}

/** 用户撤回消息 → 取消对应任务（排队中直接移除，执行中 abort 本轮，已并入返回 steered）。 */
export async function cancelMessageInSessions(
	host: CancelHost,
	messageId: string,
): Promise<{
	status: "none" | "dequeued" | "aborted" | "steered";
	chatId?: string; threadId?: string; conversationKey?: string; sideEffects?: boolean;
}> {
	const matches = (item: QueuedMessage) => item.messageId === messageId || (item.sourceMessageIds?.includes(messageId) ?? false);
	for (const sess of host.sessions.values()) {
		const base = { chatId: sess.chatId, threadId: sess.threadId, conversationKey: sess.conversationKey };
		const index = sess.queue.findIndex(matches);
		if (index >= 0) {
			const [item] = sess.queue.splice(index, 1);
			host.clearPending(item);
			await host.removeProcessingReaction(sess, item);
			host.log?.("info", "feishu.conv.recall_dequeued", { messageId, conversationKey: sess.conversationKey });
			return { status: "dequeued", ...base };
		}
		const active = host.activeItems.get(sess.conversationKey);
		if (active && matches(active) && sess.agent && sess.activeRun) {
			const sideEffects = (host.progress.get(sess.conversationKey)?.lines.length ?? 0) > 0;
			sess.stopRequested = true;
			host.onApprovalInvalidate?.({ conversationKey: sess.conversationKey, runId: active.runId, reason: "stopped" });
			try { await sess.agent.abort(); } catch { /* best effort */ }
			host.log?.("info", "feishu.conv.recall_aborted", { messageId, conversationKey: sess.conversationKey, sideEffects });
			return { status: "aborted", ...base, sideEffects };
		}
		if (sess.steered.some(matches)) return { status: "steered", ...base };
	}
	return { status: "none" };
}
