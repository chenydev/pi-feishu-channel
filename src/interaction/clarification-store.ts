/**
 * 澄清/选择提问（`feishu_ask`）的记录。
 *
 * 发出卡片后支持有界等待（`waitForAnswer`，默认 60 秒；`0` = 纯异步）：
 * - 等待期间作答：答案直接作为工具结果交回，模型在同一轮继续；
 * - 超时或用户先发了别的消息：结束等待，卡片**保持可点**，之后的作答作为新消息（标「补充作答」）进入会话；
 * - 每条记录绑定 token / 会话 / 群 / 卡片消息，跨群、旧卡、伪造值、无效选项一律拒绝；
 * - 一张卡只能答一次；回 `skip`、同一会话发出新提问、会话重置（/new、切工作区）时旧卡失效；兜底有效期默认 24 小时；
 * - 记录落盘，重启后卡片仍然能点（等待器只活在当前进程内，重启后自然走异步路径）。
 * 与工具审批**完全独立**：选择只是一条普通消息，不授予任何工具权限。
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { atomicWriteJson } from "../runtime/atomic-file.js";
import {
	answeredCardFor,
	buildAnsweredCard,
	buildClarificationCard,
	buildClarificationResultCard,
	checkboxName,
	clarificationAnswersText,
	clarificationAnswerText,
	clarificationTextFallback,
	formatAnswer,
	isAtomicClarificationCard,
	lateAnswerNote,
	questionsOfRecord,
	skippedCardFor,
	stripChoiceDecoration,
} from "./clarification-cards.js";

export {
	answeredCardFor,
	buildAnsweredCard,
	buildClarificationCard,
	buildClarificationResultCard,
	checkboxName,
	clarificationAnswersText,
	clarificationAnswerText,
	clarificationTextFallback,
	formatAnswer,
	isAtomicClarificationCard,
	lateAnswerNote,
	questionsOfRecord,
	skippedCardFor,
	stripChoiceDecoration,
};

/** 一张卡里的一个问题。 */
export interface ClarificationQuestion {
	/** 稳定的键（q1、q2…）：表单控件的 name 和回传值都用它。 */
	id: string;
	question: string;
	options: string[];
	/** 可以选多个（多选控件 + 「提交」一次回传）。 */
	multiSelect?: boolean;
	/** 推荐哪些选项（下标）：卡片上打 ⭐，并在题下写一句为什么。 */
	recommended?: number[];
	/** 为什么推荐这些（一两句，显示在题目标题下面）。 */
	reason?: string;
	/**
	 * 允许自填（表单里的输入框）。表单卡本来就每题都带自填框；
	 * 这个字段的作用是**把单题单选也拉进表单**（否则它就是「点一下即答」的按钮卡）。
	 */
	allowOther?: boolean;
}

/** 用户对一道题的作答。 */
export interface ClarificationAnswer {
	question: string;
	/** 选中的选项（多选时多个）。 */
	choices: string[];
	/** 自己填的内容（`allowOther` 且填了才有）。 */
	other?: string;
}

export interface ClarificationRecord {
	/** 见 `ClarificationRequest.radio`。 */
	radio?: boolean;
	id: string;
	token: string;
	conversationKey: string;
	chatId: string;
	threadId?: string;
	chatType: "p2p" | "group" | "topic";
	/** 提问那一轮的发起人。 */
	askerId?: string;
	/** 第一题的问题与选项（v1 字段：单题快路径与旧记录都靠它）。 */
	question: string;
	options: string[];
	/** 一卡多题；单题时为空（用上面的 question/options）。 */
	questions?: ClarificationQuestion[];
	/** 用折叠面板收纳每道题（飞书客户端 ≥ 7.9；低版本只显示占位）。 */
	panels?: boolean;
	cardMessageId?: string;
	createdAt: number;
	expiresAt: number;
	/**
	 * 工具的等待曾经没拿到答案就结束了（超时，或用户先发了别的消息）。之后再作答，
	 * 答案只能作为新消息到达，要标成「补充作答」。字段名沿用旧称（已落盘）。
	 */
	timedOutAt?: number;
}

export interface ClarificationRequest {
	/**
	 * 单题单选时用「勾选式单选」：选项是复选框，点一下即答（不用按钮）。
	 * 视觉上更像表单，长选项换行比按钮好看；点击后照样走 `clarify` 那条路径。
	 */
	radio?: boolean;
	conversationKey: string;
	chatId: string;
	threadId?: string;
	chatType?: "p2p" | "group" | "topic";
	askerId?: string;
	question?: string;
	options?: string[];
	/** 单题形态下的多选 / 自填 / 推荐（等价于把它们写在 questions[0] 上）。 */
	multiSelect?: boolean;
	allowOther?: boolean;
	recommended?: number[];
	reason?: string;
	/** 用折叠面板收纳每道题（飞书客户端 ≥ 7.9；`false` = 平铺）。 */
	panels?: boolean;
	/** 一卡多题（1-4 题）。给了这个就忽略上面的 question/options；`id` 缺省按 q1、q2… 生成。 */
	questions?: Array<Omit<ClarificationQuestion, "id"> & { id?: string }>;
}

/**
 * 用户「直接打字」时的判定结果。
 *
 * 三种情况必须分开（学 hermes）：**数字/选项原文是答案**；**长得像选择但无效**（"9"、错逗号列表）
 * 要保留提问让用户重试；**其它散文**是「先说了别的」—— 照常进会话，提问**保留**（和 hermes 不同，见 ADR）。
 * 只有 `skip` 关键字才作废这张卡。
 */
export type ClarifyTextOutcome =
	| { kind: "none" }
	| { kind: "answered"; record: ClarificationRecord; choice: string; waiterActive: boolean; late: boolean }
	| { kind: "invalid_selection"; record: ClarificationRecord; reason: string }
	| { kind: "prose"; record: ClarificationRecord; waiterActive: boolean }
	| { kind: "skipped"; record: ClarificationRecord };

/** `waitForAnswer` 的结局。超时**不**删记录：卡片继续有效，用户之后还能点。 */
export type ClarifyWaitOutcome =
	| { kind: "answered"; record: ClarificationRecord; answers: ClarificationAnswer[] }
	| { kind: "timeout" }
	/** 用户没作答、先发了别的消息：等待结束，记录保留（卡片仍可点）。 */
	| { kind: "interrupted" }
	| { kind: "cancelled" }
	| { kind: "dropped"; reason: string };

export interface ClarificationStoreDeps {
	/** 落盘文件；不设时只在内存里（测试用）。 */
	file?: string;
	/** 卡片有效期（毫秒，默认 24 小时；0 = 不设上限，只在新提问 / 会话重置时失效）。 */
	ttlMs?: number;
	onAudit?: (event: { clarificationId: string; conversationKey: string; question: string; decision: string; choice?: string; operatorOpenId?: string }) => void;
	now?: () => number;
}

export const DEFAULT_CLARIFY_TTL_MS = 24 * 3_600_000;
/** `feishu_ask` 默认等多久（`clarify.waitMs` 没配时）。 */
export const DEFAULT_CLARIFY_WAIT_MS = 60_000;
/** 模型按次指定 `waitSeconds` 的上限（配置的 `clarify.waitMs` 更大时以配置为准）。 */
export const MAX_CLARIFY_WAIT_MS = 10 * 60_000;

/**
 * 这次 `feishu_ask` 实际等多久。
 *
 * - 模型给的 `waitSeconds` 要封顶：它是模型随手填的参数，填个 86400 就能让这一轮挂一整天，
 *   会话队列跟着堵住，只能 `/stop`。上限取 `MAX_CLARIFY_WAIT_MS` 与配置值中较大的那个 ——
 *   管理员明确配了更长的等待，模型可以用到那么长。
 * - 无论来源，都要短于工具空闲超时（留 5 秒余量）：等待期间工具没有输出，超过它整轮会被中止，
 *   用户看到的是「工具已 N 分钟没有输出」而不是「还没作答」。
 */
export function resolveClarifyWaitMs(input: { waitSeconds?: number; configWaitMs?: number; toolIdleTimeoutMs?: number }): { waitMs: number; clamped: boolean } {
	const configured = Math.max(0, input.configWaitMs ?? DEFAULT_CLARIFY_WAIT_MS);
	let waitMs = configured;
	let clamped = false;
	if (input.waitSeconds !== undefined) {
		const requested = Math.max(0, Math.round(input.waitSeconds * 1000));
		const cap = Math.max(MAX_CLARIFY_WAIT_MS, configured);
		waitMs = Math.min(requested, cap);
		clamped = requested > cap;
	}
	const idle = input.toolIdleTimeoutMs ?? 0;
	if (idle > 0 && waitMs > idle - 5_000) {
		waitMs = Math.max(0, idle - 5_000);
		clamped = true;
	}
	return { waitMs, clamped };
}
const MAX_OPTIONS = 4;
const STORE_VERSION = 1;

export class ClarificationStore {
	private records = new Map<string, ClarificationRecord>();
	/**
	 * 「等待用户作答」的等待器，按记录 id 索引。
	 *
	 * 为什么是回调而不是 Promise 存在记录上：记录会落盘、会被新提问覆盖、会在重启后重新加载，
	 * 而等待器只活在当前进程里。两者分开存，重启时记录还在、等待器自然没了（退化成异步路径）。
	 */
	private waiters = new Map<string, (outcome: ClarifyWaitOutcome) => void>();
	private readonly now: () => number;
	private readonly ttlMs: number;

	constructor(private deps: ClarificationStoreDeps = {}) {
		this.now = deps.now ?? Date.now;
		this.ttlMs = Math.max(0, deps.ttlMs ?? DEFAULT_CLARIFY_TTL_MS);
		this.load();
	}

	/** 新建一次提问：同一会话里还没答的旧提问一并失效（只认最新的那张卡）。 */
	create(input: ClarificationRequest): ClarificationRecord {
		const questions = normalizeQuestions(input);
		const options = questions[0]!.options;
		for (const old of [...this.records.values()]) {
			if (old.conversationKey === input.conversationKey) this.drop(old, "superseded");
		}
		this.pruneExpired();
		const now = this.now();
		const record: ClarificationRecord = {
			id: randomUUID(), token: randomUUID(),
			conversationKey: input.conversationKey, chatId: input.chatId,
			...(input.threadId ? { threadId: input.threadId } : {}),
			chatType: input.chatType ?? "group",
			...(input.askerId ? { askerId: input.askerId } : {}),
			question: questions[0]!.question, options,
			questions,
			...(requestsNoPanels(input) ? { panels: false } : {}),
			...(input.radio ? { radio: true } : {}),
			createdAt: now, expiresAt: this.ttlMs > 0 ? now + this.ttlMs : Number.MAX_SAFE_INTEGER,
		};
		this.records.set(record.id, record);
		this.persist();
		return record;
	}

	/** 记录卡片消息 id（卡片发送成功后调用）。 */
	attachCard(id: string, cardMessageId: string | undefined): boolean {
		const record = this.records.get(id);
		if (!record || !cardMessageId) return false;
		record.cardMessageId = cardMessageId;
		this.persist();
		return true;
	}

	/** 卡片没发出去（改用文字提问）：删掉记录。 */
	discard(id: string): void {
		const record = this.records.get(id);
		if (record) this.drop(record, "card_failed");
	}

	/**
	 * 处理一次点击。先校验卡片本身（失效 / 跨群 / 旧卡 / 无效选项），再交给 `authorize` 判断点击人能不能作答
	 * （返回拒绝原因，或 undefined 表示可以）；都通过才消费这张卡。
	 */
	decide(input: {
		id: string; token: string; messageId: string; chatId: string; operatorOpenId: string; choice: string;
	}, authorize: (record: ClarificationRecord) => string | undefined = () => undefined): { ok: boolean; reason: string; record?: ClarificationRecord; waiterActive?: boolean } {
		const record = this.records.get(input.id);
		if (!record) return { ok: false, reason: "这个提问已过期，直接回复文字即可" };
		if (this.now() > record.expiresAt) {
			this.drop(record, "expired");
			return { ok: false, reason: "这个提问已过期，直接回复文字即可" };
		}
		if (input.token !== record.token) return { ok: false, reason: "提问上下文不匹配" };
		if (record.cardMessageId && input.messageId !== record.cardMessageId) return { ok: false, reason: "提问上下文不匹配" };
		if (input.chatId !== record.chatId) return { ok: false, reason: "该提问不属于当前会话" };
		if (!record.options.includes(input.choice)) return { ok: false, reason: "无效选项" };
		const refused = authorize(record);
		if (refused) return { ok: false, reason: refused };
		this.records.delete(record.id);
		const waiterActive = this.settle(record.id, { kind: "answered", record, answers: [{ question: record.question, choices: [input.choice] }] });
		this.persist();
		this.deps.onAudit?.({
			clarificationId: record.id, conversationKey: record.conversationKey, question: record.question,
			decision: "answered", choice: input.choice, operatorOpenId: input.operatorOpenId,
		});
		return { ok: true, reason: `已选择：${input.choice}`, record, waiterActive };
	}

	/** 按卡片消息找记录（表单提交的回调里不一定带得回 value）。 */
	findByMessage(messageId: string): ClarificationRecord | undefined {
		for (const record of this.records.values()) if (record.cardMessageId === messageId) return record;
		return undefined;
	}

	/** 这道题是不是多选（记录里缺省 = 单选）。 */
	questionsOf(record: ClarificationRecord): ClarificationQuestion[] {
		return record.questions?.length ? record.questions : [{ id: "q1", question: record.question, options: record.options }];
	}

	/**
	 * 表单提交：一次校验整张卡的所有问题。
	 *
	 * 校验顺序与 `decide` 一致（卡片有效 → 点击人有权限 → 作答合法），区别是：
	 * - 表单回传的是「题号 → 值」的映射，按记录里的题目逐题校验，不信任任何未声明的题号/选项；
	 * - 允许「只选了选项」或「只自己填」，也可以两者都有；
	 * - 多选值可以是字符串数组。
	 */
	decideForm(input: {
		messageId: string; chatId: string; operatorOpenId: string; values: Record<string, unknown>;
		id?: string; token?: string;
	}, authorize: (record: ClarificationRecord) => string | undefined = () => undefined): {
		ok: boolean; reason: string; record?: ClarificationRecord; answers?: ClarificationAnswer[]; waiterActive?: boolean;
	} {
		const record = input.id ? this.records.get(input.id) : this.findByMessage(input.messageId);
		if (!record) return { ok: false, reason: "这个提问已过期，直接回复文字即可" };
		if (this.now() > record.expiresAt) {
			this.drop(record, "expired");
			return { ok: false, reason: "这个提问已过期，直接回复文字即可" };
		}
		if (input.token !== undefined && input.token !== record.token) return { ok: false, reason: "提问上下文不匹配" };
		if (record.cardMessageId && input.messageId !== record.cardMessageId) return { ok: false, reason: "提问上下文不匹配" };
		if (input.chatId !== record.chatId) return { ok: false, reason: "该提问不属于当前会话" };
		const refused = authorize(record);
		if (refused) return { ok: false, reason: refused };

		const answers: ClarificationAnswer[] = [];
		for (const question of this.questionsOf(record)) {
			// 只认题目里声明过的选项：伪造 / 未声明的值在 pickedOptions 里就被丢掉了
			const picked = pickedOptions(input.values, question);
			const otherRaw = input.values[`${question.id}__other`];
			const other = typeof otherRaw === "string" ? otherRaw.trim().slice(0, 500) : "";
			if (picked.length === 0 && !other) return { ok: false, reason: `还有问题没作答：${question.question}` };
			if (picked.length > 1 && !question.multiSelect) {
				// 说清「勾了哪几个」：toast 只闪一下，用户得知道回去取消哪一个
				return { ok: false, reason: `「${question.question}」只能选一个，现在勾了 ${picked.length} 个（${picked.join("、")}）—— 取消其中一个再提交` };
			}
			answers.push({ question: question.question, choices: picked, ...(other ? { other } : {}) });
		}
		this.records.delete(record.id);
		const waiterActive = this.settle(record.id, { kind: "answered", record, answers });
		this.persist();
		this.deps.onAudit?.({
			clarificationId: record.id, conversationKey: record.conversationKey, question: record.question,
			decision: "answered", choice: answers.map((answer) => [...answer.choices, ...(answer.other ? [answer.other] : [])].join("、")).join("；"),
			operatorOpenId: input.operatorOpenId,
		});
		return { ok: true, reason: "已提交", record, answers, waiterActive };
	}

	/** 会话重置（/new、切工作区）→ 该会话的提问全部失效。 */
	cancelConversation(conversationKey: string): number {
		let cancelled = 0;
		for (const record of [...this.records.values()]) {
			if (record.conversationKey !== conversationKey) continue;
			this.drop(record, "conversation_reset");
			cancelled += 1;
		}
		return cancelled;
	}

	/**
	 * 等用户作答（工具里用）。`ms <= 0` 不等待。
	 *
	 * 超时**不删记录**：卡片继续有效，用户之后还能点（那时走异步路径）。`signal` 触发（`/stop`、
	 * 桥关闭）时立刻返回 cancelled，同样保留记录。
	 */
	waitForAnswer(id: string, ms: number, signal?: AbortSignal): Promise<ClarifyWaitOutcome> {
		const record = this.records.get(id);
		if (!record) return Promise.resolve({ kind: "dropped", reason: "missing" });
		if (ms <= 0) return Promise.resolve({ kind: "timeout" });
		if (signal?.aborted) return Promise.resolve({ kind: "cancelled" });
		return new Promise<ClarifyWaitOutcome>((resolve) => {
			let done = false;
			const finish = (outcome: ClarifyWaitOutcome): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.waiters.delete(id);
				resolve(outcome);
			};
			const timer = setTimeout(() => {
				// 超时：留痕（之后作答要标成「补充作答」），记录本身保留
				if (this.records.has(id)) {
					const current = this.records.get(id)!;
					current.timedOutAt = this.now();
					this.persist();
				}
				finish({ kind: "timeout" });
			}, ms);
			(timer as { unref?: () => void }).unref?.();
			const onAbort = (): void => finish({ kind: "cancelled" });
			signal?.addEventListener("abort", onAbort, { once: true });
			this.waiters.set(id, finish);
		});
	}

	/** 这个会话里有没有正在等作答的提问（`withinMs` 内提问的才算，避免会话永久占位）。 */
	pendingRecentCount(conversationKey: string, withinMs: number): number {
		const now = this.now();
		let count = 0;
		for (const record of this.records.values()) {
			if (record.conversationKey !== conversationKey) continue;
			if (now - record.createdAt > withinMs) continue;
			count += 1;
		}
		return count;
	}

	/** 让等待器落定（记录已删除时调用）。返回「刚才是否真有人在等」。 */
	private settle(id: string, outcome: ClarifyWaitOutcome): boolean {
		const waiter = this.waiters.get(id);
		if (!waiter) return false;
		waiter(outcome);
		return true;
	}

	/**
	 * 用户直接打字时的判定（对应 hermes 的三分法）。
	 *
	 * 只认「单题」：多题表单需要每题各一个值，靠自由文本猜不可靠 —— 那种情况当散文处理。
	 * `skip` 关键字显式跳过（作废记录），用户不用点卡片也能脱身。
	 *
	 * 散文**不作废**提问：用户常常是在补充说明、问一句或者说「等下我看看」，作废会让他想答时卡片已经没了。
	 * 但工具不能接着等 —— 那条消息要等工具结束才送得进这一轮（pi 的 steer 在工具结束后投递），
	 * 所以等待器以 `interrupted` 落定、记录打上 `timedOutAt`，之后的作答按「补充作答」走。
	 * 防误点靠的是：新提问作废旧卡、迟到的答案带「补充作答」标记、有效期。
	 */
	attemptTextResponse(conversationKey: string, text: string): ClarifyTextOutcome {
		let record: ClarificationRecord | undefined;
		for (const candidate of this.records.values()) {
			if (candidate.conversationKey === conversationKey) { record = candidate; break; }
		}
		if (!record) return { kind: "none" };
		const raw = String(text ?? "").trim();
		if (!raw) return { kind: "none" };
		if (raw.toLowerCase() === SKIP_WORD) {
			this.drop(record, "skipped");
			return { kind: "skipped", record };
		}
		const questions = this.questionsOf(record);
		if (questions.length > 1) return this.interrupt(record);
		const question = questions[0]!;
		const matched = matchChoiceText(raw, question);
		if (matched === "invalid") {
			return { kind: "invalid_selection", record, reason: `没听懂「${truncateText(raw)}」—— 回编号、选项原文，或直接说你的答案` };
		}
		if (matched === undefined) {
			// 形状不像选择（或是自由文本）：只有「只能从选项里选」的题才算散文；能自填的题当自填答案。
			if (!question.allowOther) return this.interrupt(record);
			const choice = raw.slice(0, 500);
			return this.consume(record, choice, { other: choice });
		}
		return this.consume(record, matched);
	}

	/** 用户先说了别的：提问保留；正在等的工具结束等待（记为没等到答案）。 */
	private interrupt(record: ClarificationRecord): ClarifyTextOutcome {
		const waiterActive = this.settle(record.id, { kind: "interrupted" });
		if (waiterActive) {
			record.timedOutAt = this.now();
			this.persist();
			this.deps.onAudit?.({ clarificationId: record.id, conversationKey: record.conversationKey, question: record.question, decision: "interrupted" });
		}
		return { kind: "prose", record, waiterActive };
	}

	/** 消费记录（文本作答）：删记录 → 落定等待器 → 审计。 */
	private consume(record: ClarificationRecord, choice: string, extra: { other?: string } = {}): ClarifyTextOutcome {
		const late = Boolean(record.timedOutAt);
		this.records.delete(record.id);
		const waiterActive = this.settle(record.id, {
			kind: "answered", record,
			answers: [{ question: record.question, choices: extra.other ? [] : [choice], ...(extra.other ? { other: extra.other } : {}) }],
		});
		this.persist();
		this.deps.onAudit?.({
			clarificationId: record.id, conversationKey: record.conversationKey, question: record.question,
			decision: "answered_text", choice,
		});
		return { kind: "answered", record, choice, waiterActive, late };
	}

	pendingCount(): number { return this.records.size; }

	/** 诊断快照（不含 token/question 全文）。 */
	snapshot(): Array<{ id: string; conversationKey: string; options: number; expiresAt: number }> {
		return [...this.records.values()].map((record) => ({
			id: record.id, conversationKey: record.conversationKey, options: record.options.length, expiresAt: record.expiresAt,
		}));
	}

	/**
	 * 清掉已过期的提问。
	 *
	 * 过期记录原来只在下一次访问到它时（点卡片）才删：没人点的提问会一直留在内存里，
	 * 长驻进程按「每天提过几次问」累积。`load()` 在启动时会滤掉过期项，这里补上运行期的清理。
	 */
	private pruneExpired(): void {
		const now = this.now();
		let pruned = 0;
		for (const record of [...this.records.values()]) {
			if (record.expiresAt >= now) continue;
			this.records.delete(record.id);
			pruned += 1;
			this.deps.onAudit?.({ clarificationId: record.id, conversationKey: record.conversationKey, question: record.question, decision: "expired" });
		}
		if (pruned > 0) this.persist();
	}

	private drop(record: ClarificationRecord, reason: string): void {
		this.records.delete(record.id);
		this.settle(record.id, { kind: "dropped", reason });
		this.persist();
		this.deps.onAudit?.({ clarificationId: record.id, conversationKey: record.conversationKey, question: record.question, decision: reason });
	}

	private load(): void {
		if (!this.deps.file) return;
		try {
			const raw = JSON.parse(readFileSync(this.deps.file, "utf8")) as { records?: ClarificationRecord[] };
			const now = this.now();
			for (const record of raw?.records ?? []) {
				if (typeof record?.id !== "string" || typeof record.token !== "string" || typeof record.conversationKey !== "string"
					|| typeof record.chatId !== "string" || !Array.isArray(record.options) || typeof record.expiresAt !== "number") continue;
				if (record.expiresAt < now) continue;
				this.records.set(record.id, record);
			}
		} catch {
			// 文件不存在/损坏都当作空表：最坏是旧卡点不了，用户直接打字回复即可
			this.records.clear();
		}
	}

	private persist(): void {
		if (!this.deps.file) return;
		try {
			atomicWriteJson(this.deps.file, { version: STORE_VERSION, records: [...this.records.values()] });
		} catch {
			// 写盘失败只影响重启后旧卡能不能点，不影响本次
		}
	}
}

/** 调用方显式要求平铺（老客户端没有折叠面板）。 */
function requestsNoPanels(input: ClarificationRequest): boolean {
	return (input as { panels?: boolean }).panels === false;
}

/** 题目上限：一张卡塞太多题会很长，且没人愿意一次答十几道。 */
const MAX_QUESTIONS = 4;

/**
 * 从表单回传值里还原「这道题选了哪些选项」。
 *
 * 两种控件形态都要认：
 * - 按题聚合的值（`values[q1] = "A"` 或 `["A","B"]`，下拉/多选下拉）；
 * - 每个选项一个复选框（`values["q1__opt0"] = true`，当前卡片用的形态）。
 * 复选框按**位置**还原：选项文本可以带空格标点，不适合当键。
 */
function pickedOptions(values: Record<string, unknown>, question: ClarificationQuestion): string[] {
	const out: string[] = [];
	const aggregated = values[question.id];
	const entries = Array.isArray(aggregated) ? aggregated : typeof aggregated === "string" && aggregated ? [aggregated] : [];
	for (const entry of entries) {
		// 下拉控件的值可能是 {value} 包装
		const value = typeof entry === "object" && entry ? (entry as { value?: unknown }).value : entry;
		if (typeof value === "string" && question.options.includes(value) && !out.includes(value)) out.push(value);
	}
	for (const [index, option] of question.options.entries()) {
		if (values[checkboxName(question.id, index)] === true && !out.includes(option)) out.push(option);
	}
	return out;
}

/**
 * 把两种入参统一成题目数组：`questions`（多题）或 `question` + `options`（单题）。
 * 校验放在这里，工具层只负责把用户输入转成结构化形式。
 */
function normalizeQuestions(input: ClarificationRequest): ClarificationQuestion[] {
	// 单题形态（question + options）也要带上顶层的 multiSelect / recommended / reason，
	// 否则「单题多选」会被悄悄降级成按钮卡。
	const raw = (input.questions?.length
		? input.questions
		: [{
			id: "q1",
			question: input.question ?? "",
			options: input.options ?? [],
			...(input.multiSelect ? { multiSelect: true } : {}),
			...(input.allowOther ? { allowOther: true } : {}),
			...(input.recommended ? { recommended: input.recommended } : {}),
			...(input.reason ? { reason: input.reason } : {}),
		}]) as ClarificationQuestion[];
	if (raw.length > MAX_QUESTIONS) throw new Error(`一次最多问 ${MAX_QUESTIONS} 个问题`);
	const seen = new Set<string>();
	return raw.map((item, index) => {
		const id = item.id && !seen.has(item.id) ? item.id : `q${index + 1}`;
		seen.add(id);
		const question = String(item.question ?? "").trim().slice(0, 500);
		if (!question) throw new Error("问题不能为空");
		const options = (item.options ?? []).map((option) => String(option).trim()).filter(Boolean).slice(0, MAX_OPTIONS);
		if (options.length < 2) throw new Error("每题至少需要 2 个选项");
		const recommended = Array.isArray(item.recommended)
			? item.recommended.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value >= 0 && value < options.length)
			: [];
		const reason = typeof item.reason === "string" ? item.reason.trim().slice(0, 300) : "";
		return {
			id, question, options,
			...(item.multiSelect ? { multiSelect: true } : {}),
			...(item.allowOther ? { allowOther: true } : {}),
			...(recommended.length > 0 ? { recommended } : {}),
			...(recommended.length > 0 && reason ? { reason } : {}),
		};
	});
}

/** 用户显式打字跳过这道题。 */
const SKIP_WORD = "skip";

/** 提示里回显用户输入时的截断（不把整段话贴回去）。 */
function truncateText(text: string): string {
	return text.length > 20 ? `${text.slice(0, 20)}…` : text;
}

/**
 * 把一段打字内容匹配成选项：命中返回选项原文，`"invalid"` 表示「像选择但无效」，`undefined` 表示不像选择。
 *
 * 只认两种形状：**纯数字编号**、**与选项原文完全一致**（忽略大小写与卡片装饰）。多选额外接受
 * 「1,3」「1 3」这种逗号/空格分隔的数字列表；其中任一项无效就整条判为无效（不要"部分生效"）。
 */
function matchChoiceText(text: string, question: ClarificationQuestion): string | "invalid" | undefined {
	const options = question.options;
	const matchLabel = (candidate: string): string | undefined => {
		const wanted = stripChoiceDecoration(candidate).toLowerCase();
		for (const option of options) {
			if (stripChoiceDecoration(option).toLowerCase() === wanted) return option;
		}
		return undefined;
	};
	const trimmed = text.trim();
	if (!question.multiSelect) {
		if (/^\d+$/u.test(trimmed)) {
			const index = Number(trimmed) - 1;
			return index >= 0 && index < options.length ? options[index]! : "invalid";
		}
		return matchLabel(trimmed);
	}
	// 多选：逗号分隔，或全数字的空格分隔
	const tokens = trimmed.includes(",")
		? trimmed.split(",").map((token) => token.trim()).filter(Boolean)
		: (() => {
			const parts = trimmed.split(/\s+/u);
			return parts.length > 1 && parts.every((part) => /^\d+$/u.test(part)) ? parts : null;
		})();
	if (!tokens) {
		if (/^\d+$/u.test(trimmed)) {
			const index = Number(trimmed) - 1;
			return index >= 0 && index < options.length ? options[index]! : "invalid";
		}
		const single = matchLabel(trimmed);
		return single;
	}
	const picked: string[] = [];
	for (const token of tokens) {
		if (/^\d+$/u.test(token)) {
			const index = Number(token) - 1;
			if (index < 0 || index >= options.length) return "invalid";
			picked.push(options[index]!);
			continue;
		}
		const label = matchLabel(token);
		if (!label) return "invalid";
		picked.push(label);
	}
	return picked.length > 0 ? picked.join("、") : "invalid";
}
