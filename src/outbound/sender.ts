/**
 * 出站发送核心（sender）：markdown 格式化 → chunking → reply/create + uuid 幂等 → 失败回退。
 * 参考 hermes send/_build_reply_message_body。
 */
import { randomUUID } from "node:crypto";
import type { BridgeConfig, SendOptions, SendResult } from "../types.js";
import type { FeishuTransport } from "../inbound/transport.js";
import { readVerifiedArtifact, type ValidatedArtifact } from "./artifact.js";
import type { ContinuationTarget } from "./streaming-card.js";
import { chunkCardMarkdown, chunkMarkdown } from "./markdown-chunks.js";
import { isEditExhausted, isReplyFallbackCode, normalizeApiError, normalizeApiResponse } from "./api-errors.js";

export const MAX_MESSAGE_LENGTH = 16_000;
const MARKDOWN_HINT_RE = /(```|^#{1,6}\s|^\s*[-*]\s|^\s*\d+\.\s|\|.*\|)/m;

export interface SenderDeps {
	onPageDelivered?: (messageId: string, conversationKey: string, text: string) => void;
	config: BridgeConfig;
	transport: FeishuTransport;
	/** 发送成功后回调（用于 LastSentCache 记录 replyToBot 判定）。 */
	onSent?: (chatId: string, messageId: string) => void;
	log?: (level: "debug" | "info" | "warn" | "error", msg: string, meta?: unknown) => void;
	setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface SendResponse {
	code?: number;
	msg?: string;
	retry_after?: number;
	retry_after_ms?: number;
	data?: { message_id?: string };
}

export interface PreparedSend {
	page?: { first?: ContinuationTarget; conversationKey: string; body: string };
	chatId: string;
	msgType: "text" | "post";
	payload: string;
	plainTextPayload: string;
	opts: SendOptions;
	uuid: string;
	contentFallbackUuid: string;
	routeFallbackUuid: string;
	/** 回退 POST 之前落盘，重试直接沿用该路由与 UUID。 */
	fallbackRoute?: "plain" | "create" | "plainCreate" | "chat" | "editCreate";
}

export interface PreparedMediaSend extends ValidatedArtifact {
	type: "media";
	chatId: string;
	opts: SendOptions;
	uuid: string;
	routeFallbackUuid: string;
	/** 回退 POST 之前落盘，重试直接沿用该路由与 UUID。 */
	fallbackRoute?: "plain" | "create" | "plainCreate" | "chat" | "editCreate";
	uploadKey?: string;
	uploadedAsFile?: boolean;
}

export type PreparedDelivery = PreparedSend | PreparedMediaSend;
export type DeliveryCheckpoint = (patch: Partial<PreparedMediaSend>) => void;

export function isPreparedMedia(request: PreparedDelivery): request is PreparedMediaSend {
	return (request as PreparedMediaSend).type === "media";
}

export function feishuMessageTypeForMedia(mediaType: PreparedMediaSend["mediaType"]): "image" | "file" | "media" | "audio" {
	return mediaType === "video" ? "media" : mediaType;
}

function responseSucceeded(res: unknown): res is SendResponse {
	const r = res as SendResponse | undefined;
	return Boolean(r && typeof r === "object" && r.code === 0);
}

function errorToResult(error: unknown): SendResult {
	// 统一分类 —— 同时看 HTTP status、业务码、响应体与 Retry-After 响应头。
	const normalized = normalizeApiError(error);
	return {
		success: false,
		error: normalized.message,
		retryable: normalized.retryable,
		errorCode: normalized.code ?? normalized.status,
		retryAfterMs: normalized.retryAfterMs,
		errorClass: normalized.errorClass,
	};
}

/** 截断为 maxLen 字符（grapheme 边界切分 + 围栏跨片保留，不再拆坏 emoji/代码块）。 */
export function truncateMessage(text: string, maxLen = MAX_MESSAGE_LENGTH): string[] {
	return chunkMarkdown(text, maxLen);
}

/**
 * markdown 文本 → 飞书 post 富文本 payload（`md` 标签，客户端原生渲染加粗/标题/列表/表格）。
 *
 * 每个 ``` 代码块单独成一行 `md` 元素：飞书的 md 渲染器在一个大元素里遇到围栏时，
 * 可能把围栏之后的正文吞掉（hermes #26841 同款处理）。
 * 无 markdown 特征时返回 undefined → 调用方用 text 类型发送（纯文本没必要走 post）。
 */
export function buildMarkdownPostPayload(content: string): string | undefined {
	if (!MARKDOWN_HINT_RE.test(content) && !/\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)|`[^`]+`/.test(content)) return undefined;
	const rows: unknown[][] = [];
	let current: string[] = [];
	let inFence = false;
	const flush = (): void => {
		const segment = current.join("\n");
		if (segment.trim()) rows.push([{ tag: "md", text: segment }]);
		current = [];
	};
	for (const rawLine of content.split("\n")) {
		const isFence = /^\s*```/.test(rawLine);
		if (isFence && !inFence) flush(); // 开围栏：之前的正文自成一行
		current.push(rawLine);
		if (isFence) {
			inFence = !inFence;
			if (!inFence) flush(); // 闭围栏：代码块自成一行
		}
	}
	flush();
	return JSON.stringify({
		zh_cn: {
			title: "",
			content: rows.length > 0 ? rows : [[{ tag: "md", text: content }]],
		},
	});
}

/** 去 markdown 纯文本（post 被拒降级用）。 */
export function stripMarkdownToPlainText(text: string): string {
	return text
		.replace(/```[\w]*\n?/g, "")
		.replace(/^#{1,6}\s*/gm, "")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/^\s*[-*]\s+/gm, "• ")
		.trim();
}

/** 每页独立 UUID，首卡替换已存在的正文元素，续页发送完整的静态卡片。 */
export function prepareCardPages(chatId: string, content: string, opts: SendOptions, first: ContinuationTarget, conversationKey: string): PreparedSend[] {
	return chunkCardMarkdown(content, first.maxChars).map((body, index) => ({
		chatId, opts, msgType: "text",
		payload: JSON.stringify({ text: body }),
		plainTextPayload: JSON.stringify({ text: body }),
		uuid: randomUUID(), contentFallbackUuid: randomUUID(), routeFallbackUuid: randomUUID(),
		page: { first: index === 0 ? first : undefined, conversationKey, body },
	}));
}

export class Sender {
	private sending = new Map<string, Promise<SendResult>>();

	constructor(private deps: SenderDeps) {}

	/**
	 * 发送一条（或多条 chunk）消息到 chat。
	 * @returns 最后 chunk 的结果；多 chunk 时首 chunk 失败即抛（调用方处理）。
	 */
	async send(chatId: string, content: string, opts: SendOptions = {}): Promise<SendResult> {
		const prepared = this.prepare(chatId, content, opts);
		let last: SendResult = { success: false, error: "empty" };
		for (const request of prepared) {
			last = await this.sendPrepared(request);
			if (!last.success) return last;
		}
		return last;
	}

	/** 将一条逻辑消息渲染为可持久化的 API 请求；每个 chunk 有独立且稳定的 UUID。 */
	prepare(chatId: string, content: string, opts: SendOptions = {}): PreparedSend[] {
		const preferPost = Boolean(buildMarkdownPostPayload(content));
		return truncateMessage(content).map((chunk, index) => {
			const post = preferPost ? buildMarkdownPostPayload(chunk) : undefined;
			return {
				chatId,
				msgType: post ? "post" : "text",
				payload: post ?? JSON.stringify({ text: chunk }),
				plainTextPayload: JSON.stringify({ text: stripMarkdownToPlainText(chunk) }),
				opts: { ...opts, editMessageId: index === 0 ? opts.editMessageId : undefined },
				uuid: randomUUID(),
				contentFallbackUuid: randomUUID(),
				routeFallbackUuid: randomUUID(),
			};
		});
	}

	prepareMedia(chatId: string, artifact: ValidatedArtifact, opts: SendOptions = {}): PreparedMediaSend {
		return {
			type: "media",
			...artifact,
			chatId,
			opts: { ...opts },
			uuid: randomUUID(),
			routeFallbackUuid: randomUUID(),
		};
	}

	/** 发送一个已渲染请求；供 durable outbox 重试，同一对象的 UUID 始终不变。 */
	async sendPrepared(request: PreparedDelivery, checkpoint?: DeliveryCheckpoint): Promise<SendResult> {
		const key = request.uuid;
		const inflight = this.sending.get(key);
		if (inflight) return inflight; // 同内容并发去重（幂等辅助）

		const p = isPreparedMedia(request) ? this.doSendMedia(request, checkpoint) : this.doSendPrepared(request, checkpoint);
		this.sending.set(key, p);
		try {
			const result = await p;
			if (result.success && result.messageId) {
				this.deps.onSent?.(request.chatId, result.messageId);
				if (!isPreparedMedia(request) && request.page && !request.fallbackRoute) {
					this.deps.onPageDelivered?.(result.messageId, request.page.conversationKey, request.page.body);
				}
			}
			return result;
		} finally {
			this.sending.delete(key);
		}
	}

	private async doSendMedia(request: PreparedMediaSend, checkpoint?: DeliveryCheckpoint): Promise<SendResult> {
		try {
			let uploadKey = request.uploadKey;
			if (!uploadKey) {
				const buffer = readVerifiedArtifact(request);
				if (request.mediaType === "image") uploadKey = await this.deps.transport.uploadImage(buffer);
				else {
					const nativeType = request.mediaType === "video" ? "mp4" : request.mediaType === "audio" ? "opus" : "stream";
					try {
						uploadKey = await this.deps.transport.uploadFile(request.fileName, buffer, nativeType);
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						if (nativeType === "stream" || !/(?:unsupported|not support|file.?type|invalid.*(?:mp4|opus)|234006)/i.test(detail)) throw error;
						this.deps.log?.("warn", "feishu.sender.media_fallback_file", { mediaType: request.mediaType, error: detail.slice(0, 160) });
						uploadKey = await this.deps.transport.uploadFile(request.fileName, buffer, "stream");
						request.uploadedAsFile = true;
					}
				}
				request.uploadKey = uploadKey;
				checkpoint?.({ uploadKey, uploadedAsFile: request.uploadedAsFile });
			}
			const msgType = request.uploadedAsFile ? "file" : feishuMessageTypeForMedia(request.mediaType);
			const content = JSON.stringify(request.mediaType === "image" ? { image_key: uploadKey } : { file_key: uploadKey });
			const fallback = async (fallbackRoute: "chat" | "create") => {
				if (request.fallbackRoute !== fallbackRoute) {
					checkpoint?.({ fallbackRoute });
					request.fallbackRoute = fallbackRoute;
				}
				const opts = { ...request.opts, replyTo: undefined, threadId: fallbackRoute === "chat" ? undefined : request.opts.threadId };
				return this.toResult(await this.rawSend(request.chatId, msgType, content, opts, request.routeFallbackUuid), true);
			};
			if (request.fallbackRoute === "chat" || request.fallbackRoute === "create") return await fallback(request.fallbackRoute);
			const response = await this.rawSend(request.chatId, msgType, content, request.opts, request.uuid);
			// 话题内不支持该消息类型（常见于语音，99992402）→ 退化为发到会话本身
			if (request.opts.threadId && (response as SendResponse)?.code === 99992402) {
				this.deps.log?.("warn", "feishu.sender.thread_media_fallback", { mediaType: request.mediaType });
				return await fallback("chat");
			}
			if (request.opts.replyTo && !responseSucceeded(response)) {
				const code = (response as SendResponse)?.code;
				if (code !== undefined && isReplyFallbackCode(code)) {
					return await fallback("create");
				}
			}
			return this.toResult(response);
		} catch (error) {
			return errorToResult(error);
		}
	}

	private async doSendPrepared(request: PreparedSend, checkpoint?: DeliveryCheckpoint): Promise<SendResult> {
		const { chatId, opts } = request;
		try {
			const selectRoute = (fallbackRoute: NonNullable<PreparedSend["fallbackRoute"]>) => {
				checkpoint?.({ fallbackRoute });
				request.fallbackRoute = fallbackRoute;
			};
			if (request.page && !request.fallbackRoute) {
				const { first, body } = request.page;
				const element = { tag: "markdown", element_id: "stream", content: body };
				const payload = JSON.stringify({ schema: "2.0", body: { elements: [element] } });
				let res: unknown;
				try {
					res = first
						? await this.withTimeout(this.deps.transport.rawRequest({
							method: "PUT", url: `/open-apis/cardkit/v1/cards/${first.cardId}/elements/stream`,
							data: { element: JSON.stringify(element), sequence: first.sequence, uuid: request.uuid },
						}))
						: await this.rawSend(chatId, "interactive", payload, opts, request.uuid);
				} catch (error) {
					const rejected = (error as { response?: { data?: SendResponse } }).response?.data;
					if (!rejected?.code) throw error;
					res = rejected;
				}
				if (responseSucceeded(res)) return first ? { success: true, messageId: first.messageId } : this.toResult(res);
				const error = normalizeApiResponse(res);
				// 首卡已有流式前缀，无法确认覆盖成功时保留原卡及待核查正文。
				// 即使错误看起来像内容拒绝，也不能绕开这张卡另发相同正文。
				if (first) return { ...this.toResult(res), needsReview: !error.retryable || error.code === 300301 };
				const invalidContent = error.errorClass === "content_rejected" &&
					/invalid|illegal|malformed|unsupported|不合法|格式错误/i.test(error.message);
				if (!invalidContent && !isReplyFallbackCode(error.code) && error.code !== 300301) {
					return this.toResult(res);
				}
				// 只对明确被拒的这一页降级。换 UUID 前由 Outbox 检查前次发送是否已确认。
				selectRoute("plain");
			}
			const plain = request.fallbackRoute === "plain" || request.fallbackRoute === "plainCreate";
			let msgType = plain ? "text" as const : request.msgType;
			let payload = plain ? request.plainTextPayload : request.payload;
			if (request.fallbackRoute && request.fallbackRoute !== "plain") {
				const target = { ...opts, editMessageId: undefined, replyTo: request.fallbackRoute === "editCreate" ? opts.replyTo : undefined };
				return this.toResult(await this.rawSend(chatId, msgType, payload, target, request.routeFallbackUuid), true);
			}
			if (opts.editMessageId) {
				try {
					const edited = await this.rawEdit(opts.editMessageId, msgType, payload);
					if (responseSucceeded(edited)) return this.toResult(edited, false, false);
					const code = (edited as SendResponse)?.code;
					// 目标不可用或"编辑次数用完"都改发新消息（完整 final，不只是尾巴 ——
					// 旧消息停在半截草稿，新消息是唯一完整的答案）。
					if (code !== undefined && !isReplyFallbackCode(code) && !isEditExhausted(code, (edited as SendResponse)?.msg)) return this.toResult(edited);
				} catch (error) {
					const status = (error as { response?: { status?: number; data?: { code?: number; msg?: string } } }).response;
					const code = status?.data?.code ?? status?.status;
					const exhausted = isEditExhausted(status?.data?.code, status?.data?.msg ?? (error instanceof Error ? error.message : undefined));
					if (!exhausted && code !== 404 && (code === undefined || !isReplyFallbackCode(code))) throw error;
				}
				this.deps.log?.("info", "feishu.sender.edit_fallback_create", { editMessageId: opts.editMessageId, chatId });
				selectRoute("editCreate");
				const fallbackOpts = { ...opts, editMessageId: undefined };
				const fallback = await this.rawSend(chatId, msgType, payload, fallbackOpts, request.routeFallbackUuid);
				return this.toResult(fallback, true);
			}
			let res = await this.rawSend(chatId, msgType, payload, opts, plain ? request.contentFallbackUuid : request.uuid);
			// post 内容被 API 拒绝 → 降级 text 重发
			if (msgType === "post" && !responseSucceeded(res)) {
				const code = (res as SendResponse)?.code;
				const message = (res as SendResponse)?.msg ?? "";
				if (code && normalizeApiResponse(res).errorClass === "content_rejected" &&
					/invalid|illegal|unsupported|malformed|不合法|格式错误/i.test(message) && /post|content|param/i.test(message)) {
					this.deps.log?.("warn", "feishu.sender.post_fallback", { code, msg: (res as SendResponse)?.msg });
					selectRoute("plain");
					msgType = "text";
					payload = request.plainTextPayload;
					res = await this.rawSend(chatId, msgType, payload, opts, request.contentFallbackUuid);
				}
			}
			// reply 失败（撤回/不存在）→ 降级 create
			if (opts.replyTo && !responseSucceeded(res)) {
				const code = (res as SendResponse)?.code;
				if (code !== undefined && isReplyFallbackCode(code)) {
					this.deps.log?.("warn", "feishu.sender.reply_fallback", { code, replyTo: opts.replyTo, chatId });
					selectRoute(request.fallbackRoute === "plain" ? "plainCreate" : "create");
					res = await this.rawSend(chatId, msgType, payload, { ...opts, replyTo: undefined }, request.routeFallbackUuid);
					return this.toResult(res, true);
				}
			}
			return this.toResult(res);
		} catch (err) {
			this.deps.log?.("error", "feishu.sender.error", { error: err instanceof Error ? err.message : String(err) });
			return errorToResult(err);
		}
	}

	private async rawEdit(messageId: string, msgType: "text" | "post", payload: string): Promise<unknown> {
		return this.withTimeout(this.deps.transport.rawRequest({
			url: `/open-apis/im/v1/messages/${messageId}`,
			method: "PUT",
			data: { content: payload, msg_type: msgType },
		}));
	}

	private toResult(res: unknown, fallback = false, messageIdRequired = true): SendResult {
		if (responseSucceeded(res)) {
			const messageId = (res as SendResponse)?.data?.message_id;
			if (!messageIdRequired || (typeof messageId === "string" && messageId.length > 0)) return { success: true, messageId, fallback };
			return { success: false, error: "0: missing message_id", fallback, retryable: true, errorCode: 0, errorClass: "content_rejected" };
		}
		// 非 0 业务码（HTTP 成功）也走同一套分类与 retry-after 解析。
		const normalized = normalizeApiResponse(res);
		return {
			success: false,
			error: `${normalized.code ?? "?"}: ${normalized.message}`,
			fallback,
			retryable: normalized.retryable,
			errorCode: normalized.code,
			retryAfterMs: normalized.retryAfterMs,
			errorClass: normalized.errorClass,
		};
	}

	private async rawSend(chatId: string, msgType: "interactive" | "text" | "post" | "image" | "file" | "media" | "audio", payload: string, opts: SendOptions, uuidValue: string): Promise<unknown> {
		const req = opts.replyTo
			? this.deps.transport.rawRequest({
					url: `/open-apis/im/v1/messages/${opts.replyTo}/reply`,
					method: "POST",
					data: { content: payload, msg_type: msgType, uuid: uuidValue, reply_in_thread: Boolean(opts.threadId) },
				})
			: this.deps.transport.rawRequest({
					url: "/open-apis/im/v1/messages",
					method: "POST",
					params: opts.threadId ? { receive_id_type: "thread_id" } : { receive_id_type: "chat_id" },
					data: { receive_id: opts.threadId ?? chatId, msg_type: msgType, content: payload, uuid: uuidValue },
				});
		// 30s 超时保护：请求 settle 后必须清掉落败的 timer，否则每次成功发送
		// 都会让进程额外挂住 30 秒。
		return this.withTimeout(req);
	}

	private async withTimeout<T>(request: Promise<T>): Promise<T> {
		const setTimer = this.deps.setTimer ?? setTimeout;
		const clearTimer = this.deps.clearTimer ?? clearTimeout;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timeoutTimer = setTimer(() => reject(new Error("request timeout after 30s")), 30_000);
		});
		try {
			return await Promise.race([request, timeout]);
		} finally {
			if (timeoutTimer) clearTimer(timeoutTimer);
		}
	}
}
