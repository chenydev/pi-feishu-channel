/**
 * 飞书 WS 长连 transport：lark SDK 包装 + 机器人身份获取 + 事件分发 + 连接状态。
 * 关键决策：
 * - WSClient 开启 SDK 自带重连（对齐 hermes 与 SDK 官方 LarkChannel）：断线由 SDK 的重连阶梯处理，
 *   transport 只通过 onReconnecting/onReconnected 观察状态；上层 ReconnectSupervisor 只在 SDK 报告终态
 *   失败（failed/idle）或自动重连超时后才整体重建。`transport.sdkAutoReconnect=false` 可退回旧的自管模式；
 * - 带 extraUaTags ['channel']（官方推荐：不带时部分租户不推群内 @ 事件）；
 * - 关闭时发 CLOSE 帧（close() 非 force）：terminate 不告知服务端，服务端会继续往失效端点推送直到超时；
 * - SDK 回调立即返回：消息按 chat 串行在后台处理；卡片回调 2.5s 内没算完先回 toast，算完再刷卡；
 * - 获取机器人身份 GET /open-apis/bot/v3/info（openId 与名字一起获取，hermes 设计）；
 * - 事件负载可能被 SDK 包成 { event: {...} }，统一剥壳。
 */
import { type DocCommentEvent, parseDocCommentEvent } from "./doc-comments.js";
import { type MeetingInvite, parseMeetingInvite } from "./meeting-invite.js";
import type { BotIdentity, BridgeConfig, FeishuInboundMessage, ResourceRef } from "../types.js";
import { normalizeFeishuMessage } from "./normalize.js";
import {
	addMessageReaction,
	deleteRecalledMessage,
	downloadMessageResource,
	fetchChatHistory,
	fetchChatMemberIds,
	fetchChatName,
	fetchQuotedMessageText,
	oggOpusDurationMs,
	patchInteractiveCard,
	putTextMessage,
	removeMessageReaction,
	sendInteractiveCard,
	sendUserMessage,
	type TransportRestHost,
	uploadMessageFile,
	uploadMessageImage,
} from "./transport-rest.js";
import type { Readable } from "node:stream";

export { oggOpusDurationMs };

// ---- 结构接口（真实 @larksuiteoapi/node-sdk 满足；测试注入 fake）----

export interface LarkSdkClient {
	request(opts: { url: string; method: string; params?: unknown; data?: unknown; headers?: Record<string, string> }): Promise<unknown>;
	im?: { v1?: {
		messageResource?: { get(payload: { params: { type: string }; path: { message_id: string; file_key: string } }): Promise<{ getReadableStream(): Readable; headers?: Record<string, unknown> }> };
		image?: { create(payload: { data: { image_type: "message"; image: Buffer } }): Promise<unknown> };
		file?: { create(payload: { data: { file_type: "stream" | "mp4" | "opus"; file_name: string; file: Buffer } }): Promise<unknown> };
	} };
}

export interface LarkSdkDispatcher {
	register(handlers: Record<string, (data: unknown) => Promise<unknown> | unknown>): LarkSdkDispatcher;
}

export interface LarkSdkWsClient {
	start(opts: { eventDispatcher: LarkSdkDispatcher }): void;
	close(params?: { force?: boolean }): void;
	getConnectionStatus?(): string | { state?: string };
}

export interface LarkSdkLike {
	Domain: { Feishu: string; Lark: string };
	Client: new (opts: { appId: string; appSecret: string; appType: number; domain: string; loggerLevel?: number }) => LarkSdkClient;
	WSClient: new (opts: {
		appId: string;
		appSecret: string;
		domain?: string;
		autoReconnect?: boolean;
		extraUaTags?: string[];
		onReady?: () => void;
		onError?: (err: unknown) => void;
		onReconnecting?: () => void;
		onReconnected?: () => void;
	}) => LarkSdkWsClient;
	EventDispatcher: new (opts?: { loggerLevel?: number }) => LarkSdkDispatcher;
}

export interface TransportEventMap {
	message: FeishuInboundMessage;
	status: { connState: string; reconnectCount: number };
}

export interface TransportDeps {
	config: BridgeConfig;
	sdk: LarkSdkLike;
	onMessage: (msg: FeishuInboundMessage) => Promise<void>;
	onStatus?: (connState: string, reconnectCount: number) => void;
	onCardAction?: (action: CardAction) => Promise<unknown>;
	log?: (level: "debug" | "info" | "warn" | "error", msg: string, meta?: unknown) => void;
	probeTtlMs?: number; // 测试注入
	now?: () => number;
	/** 卡片回调同步应答时限（飞书 3s；默认 2500ms）。 */
	cardActionBudgetMs?: number;
	/** 消息之外的生命周期事件（撤回、入群/退群、私聊进入、表情）。 */
	onLifecycleEvent?: (event: LifecycleEvent) => Promise<void>;
}

/** 桥关心的非消息事件（字段已整理成统一格式，处理方不用再猜 SDK 结构）。 */
export type LifecycleEvent =
	| { type: "recalled"; messageId: string; chatId?: string }
	| { type: "bot_added"; chatId: string; chatName?: string; operatorOpenId?: string }
	| { type: "bot_removed"; chatId: string }
	| { type: "p2p_entered"; chatId: string; operatorOpenId?: string }
	| { type: "reaction"; action: "created" | "deleted"; messageId: string; emoji: string; operatorOpenId?: string; operatorType?: string }
	| { type: "doc_comment"; event: DocCommentEvent }
	| { type: "meeting_invite"; invite: MeetingInvite };

/** 把 SDK 事件 data 整理成 LifecycleEvent（字段缺失返回 undefined）。 */
export function parseLifecycleEvent(kind: string, data: unknown): LifecycleEvent | undefined {
	const d = (data ?? {}) as Record<string, unknown>;
	const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
	const openId = (value: unknown) => str((value as { open_id?: unknown } | undefined)?.open_id);
	switch (kind) {
		case "recalled": {
			const messageId = str(d.message_id);
			return messageId ? { type: "recalled", messageId, ...(str(d.chat_id) ? { chatId: str(d.chat_id) } : {}) } : undefined;
		}
		case "bot_added":
		case "bot_removed":
		case "p2p_entered": {
			const chatId = str(d.chat_id);
			if (!chatId) return undefined;
			if (kind === "bot_removed") return { type: "bot_removed", chatId };
			const operatorOpenId = openId(d.operator_id);
			if (kind === "p2p_entered") return { type: "p2p_entered", chatId, ...(operatorOpenId ? { operatorOpenId } : {}) };
			return { type: "bot_added", chatId, ...(str(d.name) ? { chatName: str(d.name) } : {}), ...(operatorOpenId ? { operatorOpenId } : {}) };
		}
		case "reaction_created":
		case "reaction_deleted": {
			const messageId = str(d.message_id);
			const emoji = str((d.reaction_type as { emoji_type?: unknown } | undefined)?.emoji_type);
			if (!messageId || !emoji) return undefined;
			const operatorOpenId = openId(d.user_id);
			return {
				type: "reaction", action: kind === "reaction_created" ? "created" : "deleted", messageId, emoji,
				...(operatorOpenId ? { operatorOpenId } : {}),
				...(str(d.operator_type) ? { operatorType: str(d.operator_type) } : {}),
			};
		}
		case "doc_comment": {
			const event = parseDocCommentEvent(data);
			return event ? { type: "doc_comment", event } : undefined;
		}
		case "meeting_invite": {
			const invite = parseMeetingInvite(data);
			return invite ? { type: "meeting_invite", invite } : undefined;
		}
		default:
			return undefined;
	}
}

export interface CardAction {
	messageId: string;
	chatId?: string;
	operatorOpenId: string;
	/** 回调 token（每次点击唯一）：用于去重。 */
	token?: string;
	value?: Record<string, unknown>;
	/**
	 * 表单提交的控件值（`action.form_value`，键是控件的 `name`）。
	 * 普通按钮回调没有这个字段。
	 */
	formValue?: Record<string, unknown>;
}

export interface BotProbeResult {
	openId?: string;
	name?: string;
	userId?: string;
}

export class FeishuTransport {
	private client: LarkSdkClient | undefined;
	private wsClient: LarkSdkWsClient | undefined;
	private wsReady = false;
	private running = false;
	private reconnectCount = 0;
	private botIdentity: BotIdentity = {};
	private probeCache: { at: number; identity: BotIdentity } | undefined;
	/** 最近一次 start() 的时间戳：上层 watchdog 据此宽限握手期，避免误判重连。 */
	private connectStartedAt = 0;
	private downSince: number | undefined;
	private generation = 0;
	/** 仅显式 start/stop 改变，用于使并发 reconnect 意图失效。 */
	private lifecycleIntent = 0;
	private startPromise: Promise<void> | undefined;
	private reconnectPromise: Promise<void> | undefined;
	private readonly now: () => number;
	/** 入站按 chat 串行（保序），不同 chat 并发；SDK 回调不等待。 */
	private readonly inboundTails = new Map<string, Promise<void>>();
	private inboundInFlight = 0;

	constructor(private deps: TransportDeps) {
		this.now = deps.now ?? Date.now;
	}

	getBotIdentity(): BotIdentity {
		return this.botIdentity;
	}

	getConnectStartedAt(): number {
		return this.connectStartedAt;
	}

	getDownSince(): number | undefined {
		return this.downSince;
	}

	isConnected(): boolean {
		const sdkState = this.sdkState();
		if (sdkState && sdkState !== "connected" && this.wsReady && this.running) this.markDisconnected(new Error(`ws state ${sdkState}`));
		return this.wsReady;
	}

	private sdkState(): string | undefined {
		const sdkStatus = this.wsClient?.getConnectionStatus?.();
		return typeof sdkStatus === "string" ? sdkStatus : sdkStatus?.state;
	}

	private get sdkAutoReconnect(): boolean {
		return this.deps.config.transport?.sdkAutoReconnect !== false;
	}

	/**
	 * SDK 正在自己重连：上层 supervisor 此时不应插手 —— 插手就是把 SDK 的重连循环打断重来。
	 * 只有 SDK 进入终态（failed/idle）或自动重连超时，才由 supervisor 整体重建。
	 */
	isSelfHealing(): boolean {
		if (!this.sdkAutoReconnect || !this.running) return false;
		const state = this.sdkState();
		return state === "reconnecting" || state === "connecting";
	}

	/** 入站后台处理中的消息数（诊断/优雅关闭用）。 */
	inboundPending(): number {
		return this.inboundInFlight;
	}

	/** 等待入站后台处理完（关闭时调用；有界由调用方控制）。 */
	async drainInbound(): Promise<void> {
		await Promise.allSettled([...this.inboundTails.values()]);
	}

	isRunning(): boolean {
		return this.running;
	}

	async start(): Promise<void> {
		if (this.running) return;
		if (this.startPromise) return this.startPromise;
		this.lifecycleIntent += 1;
		this.startPromise = this.doStart();
		try {
			await this.startPromise;
		} finally {
			this.startPromise = undefined;
		}
	}

	private async doStart(): Promise<void> {
		const { sdk, config } = this.deps;
		const generation = ++this.generation;
		this.running = true;
		this.connectStartedAt = this.now();
		const domain = config.domain === "lark" ? sdk.Domain.Lark : sdk.Domain.Feishu;
		this.closeWs();
		this.client = new sdk.Client({ appId: config.appId, appSecret: config.appSecret, appType: 0, domain });

		// 获取机器人身份（hermes 设计：不依赖 env/时序；失败不阻塞启动，降级为空）
		this.botIdentity = await this.hydrateBotIdentity();
		if (!this.running || generation !== this.generation) return;
		// 配置里写死的 open_id 与接口不一致 = 换过应用（open_id 按应用视角生成），以接口为准并告警
		if (this.botIdentity.openId && config.botOpenId && config.botOpenId !== this.botIdentity.openId) {
			this.deps.log?.("warn", "feishu.transport.bot_open_id_stale", {
				configured: config.botOpenId, actual: this.botIdentity.openId,
				hint: "config.botOpenId 已过期（换过应用？），以 /bot/v3/info 为准；请更新或删除该字段",
			});
		}
		if (!this.botIdentity.openId && config.botOpenId) this.botIdentity.openId = config.botOpenId;
		if (!this.botIdentity.name && config.botName) this.botIdentity.name = config.botName;
		this.deps.log?.("info", "feishu.transport.bot_identity", this.botIdentity);
		// 身份没取到 = 「@ 了本 bot」永远判不出来（两个 ID 都没有，名字也匹配不上），
		// 群里的消息会全部以 reason=bot_not_mentioned 静默丢掉 —— 现场看起来像「机器人不回应任何人」。
		// 这一条必须显式告警，否则要等有人去翻 bot_probe_failed 才发现。
		if (!this.botIdentity.openId) {
			this.deps.log?.("warn", "feishu.transport.bot_identity_missing", {
				probe: "/open-apis/bot/v3/info 没返回 open_id",
				consequence: "群里 @ 机器人无法识别，按 mention 策略会被当作「没 @ 我」丢掉",
				hint: "配 config.botOpenId（可从开放平台或换应用后的 /bot/v3/info 取），或恢复应用信息读取权限",
			});
		}

		const dispatcher = new sdk.EventDispatcher({}).register({
			// 立即返回，后台按 chat 串行处理（SDK 等回调返回后才回 ACK，慢命令会拖到飞书重投）。
			"im.message.receive_v1": (data: unknown) => { this.dispatchInbound(data); },
			"card.action.trigger": async (data: unknown) => this.handleCardAction(data),
			"im.message.message_read_v1": async () => undefined,
			// 生命周期事件同样立即返回，后台处理（失败只记日志）
			"im.message.recalled_v1": (data: unknown) => { this.dispatchLifecycle("recalled", data); },
			"im.chat.member.bot.added_v1": (data: unknown) => { this.dispatchLifecycle("bot_added", data); },
			"im.chat.member.bot.removed_v1": (data: unknown) => { this.dispatchLifecycle("bot_removed", data); },
			"im.chat.access_event.bot_p2p_chat_entered_v1": (data: unknown) => { this.dispatchLifecycle("p2p_entered", data); },
			"im.message.reaction.created_v1": (data: unknown) => { this.dispatchLifecycle("reaction_created", data); },
			// 撤回自身表情也会收到 deleted 事件（处理方按 operator 过滤）
			"im.message.reaction.deleted_v1": (data: unknown) => { this.dispatchLifecycle("reaction_deleted", data); },
			// 云文档评论 @ 与会议邀请（功能开关在处理方判断；应用没订阅这两个事件时不会收到）
			"drive.notice.comment_add_v1": (data: unknown) => { this.dispatchLifecycle("doc_comment", data); },
			"vc.bot.meeting_invited_v1": (data: unknown) => { this.dispatchLifecycle("meeting_invite", data); },
		});

		const markReady = (event: string) => {
			if (!this.running || generation !== this.generation) return;
			this.wsReady = true;
			this.connectStartedAt = 0;
			this.downSince = undefined;
			this.deps.onStatus?.("connected", this.reconnectCount);
			this.deps.log?.("info", event);
		};
		this.wsClient = new sdk.WSClient({
			appId: config.appId,
			appSecret: config.appSecret,
			autoReconnect: this.sdkAutoReconnect,
			extraUaTags: ["channel"],
			onReady: () => markReady("feishu.transport.ws_ready"),
			onReconnected: () => markReady("feishu.transport.ws_reconnected"),
			onReconnecting: () => {
				if (!this.running || generation !== this.generation) return;
				this.reconnectCount += 1;
				this.wsReady = false;
				this.downSince ??= this.now();
				this.deps.onStatus?.("reconnecting", this.reconnectCount);
				this.deps.log?.("warn", "feishu.transport.ws_reconnecting", { sdkReconnects: this.reconnectCount });
			},
			onError: (err: unknown) => {
				if (generation === this.generation) this.markDisconnected(err);
			},
		});
		try {
			this.wsClient.start({ eventDispatcher: dispatcher });
		} catch (err) {
			this.markDisconnected(err);
			this.running = false;
			throw err;
		}
	}

	private markDisconnected(error: unknown): void {
		if (!this.running) return;
		this.wsReady = false;
		this.downSince ??= this.now();
		this.deps.onStatus?.("error", this.reconnectCount);
		this.deps.log?.("error", "feishu.transport.ws_error", {
			error: error instanceof Error ? error.message : String(error),
		});
	}

	async stop(): Promise<void> {
		this.lifecycleIntent += 1;
		this.stopTransport();
	}

	private stopTransport(): void {
		this.running = false;
		this.wsReady = false;
		this.connectStartedAt = 0;
		this.generation += 1;
		this.closeWs();
	}

	/**
	 * 关闭当前 WSClient。先发 CLOSE 帧（非 force）：terminate 不告知服务端，
	 * 服务端会继续往这个失效端点推消息直到 CLOSE-WAIT 超时（hermes #10202），这段时间频道静默。
	 * SDK 的 close() 先摘掉 socket 监听再关闭，所以关闭握手不会触发 SDK 自己的重连。
	 */
	private closeWs(): void {
		const ws = this.wsClient;
		this.wsClient = undefined;
		if (!ws) return;
		try {
			ws.close();
		} catch {
			try { ws.close({ force: true }); } catch { /* ignore */ }
		}
	}

	private restHost(): TransportRestHost {
		return {
			client: this.client,
			botIdentity: this.botIdentity,
			authedRequest: (opts) => this.authedRequest(opts),
			rawRequest: (opts) => this.rawRequest(opts),
			normalizeInbound: (input) => this.normalizeInbound(input),
			log: this.deps.log,
		};
	}

	/** 拉取被回复消息原文（回复链路可见性的关键，实现见 `transport-rest.ts`）。 */
	async getMessageText(messageId: string, expectedChatId?: string, ownCardText?: string): Promise<string | undefined> {
		return fetchQuotedMessageText(this.restHost(), messageId, expectedChatId, ownCardText);
	}

	/** 整体重建：SDK 自动重连失败（终态）后由 supervisor 调用（指数退避在 supervisor）。 */
	async reconnect(): Promise<void> {
		if (this.reconnectPromise) return this.reconnectPromise;
		this.reconnectPromise = (async () => {
			const lifecycleIntent = this.lifecycleIntent;
			this.reconnectCount += 1;
			this.stopTransport();
			// 给并发的显式 stop 一个失效本次重连意图的机会。
			await Promise.resolve();
			if (this.lifecycleIntent !== lifecycleIntent) return;
			await this.start();
		})();
		try {
			await this.reconnectPromise;
		} finally {
			this.reconnectPromise = undefined;
		}
	}

	/** 按 chat 拉取时间窗内的历史消息（断线补收用，实现见 `transport-rest.ts`）。 */
	async listChatHistory(
		chatId: string,
		startTimeMs: number,
		endTimeMs: number,
		limit = 50,
		pageToken?: string,
	): Promise<{ messages: FeishuInboundMessage[]; hasMore: boolean; pageToken?: string; skipped?: number }> {
		return fetchChatHistory(this.restHost(), chatId, startTimeMs, endTimeMs, limit, pageToken);
	}

	async downloadResource(ref: ResourceRef, maxBytes: number): Promise<{ buffer: Buffer; mimeType?: string }> {
		return downloadMessageResource(this.client, ref, maxBytes);
	}

	async uploadImage(image: Buffer): Promise<string> {
		return uploadMessageImage(this.client, image);
	}

	async uploadFile(fileName: string, file: Buffer, fileType: "stream" | "mp4" | "opus" = "stream"): Promise<string> {
		return uploadMessageFile(this.client, fileName, file, fileType);
	}

	private dispatchLifecycle(kind: string, data: unknown): void {
		const handler = this.deps.onLifecycleEvent;
		if (!handler) return;
		const event = parseLifecycleEvent(kind, data);
		if (!event) {
			this.deps.log?.("debug", "feishu.transport.lifecycle_unparsable", { kind });
			return;
		}
		void handler(event).catch((error: unknown) => {
			this.deps.log?.("warn", "feishu.transport.lifecycle_failed", { kind, error: error instanceof Error ? error.message : String(error) });
		});
	}

	/** 私聊某个用户（receive_id_type=open_id）。私聊还没建立时飞书会自动建。 */
	async sendToUser(openId: string, msgType: "text" | "interactive" | "file", content: unknown): Promise<string> {
		return (await this.sendToUserDetailed(openId, msgType, content)).messageId;
	}

	/** 同 sendToUser，额外返回私聊的 chat_id（实现见 `transport-rest.ts`）。 */
	async sendToUserDetailed(openId: string, msgType: "text" | "interactive" | "file", content: unknown): Promise<{ messageId: string; chatId?: string }> {
		return sendUserMessage(this.restHost(), openId, msgType, content);
	}

	/** 群名（放行卡上要让管理员认得出是哪个群）；失败返回 undefined。 */
	async getChatName(chatId: string): Promise<string | undefined> {
		return fetchChatName(this.restHost(), chatId);
	}

	/** 开通申请：群成员 open_id（最多翻 10 页，实现见 `transport-rest.ts`）。 */
	async listChatMemberIds(chatId: string): Promise<Set<string> | undefined> {
		return fetchChatMemberIds(this.restHost(), chatId);
	}

	/** 发交互卡片（审批卡、状态卡等，实现见 `transport-rest.ts`）。 */
	async sendCard(chatId: string, card: unknown, opts: { replyTo?: string; threadId?: string } = {}): Promise<string | undefined> {
		return sendInteractiveCard(this.restHost(), chatId, card, opts);
	}

	private async handleCardAction(data: unknown): Promise<unknown> {
		const outer = data as Record<string, unknown>;
		const context = (outer.context ?? outer) as Record<string, unknown>;
		const operator = (outer.operator ?? {}) as Record<string, unknown>;
		const action = (outer.action ?? {}) as Record<string, unknown>;
		const messageId = context.open_message_id ?? context.message_id ?? outer.open_message_id;
		const operatorOpenId = operator.open_id;
		// 解析失败时**必须留痕**：静默 return 会让"按钮点了没反应"完全无法排障
		// （分不清是飞书没推、还是字段名对不上）。只记结构不记内容。
		if (typeof messageId !== "string" || typeof operatorOpenId !== "string") {
			this.deps.log?.("warn", "feishu.transport.card_action_unparsable", {
				topKeys: Object.keys(outer).slice(0, 10),
				contextKeys: Object.keys(context).slice(0, 10),
				operatorKeys: Object.keys(operator).slice(0, 6),
				hasMessageId: typeof messageId === "string",
				hasOperator: typeof operatorOpenId === "string",
			});
			return undefined;
		}
		this.deps.log?.("debug", "feishu.transport.card_action", {
			messageId,
			hasValue: action.value !== undefined, op: (action.value as Record<string, unknown> | undefined)?.op,
			// 表单提交不带 value，值在 action.form_value 里：记字段名（不记内容）
			hasFormValue: action.form_value !== undefined,
			formFields: action.form_value && typeof action.form_value === "object" ? Object.keys(action.form_value).slice(0, 20) : undefined,
		});
		const rawChatId = context.open_chat_id ?? context.chat_id ?? outer.open_chat_id;
		if (!this.deps.onCardAction) return undefined;
		const token = typeof outer.token === "string" ? outer.token : typeof context.token === "string" ? context.token : undefined;
		// 表单提交：控件值在 action.form_value（键 = 控件 name）。普通按钮没有这个字段。
		const formValue = action.form_value && typeof action.form_value === "object" ? action.form_value as Record<string, unknown> : undefined;
		const work = this.deps.onCardAction({
			messageId,
			chatId: typeof rawChatId === "string" ? rawChatId : undefined,
			operatorOpenId,
			token,
			value: action.value && typeof action.value === "object" ? action.value as Record<string, unknown> : undefined,
			...(formValue ? { formValue } : {}),
		});
		// 飞书卡片回调 3s 内必须应答，否则用户看到"操作失败"而状态其实已经改了。
		// 超出预算先回 toast，算完后用 PATCH 把结果卡刷上去（同步回卡是首选，异步刷卡兜底）。
		const budget = this.deps.cardActionBudgetMs ?? 2_500;
		const timedOut = Symbol("timeout");
		let timer: ReturnType<typeof setTimeout> | undefined;
		const result = await Promise.race([
			work,
			new Promise<typeof timedOut>((resolve) => { timer = setTimeout(() => resolve(timedOut), budget); timer.unref?.(); }),
		]).finally(() => { if (timer) clearTimeout(timer); });
		if (result !== timedOut) return result;
		this.deps.log?.("warn", "feishu.transport.card_action_slow", { messageId, budgetMs: budget });
		void work.then((late) => {
			const card = (late as { card?: { type?: string; data?: unknown } } | undefined)?.card;
			if (card?.type === "raw" && card.data) void this.updateCard(messageId, card.data);
		}, (error: unknown) => {
			this.deps.log?.("warn", "feishu.transport.card_action_failed", { messageId, error: error instanceof Error ? error.message : String(error) });
		});
		return { toast: { type: "info", content: "处理中…" } };
	}

	// ------------------------------------------------------------ REST ----

	private userNames = new Map<string, { name?: string; at: number }>();

	/**
	 * open_id → 姓名（contact/v3，缓存 10 分钟，失败也缓存避免反复打接口）。
	 * 应用没有通讯录权限时返回 undefined，由上层退化为 open_id 尾号。
	 */
	async resolveUserName(openId: string): Promise<string | undefined> {
		if (!openId) return undefined;
		const cached = this.userNames.get(openId);
		if (cached && this.now() - cached.at < 10 * 60_000) return cached.name;
		let name: string | undefined;
		try {
			const res = await this.authedRequest({
				url: `/open-apis/contact/v3/users/${openId}`, method: "GET", params: { user_id_type: "open_id" },
			}) as { code?: number; data?: { user?: { name?: string; nickname?: string } } };
			if (!res?.code) name = res?.data?.user?.name || res?.data?.user?.nickname || undefined;
		} catch (error) {
			this.deps.log?.("debug", "feishu.transport.user_name_failed", { error: error instanceof Error ? error.message : String(error) });
		}
		this.userNames.delete(openId);
		this.userNames.set(openId, { name, at: this.now() });
		if (this.userNames.size > 1_000) this.userNames.delete(this.userNames.keys().next().value!);
		return name;
	}

	/** 带 tenant token 的 REST 请求（lark SDK client.request 自动附 token）。 */
	async authedRequest(opts: { url: string; method: string; params?: unknown; data?: unknown }): Promise<unknown> {
		if (!this.client) throw new Error("transport not started");
		return this.client.request({ ...opts, method: opts.method });
	}

	/** 添加表情回应（hermes 式"处理中"指示）：POST reactions。返回 reaction_id。 */
	async addReaction(messageId: string, emoji: string): Promise<string | undefined> {
		return addMessageReaction(this.restHost(), messageId, emoji);
	}

	/** 移除表情回应（处理完成）。 */
	async removeReaction(messageId: string, reactionId: string): Promise<boolean> {
		return removeMessageReaction(this.restHost(), messageId, reactionId);
	}

	/** REST 出站原语（sender 复用同一 client）。与 authedRequest 同一实现（SDK client 自动附 token）。 */
	async rawRequest(opts: { url: string; method: string; params?: unknown; data?: unknown }): Promise<unknown> {
		return this.authedRequest(opts);
	}

	/** 更新已发出的交互卡片（文本用 PUT，卡片用 PATCH，实现见 `transport-rest.ts`）。 */
	async updateCard(messageId: string, card: unknown): Promise<boolean> {
		return patchInteractiveCard(this.restHost(), messageId, card);
	}

	/** 进度消息：编辑已发消息内容（飞书 im.v1.message.update 是 PUT——PATCH 会 400）。 */
	async editMessage(messageId: string, text: string): Promise<boolean> {
		return putTextMessage(this.restHost(), messageId, text);
	}

	/** 进度消息：撤回消息（im.v1.message.recall）。 */
	async recallMessage(messageId: string): Promise<boolean> {
		return deleteRecalledMessage(this.restHost(), messageId);
	}

	/** 获取机器人身份：/open-apis/bot/v3/info（带 TTL 缓存，避免高频重启打爆接口）。 */
	async hydrateBotIdentity(): Promise<BotIdentity> {
		const ttl = this.deps.probeTtlMs ?? 60_000;
		if (this.probeCache && this.now() - this.probeCache.at < ttl) return this.probeCache.identity;
		for (let attempt = 1; attempt <= 3; attempt++) {
			try {
				const res = (await this.authedRequest({ url: "/open-apis/bot/v3/info", method: "GET" })) as Record<string, unknown>;
				const data = (res?.bot ?? res?.data ?? res) as Record<string, unknown>;
				const identity: BotIdentity = {
					openId: typeof data.open_id === "string" ? data.open_id : undefined,
					name:
						typeof data.bot_name === "string"
							? data.bot_name
							: typeof data.app_name === "string"
								? data.app_name
								: typeof data.name === "string"
									? data.name
									: undefined,
					userId: typeof data.user_id === "string" ? data.user_id : undefined,
				};
				if (identity.openId || identity.name) {
					this.probeCache = { at: this.now(), identity };
					return identity;
				}
			} catch (err) {
				this.deps.log?.("error", "feishu.transport.bot_probe_failed", {
					error: err instanceof Error ? err.message : String(err),
					attempt,
				});
				if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 1000));
			}
		}
		return {};
	}

	// ------------------------------------------------------------ 入站 ----

	private dispatchInbound(raw: unknown): void {
		const root = (raw ?? {}) as Record<string, unknown>;
		const body = (root.event ?? root) as Record<string, unknown>;
		const msg = (body.message ?? body) as Record<string, unknown>;
		const key = typeof msg.chat_id === "string" ? msg.chat_id : "";
		this.inboundInFlight += 1;
		const previous = this.inboundTails.get(key) ?? Promise.resolve();
		const next = previous.then(() => this.handleRawMessage(raw)).catch((error: unknown) => {
			this.deps.log?.("error", "feishu.transport.inbound_failed", { error: error instanceof Error ? error.message : String(error) });
		}).finally(() => {
			this.inboundInFlight -= 1;
			if (this.inboundTails.get(key) === next) this.inboundTails.delete(key);
		});
		this.inboundTails.set(key, next);
	}

	/**
	 * 事件解包：SDK 可能传 { event: {...} }，也可能直接传事件体。
	 * 消息字段在 event.message 子对象、sender 在 event 顶层。
	 */
	private async handleRawMessage(raw: unknown): Promise<void> {
		const root = (raw ?? {}) as Record<string, unknown>;
		const body = (root.event ?? root) as Record<string, unknown>;
		const msg = (body.message ?? body) as Record<string, unknown>;
		const messageId = typeof msg.message_id === "string" ? msg.message_id : undefined;
		if (!messageId) {
			this.deps.log?.("debug", "feishu.transport.drop_malformed", {
				rawType: Array.isArray(raw) ? "array" : typeof raw,
				keys: raw && typeof raw === "object" ? Object.keys(raw as Record<string, unknown>).slice(0, 12) : [],
			});
			return;
		}
		const sender = (body.sender ?? msg.sender ?? {}) as Record<string, unknown>;
		const senderIdObj = (sender.sender_id ?? {}) as Record<string, unknown>;

		// 组装 normalize 输入（保持与 normalize.ts 的纯函数约定）
		const normalized = await this.normalizeInbound({
			messageId,
			chatId: (msg.chat_id as string) ?? "",
			chatType: (msg.chat_type as string) ?? "p2p",
			messageType: (msg.message_type as string) ?? "text",
			content: (msg.content as string) ?? "",
			sender: { sender_id: senderIdObj, sender_type: sender.sender_type },
			mentions: Array.isArray(msg.mentions) ? (msg.mentions as unknown[]) : undefined,
			parentId: typeof msg.parent_id === "string" ? msg.parent_id : undefined,
			upperMessageId: typeof msg.upper_message_id === "string" ? msg.upper_message_id : undefined,
			rootId: typeof msg.root_id === "string" ? msg.root_id : undefined,
			threadId: typeof msg.thread_id === "string" ? msg.thread_id : undefined,
			bot: this.botIdentity,
		});

		if (!normalized) return;
		// 过滤自己发出的消息
		if (normalized.isBot && normalized.senderId === this.botIdentity.openId) {
			this.deps.log?.("debug", "feishu.transport.drop_self_echo", { messageId });
			return;
		}
		await this.deps.onMessage(normalized);
	}

	/** 规范化（委托给 normalize.ts 纯函数；供测试与 transport 共用）。 */
	async normalizeInbound(input: Parameters<typeof normalizeFeishuMessage>[0]): Promise<FeishuInboundMessage | undefined> {
		const out = normalizeFeishuMessage(input);
		if (!out.messageId) return undefined;
		return out;
	}
}
