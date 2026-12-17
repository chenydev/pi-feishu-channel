import { randomUUID } from "node:crypto";

export type ToolDecision = "allow" | "ask" | "deny";
export type ApprovalChoice = "once" | "session" | "always" | "deny";
/** 卡片/校验的选项顺序（四档全开时的默认集合）。 */
export const ALL_APPROVAL_CHOICES: readonly ApprovalChoice[] = ["once", "session", "always", "deny"];
/** 卡片终态（用于把已发出的卡片置灰）。 */
export type ApprovalCardTerminal = "timeout" | "approved" | "denied" | "invalidated";

export type ApprovalVerdict = "approved" | "denied" | "timeout";

/**
 * 内置免审的工具：只读工具，以及 `feishu_ask`（向会话里的人提选择题：本身就在等人回答，
 * 不产生副作用、不授予任何权限，再审批一次只是让同一个人多点一下）。
 */
const SAFE_TOOLS = new Set(["read", "grep", "find", "ls", "feishu_ask"]);
const MUTATING_TOOLS = new Set(["bash", "powershell", "edit", "write"]);

export interface PendingApproval {
	id: string;
	token: string;
	conversationKey: string;
	sessionId: string;
	runId: string;
	toolCallId: string;
	toolName: string;
	paramsText: string;
	/**
	 * 为什么需要审批（来自命令级策略的判定，如"不在只读白名单"）。
	 * 参考 hermes 的 `Reason: {description}` —— 让审批人知道自己在批什么，
	 * 而不是看到一个孤零零的命令就凭感觉点。
	 */
	reason?: string;
	chatId: string;
	threadId?: string;
	sourceMessageId?: string;
	allowedOperatorIds: string[];
	/**
	 * 本审批允许的选项。外部审批源（pi-permission-system 授权链）可收窄。
	 * 缺省为四档全开。
	 */
	choices?: ApprovalChoice[];
	/**
	 * 外部审批源登记的审批（requestExternal）。「本会话批准」「始终批准」由外部审批源自己记
	 * （pi-permission-system 按规则名记），桥不把工具名写进会话授权或 `approval.autoApprove` ——
	 * 否则在 PS 模式下批一次 bash，切回内置审批后所有 bash 都免审。
	 */
	external?: boolean;
	/**
	 * 用户实际点的选项（超时/失效/被撤销时没有）。
	 * 外部审批源据此区分「仅本次」「本会话」「始终」。
	 */
	resolvedChoice?: ApprovalChoice;
	/**
	 * 实际点卡片的操作者 open_id（已通过 allowedOperatorIds 校验）。
	 * 外部审批源用它做持久化审计 —— 比如「始终批准」要记下是谁放行的。
	 */
	operatorOpenId?: string;
	cardMessageId?: string;
	expiresAt: number;
	verdict: Promise<ApprovalVerdict>;
	resolve: (verdict: ApprovalVerdict) => void;
	timer?: ReturnType<typeof setTimeout>;
	/** 卡片上的上下文（发起人 · 会话名 · 工作区）。 */
	contextLine?: string;
	/** 同一 run 里并到这张卡的同类请求（跟随本卡的决定）。 */
	followers?: PendingApproval[];
	/** 跟随者指向的主卡 id（跟随者自己不发卡）。 */
	leaderId?: string;
	reminderTimer?: ReturnType<typeof setTimeout>;
}

/** 未决审批的调用方输入（id/token/cardMessageId/expiresAt/verdict/resolve/timer 由 bridge 生成）。 */
export type PendingApprovalInput = Omit<
	PendingApproval,
	"id" | "token" | "cardMessageId" | "expiresAt" | "verdict" | "resolve" | "timer" | "resolvedChoice" | "followers" | "leaderId" | "reminderTimer"
>;

export interface PermissionBridgeDeps {
	getConfig: () => { autoApprove: string[]; timeoutMs: number };
	onAsk: (pending: PendingApproval) => Promise<string | undefined>;
	// biome-ignore lint/suspicious/noConfusingVoidType: 回调可以不返回（= 未知是否持久化），不强迫调用方写 return undefined
	onAlwaysAllow?: (toolName: string) => boolean | void;
	/** run 存活探测（默认不限制；提供后旧卡在 run 结束后不得再授予权限）。 */
	/**
	 * 状态被非用户操作终结（超时/run 结束/关闭）时回调，用于把卡片改成不可点的终态。
	 * 用户主动点击的路径不触发：那条路径由飞书回调用返回的 card 原地更新。
	 */
	onCardResolve?: (pending: PendingApproval, outcome: { resultText: string; terminal: ApprovalCardTerminal }) => void;
	onAudit?: (event: {
		approvalId?: string; conversationKey: string; sessionId: string; runId: string; toolCallId: string;
		toolName: string; decision: string; paramsSummary: string; cardMessageId?: string; operatorOpenId?: string;
		/** 该审批实际提供的选项（排障用：能看出卡片该有几个按钮）。 */
		choices?: readonly ApprovalChoice[];
	}) => void;
	/** 超时前 1 分钟提醒（只对主卡；超时 ≤ 90s 的不提醒）。 */
	onReminder?: (pending: PendingApproval) => void;
	/**
	 * 主卡的跟随者变化（合并了新的同类请求）→ 重绘卡片。
	 *
	 * 返回 false（或抛错）= 没重绘成功：调用方不能就这么把 token 换掉 ——
	 * 屏幕上的旧卡还带着旧 token，点了只会得到「审批上下文不匹配」，
	 * 也就是一张**点不动的卡**。此时撤销合并、各自弹卡。
	 */
	// biome-ignore lint/suspicious/noConfusingVoidType: 回调可以不返回（= 默认按重绘成功处理），不强迫调用方写 return undefined
	onCardRefresh?: (pending: PendingApproval) => boolean | void | Promise<boolean | void>;
	now?: () => number;
}

export function redactParams(value: unknown, toolName?: string): string {
	const scrub = (text: string) =>
		text
			.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***")
			.replace(/((?:token|secret|password|authorization|api[_-]?key)\s*[=:]\s*)[^\s"']+/gi, "$1***");

	// bash：人要看的是命令本身，不是 `{"command":"..."}` 这层 JSON 包装。
	// 而且 JSON 里换行会被转义成 \n，卡片上挤成一行后被截断 —— 审批时根本看不清在批什么。
	if (toolName === "bash") {
		const command = (value as { command?: unknown } | undefined)?.command;
		if (typeof command === "string" && command.trim()) {
			return scrub(command).slice(0, 1500);
		}
	}

	const serialized = scrub(
		JSON.stringify(value ?? {}, (key, child) =>
			/(?:token|secret|password|authorization|api[_-]?key)/i.test(key) ? "***" : child,
		),
	);
	return serialized.slice(0, 800);
}

export function classifyToolCall(toolName: string, autoApprove: string[], sessionAllow: Set<string>): ToolDecision {
	if (!toolName) return "deny";
	if (SAFE_TOOLS.has(toolName) || autoApprove.includes(toolName) || sessionAllow.has(toolName)) return "allow";
	if (MUTATING_TOOLS.has(toolName)) return "ask";
	return "ask";
}

export class PermissionBridge {
	private pending = new Map<string, PendingApproval>();
	private sessionAllow = new Map<string, Set<string>>();
	/** 每张主卡上正在进行的「合并 + 重绘」（按主卡 id 串行，见 `mergeInto`）。 */
	private refreshChains = new Map<string, Promise<void>>();
	private readonly now: () => number;

	constructor(private deps: PermissionBridgeDeps) {
		this.now = deps.now ?? Date.now;
	}

	async gate(input: PendingApprovalInput): Promise<{ decision: ToolDecision; verdict?: Promise<ApprovalVerdict> }> {
		const config = this.deps.getConfig();
		const decision = classifyToolCall(input.toolName, config.autoApprove, this.sessionAllow.get(input.conversationKey) ?? new Set());
		this.deps.onAudit?.({
			conversationKey: input.conversationKey, sessionId: input.sessionId, runId: input.runId,
			toolCallId: input.toolCallId, toolName: input.toolName, decision, paramsSummary: input.paramsText,
		});
		if (decision !== "ask") return { decision };
		// 同一 run 里已有同类请求在等审批 → 并到那张卡上（不连续弹卡刷屏），跟随它的决定
		const leader = input.runId ? [...this.pending.values()].find((item) => !item.leaderId && !item.external
			&& item.conversationKey === input.conversationKey && item.runId === input.runId && item.toolName === input.toolName) : undefined;
		if (leader) {
			const merged = await this.mergeInto(leader, input);
			if (merged) return { decision, verdict: merged.verdict };
			// 合并不成（主卡已经决定 / 重绘失败）：自己独立一张卡（宁可多一张卡）
		}
		const pending = this.enqueue(input, config.timeoutMs);
		await this.announce(pending);
		return { decision, verdict: pending.verdict };
	}

	/**
	 * 把请求并到主卡上并重绘。返回跟随者的 verdict（包一层：async 函数直接返回 Promise 会被展开成「等到审批结束」）；
	 * 合并不成时返回 undefined，调用方另弹一张卡。
	 *
	 * 同一张主卡上的合并**串行**进行：每次合并都要换 token、await 重绘，重绘失败时把 token 还原。
	 * 并发时 A 换成 T1、B 换成 T2，A 的重绘失败后把 token 还原成 T0 —— 屏幕上却是 B 画出的 T2 卡，
	 * 又成了一张点不动的卡。串行之后「还原成的 token」一定是屏幕上那张卡的。
	 */
	private async mergeInto(leader: PendingApproval, input: PendingApprovalInput): Promise<{ verdict: Promise<ApprovalVerdict> } | undefined> {
		const previous = this.refreshChains.get(leader.id) ?? Promise.resolve();
		let release: () => void = () => {};
		const chain = previous.then(() => new Promise<void>((resolve) => { release = resolve; }));
		this.refreshChains.set(leader.id, chain);
		try {
			await previous;
			// 排队期间主卡已经被批准 / 拒绝 / 超时：不能再并进一张已经决定了的卡
			if (!this.pending.has(leader.id)) return undefined;
			const previousToken = leader.token;
			const follower = this.enqueue(input, Math.max(1_000, leader.expiresAt - this.now()), { leader });
			// 换 token：旧卡面上没列出这个新请求，点旧卡不能把它一起批了（只认重绘后的卡）
			const token = randomUUID();
			leader.token = token;
			let drawn: boolean | undefined;
			try {
				const refreshed = await this.deps.onCardRefresh?.(leader);
				drawn = typeof refreshed === "boolean" ? refreshed : undefined;
			} catch (error) {
				this.deps.onAudit?.({
					conversationKey: leader.conversationKey, sessionId: leader.sessionId, runId: leader.runId,
					toolCallId: leader.toolCallId, toolName: leader.toolName, decision: "card_refresh_failed",
					paramsSummary: error instanceof Error ? error.message : String(error),
				});
				drawn = false;
			}
			// 重绘期间主卡已经决定：跟随者已随它一并落定（decide / consume 都会带上 followers），
			// 不能再撤销合并另弹一张卡 —— 那是给一个已经决定了的请求再要一次审批。
			if (!this.pending.has(leader.id)) return { verdict: follower.verdict };
			if (drawn === false) {
				// 新卡画不出来：别留一张带着新 token、屏幕上却没有它的卡。撤销合并，主卡 token 还原。
				if (leader.token === token) leader.token = previousToken;
				this.detachFollower(leader, follower);
				return undefined;
			}
			return { verdict: follower.verdict };
		} finally {
			release();
			if (this.refreshChains.get(leader.id) === chain) this.refreshChains.delete(leader.id);
		}
	}

	/**
	 * 外部审批源（pi-permission-system 授权链）：该请求已经由外部策略判定为
	 * 「需要人工批准」，因此不再走桥的分类器，直接登记 + 弹卡，并把用户的选择
	 * 一并带回（外部审批源要区分「仅本次」「本会话」「始终」）。
	 */
	async requestExternal(
		input: PendingApprovalInput,
		options: { timeoutMs?: number; auditDecision?: string } = {},
	): Promise<{ pending: PendingApproval; verdict: ApprovalVerdict; choice?: ApprovalChoice; operatorId?: string }> {
		const pending = this.enqueue({ ...input, external: true }, options.timeoutMs ?? this.deps.getConfig().timeoutMs);
		this.deps.onAudit?.({
			conversationKey: pending.conversationKey, sessionId: pending.sessionId, runId: pending.runId,
			toolCallId: pending.toolCallId, toolName: pending.toolName,
			decision: options.auditDecision ?? "external_ask", paramsSummary: pending.paramsText,
			// 把实际可选项打进审计：排障时能一眼看出"这张卡该有几个按钮"，
			// 而不用去比对发卡时刻的配置状态（配置可能已经被改过）。
			choices: pending.choices ?? ALL_APPROVAL_CHOICES,
		});
		await this.announce(pending);
		const verdict = await pending.verdict;
		return { pending, verdict, choice: pending.resolvedChoice, operatorId: pending.operatorOpenId };
	}

	decide(input: { id: string; token: string; messageId: string; chatId?: string; operatorOpenId: string; choice: ApprovalChoice }): { ok: boolean; reason: string; pending?: PendingApproval } {
		const pending = this.pending.get(input.id);
		if (!pending) return { ok: false, reason: "审批已失效" };
		if (this.now() > pending.expiresAt) { this.consume(pending, "timeout"); return { ok: false, reason: "审批已超时" }; }
		if (!pending.allowedOperatorIds.includes(input.operatorOpenId)) return { ok: false, reason: "仅管理员可审批" };
		// 选项白名单：外部审批源可能只提供子集（例如关闭了「始终批准」）。
		// 必须在消费之前校验 —— 否则一张被重放/伪造的回调能把「不给的选项」变成授权。
		if (!(pending.choices ?? ALL_APPROVAL_CHOICES).includes(input.choice)) return { ok: false, reason: "该审批不支持此选项" };
		if (input.token !== pending.token || input.messageId !== pending.cardMessageId || input.chatId !== pending.chatId) return { ok: false, reason: "审批上下文不匹配" };

		// “始终允许”必须先落盘成功才放行；落盘失败按拒绝处理，不得反馈持久授权成功。
		if (input.choice === "always" && !pending.external) {
			// biome-ignore lint/suspicious/noConfusingVoidType: 接收 onAlwaysAllow 的返回值
			let persisted: boolean | void = true;
			try {
				persisted = this.deps.onAlwaysAllow?.(pending.toolName);
			} catch {
				persisted = false;
			}
			if (persisted === false) {
				this.consume(pending, "denied");
				return { ok: false, reason: "授权配置写入失败，未生效" };
			}
		}

		pending.operatorOpenId = input.operatorOpenId;
		this.pending.delete(pending.id);
		if (pending.timer) clearTimeout(pending.timer);
		if (input.choice === "session" && !pending.external) {
			const allowed = this.sessionAllow.get(pending.conversationKey) ?? new Set<string>();
			allowed.add(pending.toolName);
			this.sessionAllow.set(pending.conversationKey, allowed);
		}
		const approved = input.choice !== "deny";
		pending.resolvedChoice = input.choice;
		if (pending.reminderTimer) clearTimeout(pending.reminderTimer);
		pending.resolve(approved ? "approved" : "denied");
		for (const follower of pending.followers ?? []) {
			if (!this.pending.delete(follower.id)) continue;
			if (follower.timer) clearTimeout(follower.timer);
			follower.operatorOpenId = input.operatorOpenId;
			follower.resolvedChoice = input.choice;
			follower.resolve(approved ? "approved" : "denied");
			this.deps.onAudit?.({
				approvalId: follower.id, conversationKey: follower.conversationKey, sessionId: follower.sessionId,
				runId: follower.runId, toolCallId: follower.toolCallId, toolName: follower.toolName,
				decision: `${input.choice}:merged`, paramsSummary: follower.paramsText, cardMessageId: pending.cardMessageId,
				operatorOpenId: input.operatorOpenId,
			});
		}
		this.deps.onAudit?.({
			approvalId: pending.id, conversationKey: pending.conversationKey, sessionId: pending.sessionId,
			runId: pending.runId, toolCallId: pending.toolCallId, toolName: pending.toolName,
			decision: input.choice, paramsSummary: pending.paramsText, cardMessageId: pending.cardMessageId,
			operatorOpenId: input.operatorOpenId,
		});
		return { ok: true, reason: approved ? "已批准" : "已拒绝", pending };
	}

	resetSession(conversationKey: string): void {
		this.cancelConversation(conversationKey);
	}

	/**
	 * 按 run 失效未决审批 —— run 结束/超时/stop/被替换后，旧卡不得再授予权限。
	 * 返回被撤销的审批数。
	 */
	cancelRun(conversationKey: string, runId: string): number {
		let cancelled = 0;
		for (const pending of [...this.pending.values()]) {
			if (pending.conversationKey !== conversationKey || pending.runId !== runId) continue;
			this.consume(pending, "denied");
			cancelled += 1;
		}
		return cancelled;
	}

	/**
	 * 按会话失效（/new、reset、dispose）—— 撤销该会话全部未决审批，
	 * 并按需清空会话级授权（默认清空）。返回被撤销的审批数。
	 */
	cancelConversation(conversationKey: string, options: { clearSessionAllow?: boolean } = {}): number {
		if (options.clearSessionAllow !== false) this.sessionAllow.delete(conversationKey);
		let cancelled = 0;
		for (const pending of [...this.pending.values()]) {
			if (pending.conversationKey !== conversationKey) continue;
			this.consume(pending, "denied");
			cancelled += 1;
		}
		return cancelled;
	}

	/** 该会话未决审批数（有未决审批时不允许回收会话句柄）。 */
	pendingForConversation(conversationKey: string): number {
		let count = 0;
		for (const pending of this.pending.values()) {
			if (pending.conversationKey === conversationKey) count += 1;
		}
		return count;
	}

	/** 该会话当前的会话级授权工具集（诊断/测试用）。 */
	sessionAllowList(conversationKey: string): string[] {
		return [...(this.sessionAllow.get(conversationKey) ?? new Set<string>())];
	}

	pendingCount(): number { return this.pending.size; }

	shutdown(): void {
		for (const pending of [...this.pending.values()]) this.consume(pending, "denied");
		this.sessionAllow.clear();
	}

	private expire(id: string): void {
		const pending = this.pending.get(id);
		if (pending) this.consume(pending, "timeout");
	}

	/** 登记一条未决审批并起超时定时器（gate 与外部审批源共用）。 */
	private enqueue(input: PendingApprovalInput, timeoutMs: number, options: { leader?: PendingApproval } = {}): PendingApproval {
		let resolveVerdict: (value: ApprovalVerdict) => void = () => {};
		const verdict = new Promise<ApprovalVerdict>((resolve) => { resolveVerdict = resolve; });
		const pending: PendingApproval = {
			...input, id: randomUUID(), token: randomUUID(), expiresAt: this.now() + timeoutMs,
			// 缺省四档全开：桥自研路径的选项集合不变。
			choices: input.choices ?? [...ALL_APPROVAL_CHOICES],
			verdict, resolve: resolveVerdict,
			...(options.leader ? { leaderId: options.leader.id } : {}),
		};
		this.pending.set(pending.id, pending);
		if (options.leader) {
			options.leader.followers ??= [];
			options.leader.followers.push(pending);
		}
		pending.timer = setTimeout(() => this.expire(pending.id), timeoutMs);
		pending.timer.unref?.();
		// 超时前 1 分钟提醒一次（跟随者跟着主卡走，不单独提醒）
		if (!options.leader && this.deps.onReminder && timeoutMs > 90_000) {
			pending.reminderTimer = setTimeout(() => {
				if (this.pending.has(pending.id)) this.deps.onReminder?.(pending);
			}, timeoutMs - 60_000);
			pending.reminderTimer.unref?.();
		}
		return pending;
	}

	/** 把跟随者从主卡上摘掉并丢弃（撤销合并时用；调用方改用新登记的那条）。 */
	private detachFollower(leader: PendingApproval, follower: PendingApproval): void {
		if (leader.followers) leader.followers = leader.followers.filter((item) => item.id !== follower.id);
		this.pending.delete(follower.id);
		if (follower.timer) clearTimeout(follower.timer);
		if (follower.reminderTimer) clearTimeout(follower.reminderTimer);
		// 没人会再等这条：调用方拿的是新登记的 verdict
		follower.resolve("denied");
	}

	/** 最早一条待审批已等待的毫秒数（没有待审批返回 undefined）。 */
	oldestPendingAgeMs(timeoutMs = this.deps.getConfig().timeoutMs): number | undefined {
		let oldest: number | undefined;
		for (const pending of this.pending.values()) {
			const createdAt = pending.expiresAt - timeoutMs;
			if (oldest === undefined || createdAt < oldest) oldest = createdAt;
		}
		return oldest === undefined ? undefined : Math.max(0, this.now() - oldest);
	}

	/**
	 * 弹卡并等卡片结果落位：timeout/shutdown 已消费 pending 时，
	 * 迟到的卡片结果不得复活审批（因此这里不复用返回的卡 id）。
	 */
	private async announce(pending: PendingApproval): Promise<void> {
		try {
			const cardMessageId = await Promise.race([
				this.deps.onAsk(pending),
				pending.verdict.then(() => undefined),
			]);
			if (!this.pending.has(pending.id)) return;
			pending.cardMessageId = cardMessageId;
			if (!pending.cardMessageId) throw new Error("approval card send failed");
		} catch (error) {
			// 卡片发送失败必须留痕：早期版本这里静默吞错，导致「审批直接被拒」无法定位。
			this.deps.onAudit?.({
				conversationKey: pending.conversationKey, sessionId: pending.sessionId, runId: pending.runId,
				toolCallId: pending.toolCallId, toolName: pending.toolName, decision: "card_failed",
				paramsSummary: error instanceof Error ? error.message : String(error),
			});
			this.consume(pending, "denied");
		}
	}

	private consume(pending: PendingApproval, verdict: ApprovalVerdict): void {
		if (!this.pending.delete(pending.id)) return; // 幂等：重复消耗不重复通知卡片
		if (pending.timer) clearTimeout(pending.timer);
		if (pending.reminderTimer) clearTimeout(pending.reminderTimer);
		pending.resolve(verdict);
		// 主卡终结（超时/失效）→ 跟随者同样终结
		for (const follower of pending.followers ?? []) this.consume(follower, verdict);
		// 跟随者自己没有卡片：不回调卡片终态，只记审计
		if (pending.leaderId) {
			this.deps.onAudit?.({
				approvalId: pending.id, conversationKey: pending.conversationKey, sessionId: pending.sessionId,
				runId: pending.runId, toolCallId: pending.toolCallId, toolName: pending.toolName,
				decision: `${verdict}:merged`, paramsSummary: pending.paramsText,
			});
			return;
		}
		// 非用户点击的终结路径：把卡片改成终态并禁用按钮（否则卡片会一直看起来能点）
		const terminal: ApprovalCardTerminal = verdict === "timeout" ? "timeout"
			: verdict === "approved" ? "approved" : verdict === "denied" ? "denied" : "invalidated";
		this.deps.onCardResolve?.(pending, {
			resultText: terminal === "timeout" ? "已超时（未处理）"
				: terminal === "approved" ? "已批准"
				: terminal === "denied" ? "已失效" : "已失效",
			terminal,
		});
		this.deps.onAudit?.({
			approvalId: pending.id, conversationKey: pending.conversationKey, sessionId: pending.sessionId,
			runId: pending.runId, toolCallId: pending.toolCallId, toolName: pending.toolName,
			decision: verdict, paramsSummary: pending.paramsText, cardMessageId: pending.cardMessageId,
		});
	}
}
