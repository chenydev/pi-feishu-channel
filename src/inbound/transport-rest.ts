/**
 * 飞书 REST 辅助（由 `FeishuTransport` 调用）：
 * - 消息拉取（被引用消息原文、断线时间窗历史消息）
 * - 媒体下载与图片/文件/语音上传（含 Ogg Opus 时长计算）
 * - 私聊发送、群名与群成员查询
 * - 卡片发送/更新、文本消息编辑/撤回、表情回应增删
 *
 * 与 `transport.ts` 的 WS 长连生命周期及事件分发解耦。
 */
import { randomUUID } from "node:crypto";
import { apiErrorCode, assertApiOk, isReplyFallbackCode } from "../outbound/api-errors.js";
import type { BotIdentity, FeishuInboundMessage, ResourceRef } from "../types.js";
import { UNREADABLE_CARD_TEXT } from "./card-text.js";
import { normalizeFeishuMessage } from "./normalize.js";
import type { LarkSdkClient, TransportDeps } from "./transport.js";

export interface TransportRestHost {
	client: LarkSdkClient | undefined;
	botIdentity: BotIdentity;
	authedRequest(opts: { url: string; method: string; params?: unknown; data?: unknown }): Promise<unknown>;
	rawRequest(opts: { url: string; method: string; params?: unknown; data?: unknown }): Promise<unknown>;
	normalizeInbound(input: Parameters<typeof normalizeFeishuMessage>[0]): Promise<FeishuInboundMessage | undefined>;
	log?: TransportDeps["log"];
}

/**
 * 拉取被回复消息原文（回复链路可见性的关键）。失败返回 undefined。
 * 任意消息类型都走 normalize（post/合并转发/分享群名片/卡片都转成可读文本），
 * 不再把 post 的原始 JSON 塞进提示词。
 */
export async function fetchQuotedMessageText(
	host: TransportRestHost,
	messageId: string,
	expectedChatId?: string,
	ownCardText?: string,
): Promise<string | undefined> {
	try {
		const res = (await host.authedRequest({ url: `/open-apis/im/v1/messages/${messageId}`, method: "GET" })) as Record<string, unknown>;
		assertApiOk(res, "get quoted message");
		const data = (res?.data ?? res) as Record<string, unknown>;
		const items = Array.isArray(data?.items) ? (data.items as Array<Record<string, unknown>>) : undefined;
		const msg = (items?.[0] ?? data?.message ?? data) as Record<string, unknown> | undefined;
		if (!msg || msg.deleted === true) return undefined;
		if (expectedChatId !== undefined && msg.chat_id !== expectedChatId) return undefined;
		if (typeof msg.message_id === "string" && msg.message_id !== messageId) return undefined;
		// 实测（2026-09-02）：content 在 body.content（嵌套 JSON），顶层 content 缺失
		const body = (msg.body ?? {}) as Record<string, unknown>;
		const content = typeof msg.content === "string" ? msg.content : typeof body.content === "string" ? body.content : undefined;
		let messageType = typeof msg.msg_type === "string" ? msg.msg_type : typeof msg.message_type === "string" ? msg.message_type : "text";
		if (messageType !== "interactive" && content) {
			try {
				if (JSON.parse(content)?.type === "card") messageType = "interactive";
			} catch { /* 非 JSON 内容交给 normalize */ }
		}
		// CardKit 可能只返回 card_id。先完成飞书侧可读性校验，再使用本地已送达的正文。
		if (messageType === "interactive" && expectedChatId && ownCardText?.trim()) return ownCardText;
		if (!content) return undefined;
		const normalized = normalizeFeishuMessage({
			messageId,
			chatId: typeof msg.chat_id === "string" ? msg.chat_id : "",
			chatType: "group",
			messageType,
			content,
			sender: { sender_id: {}, sender_type: undefined },
			mentions: Array.isArray(msg.mentions) ? msg.mentions : undefined,
			bot: host.botIdentity,
		});
		const text = normalized.text.trim();
		return text && text !== UNREADABLE_CARD_TEXT ? text : undefined;
	} catch (err) {
		host.log?.("warn", "feishu.transport.quote_fetch_failed", {
			messageId,
			error: err instanceof Error ? err.message : String(err),
		});
		return undefined;
	}
}

/**
 * 按 chat 拉取时间窗内的历史消息（断线补收用）。
 *
 * 返回 `hasMore`：接口在这一页之后还有记录 —— 调用方据此判断补收是否被截断。
 * 取数按**时间倒序**（`ByCreateTimeDesc`）再翻回升序：接口单页最多 50 条，
 * 超出时丢掉的是更早的消息，用户最后问的那几条一定在里面。
 */
export async function fetchChatHistory(
	host: TransportRestHost,
	chatId: string,
	startTimeMs: number,
	endTimeMs: number,
	limit = 50,
	pageToken?: string,
): Promise<{ messages: FeishuInboundMessage[]; hasMore: boolean; pageToken?: string; skipped?: number }> {
	const res = (await host.authedRequest({
		url: "/open-apis/im/v1/messages",
		method: "GET",
		params: {
			// 枚举值是 "chat" / "thread"；写成 "chat_id" 会被接口以 400 拒绝（补收因此从未成功过）。
			container_id_type: "chat",
			container_id: chatId,
			start_time: String(Math.floor(startTimeMs / 1000)),
			end_time: String(Math.ceil(endTimeMs / 1000)),
			sort_type: "ByCreateTimeDesc",
			...(pageToken ? { page_token: pageToken } : {}),
			// 接口单页上限 50；超出时按倒序保留最新的（`hasMore` 会告诉调用方被截断了）
			page_size: Math.max(1, Math.min(50, limit)),
		},
	})) as Record<string, unknown>;
	const data = (res.data ?? res) as Record<string, unknown>;
	assertApiOk(res, "list chat history");
	const items = Array.isArray(data.items) ? data.items as Array<Record<string, unknown>> : [];
	const hasMore = data.has_more === true;
	const output: FeishuInboundMessage[] = [];
	for (const item of items.slice(0, limit)) {
		const body = (item.body ?? {}) as Record<string, unknown>;
		const sender = (item.sender ?? {}) as Record<string, unknown>;
		if (item.deleted || item.updated || item.chat_id !== chatId || sender.sender_type !== "user" ||
			sender.id_type !== "open_id" || item.msg_type !== "text" || (item.chat_type && item.chat_type !== "group")) continue;
		const rawSenderId = sender.id ?? sender.sender_id ?? {};
		const idType = typeof sender.id_type === "string" ? sender.id_type : "open_id";
		const senderId = typeof rawSenderId === "string" ? { [idType]: rawSenderId } : rawSenderId as Record<string, unknown>;
		const normalized = await host.normalizeInbound({
			messageId: typeof item.message_id === "string" ? item.message_id : "",
			chatId: typeof item.chat_id === "string" ? item.chat_id : chatId,
			chatType: typeof item.chat_type === "string" ? item.chat_type : "group",
			messageType: typeof item.msg_type === "string" ? item.msg_type : typeof item.message_type === "string" ? item.message_type : "text",
			content: typeof body.content === "string" ? body.content : typeof item.content === "string" ? item.content : "",
			sender: { sender_id: senderId, sender_type: sender.sender_type },
			mentions: Array.isArray(item.mentions) ? item.mentions : undefined,
			parentId: typeof item.parent_id === "string" ? item.parent_id : undefined,
			rootId: typeof item.root_id === "string" ? item.root_id : undefined,
			threadId: typeof item.thread_id === "string" ? item.thread_id : undefined,
			bot: host.botIdentity,
		});
		if (normalized) output.push({ ...normalized, ts: Number(item.create_time) });
	}
	// 倒序取回、翻成升序交给调用方：补收按时间顺序处理
	output.reverse();
	return { messages: output, hasMore, pageToken: typeof data.page_token === "string" ? data.page_token : undefined, skipped: items.length - output.length };
}

export async function downloadMessageResource(
	client: LarkSdkClient | undefined,
	ref: ResourceRef,
	maxBytes: number,
): Promise<{ buffer: Buffer; mimeType?: string }> {
	const messageResource = client?.im?.v1?.messageResource;
	if (!messageResource) throw new Error("messageResource.get unavailable");
	const response = await messageResource.get({
		params: { type: ref.kind === "image" ? "image" : "file" },
		path: { message_id: ref.messageId, file_key: ref.key },
	});
	const headers = response.headers ?? {};
	const declared = Number(headers["content-length"] ?? headers["Content-Length"] ?? 0);
	if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`resource too large: ${declared} > ${maxBytes}`);
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of response.getReadableStream()) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
		total += buffer.length;
		if (total > maxBytes) throw new Error(`resource too large: ${total} > ${maxBytes}`);
		chunks.push(buffer);
	}
	const contentType = headers["content-type"] ?? headers["Content-Type"];
	return { buffer: Buffer.concat(chunks), mimeType: typeof contentType === "string" ? contentType.split(";")[0]?.trim() : undefined };
}

export async function uploadMessageImage(client: LarkSdkClient | undefined, image: Buffer): Promise<string> {
	const api = client?.im?.v1?.image;
	if (!api) throw new Error("image.create unavailable");
	const response = await api.create({ data: { image_type: "message", image } }) as { image_key?: string; data?: { image_key?: string } };
	const key = response.data?.image_key ?? response.image_key;
	if (!key) throw new Error("upload image failed: no image_key");
	return key;
}

export async function uploadMessageFile(
	client: LarkSdkClient | undefined,
	fileName: string,
	file: Buffer,
	fileType: "stream" | "mp4" | "opus" = "stream",
): Promise<string> {
	const api = client?.im?.v1?.file;
	if (!api) throw new Error("file.create unavailable");
	// opus 带上时长（毫秒），否则客户端语音条显示 0 秒
	const duration = fileType === "opus" ? oggOpusDurationMs(file) : undefined;
	const response = await api.create({ data: { file_type: fileType, file_name: fileName, file, ...(duration ? { duration } : {}) } }) as { file_key?: string; data?: { file_key?: string } };
	const key = response.data?.file_key ?? response.file_key;
	if (!key) throw new Error("upload file failed: no file_key");
	return key;
}

/** 私聊某个用户（receive_id_type=open_id），返回 messageId 与私聊 chatId。 */
export async function sendUserMessage(
	host: TransportRestHost,
	openId: string,
	msgType: "text" | "interactive" | "file",
	content: unknown,
): Promise<{ messageId: string; chatId?: string }> {
	const response = await host.rawRequest({
		url: "/open-apis/im/v1/messages", method: "POST",
		params: { receive_id_type: "open_id" },
		data: { uuid: randomUUID(), receive_id: openId, msg_type: msgType, content: JSON.stringify(content) },
	});
	assertApiOk(response, "send to user");
	const data = (response as { data?: { message_id?: string; chat_id?: string } }).data;
	const messageId = data?.message_id;
	if (!messageId) throw new Error("send to user returned no message_id");
	return { messageId, ...(data?.chat_id ? { chatId: data.chat_id } : {}) };
}

/** 群名（放行卡上要让管理员认得出是哪个群）；失败返回 undefined。 */
export async function fetchChatName(host: TransportRestHost, chatId: string): Promise<string | undefined> {
	try {
		const response = await host.rawRequest({ url: `/open-apis/im/v1/chats/${chatId}`, method: "GET" }) as { code?: number; data?: { name?: string } };
		return response?.code === 0 || response?.code === undefined ? response?.data?.name : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 开通申请：群成员 open_id（只含真人，不含机器人）。拿不到（缺 im:chat.members:read 权限等）返回 undefined，
 * 调用方按"管理员不在群里"处理 —— 转为私聊审批，不会因此失败。最多翻 10 页（1000 人）。
 */
export async function fetchChatMemberIds(host: TransportRestHost, chatId: string): Promise<Set<string> | undefined> {
	const ids = new Set<string>();
	let pageToken: string | undefined;
	try {
		for (let page = 0; page < 10; page++) {
			const response = await host.rawRequest({
				url: `/open-apis/im/v1/chats/${chatId}/members`, method: "GET",
				params: { member_id_type: "open_id", page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
			}) as { code?: number; msg?: string; data?: { items?: Array<{ member_id?: string }>; has_more?: boolean; page_token?: string } };
			if (response?.code !== undefined && response.code !== 0) {
				host.log?.("warn", "feishu.transport.chat_members_failed", { chatId, code: response.code, msg: response.msg, hint: "需要应用具备「获取群成员」权限（im:chat.members:read）；缺失时开通申请改为私聊归属人" });
				return undefined;
			}
			for (const item of response?.data?.items ?? []) if (item.member_id) ids.add(item.member_id);
			if (!response?.data?.has_more || !response.data.page_token) break;
			pageToken = response.data.page_token;
		}
		return ids;
	} catch (error) {
		host.log?.("warn", "feishu.transport.chat_members_failed", { chatId, error: error instanceof Error ? error.message : String(error) });
		return undefined;
	}
}

/**
 * 发交互卡片（审批卡、状态卡等）。业务码非 0 视为失败（抛出）；
 * 被回复消息已撤回/不存在时回退为直接发送 —— 否则审批卡根本没发出去，工具只能干等到超时。
 */
export async function sendInteractiveCard(
	host: TransportRestHost,
	chatId: string,
	card: unknown,
	opts: { replyTo?: string; threadId?: string } = {},
): Promise<string | undefined> {
	const content = JSON.stringify(card);
	const create = () => host.rawRequest({
		url: "/open-apis/im/v1/messages", method: "POST",
		params: opts.threadId ? { receive_id_type: "thread_id" } : { receive_id_type: "chat_id" },
		data: { uuid: randomUUID(), receive_id: opts.threadId ?? chatId, msg_type: "interactive", content },
	});
	let response: unknown;
	if (opts.replyTo) {
		try {
			response = await host.rawRequest({
				url: `/open-apis/im/v1/messages/${opts.replyTo}/reply`, method: "POST",
				data: { uuid: randomUUID(), msg_type: "interactive", content, reply_in_thread: Boolean(opts.threadId) },
			});
			if (isReplyFallbackCode((response as { code?: number } | undefined)?.code)) response = await create();
		} catch (error) {
			if (!isReplyFallbackCode(apiErrorCode(error))) throw error;
			response = await create();
		}
	} else {
		response = await create();
	}
	assertApiOk(response, "send card");
	const messageId = (response as { data?: { message_id?: string } }).data?.message_id;
	if (!messageId) throw new Error("send card returned no message_id");
	return messageId;
}

/** 添加表情回应（hermes 式"处理中"指示）：POST reactions。返回 reaction_id。 */
export async function addMessageReaction(host: TransportRestHost, messageId: string, emoji: string): Promise<string | undefined> {
	try {
		const res = (await host.authedRequest({
			url: `/open-apis/im/v1/messages/${messageId}/reactions`,
			method: "POST",
			data: { reaction_type: { emoji_type: emoji } },
		})) as Record<string, unknown>;
		const data = (res?.data ?? res) as Record<string, unknown>;
		return typeof data?.reaction_id === "string" ? data.reaction_id : undefined;
	} catch (err) {
		host.log?.("debug", "feishu.transport.reaction_add_failed", {
			messageId,
			error: err instanceof Error ? err.message : String(err),
		});
		return undefined;
	}
}

/** 移除表情回应（处理完成）。 */
export async function removeMessageReaction(host: TransportRestHost, messageId: string, reactionId: string): Promise<boolean> {
	try {
		await host.authedRequest({
			url: `/open-apis/im/v1/messages/${messageId}/reactions/${reactionId}`,
			method: "DELETE",
		});
		return true;
	} catch (err) {
		host.log?.("debug", "feishu.transport.reaction_remove_failed", {
			messageId,
			error: err instanceof Error ? err.message : String(err),
		});
		return false;
	}
}

/** 更新已发出的交互卡片（文本用 PUT，卡片用 PATCH）。 */
export async function patchInteractiveCard(host: TransportRestHost, messageId: string, card: unknown): Promise<boolean> {
	try {
		if (!host.client) throw new Error("transport not started");
		const response = (await host.client.request({
			url: `/open-apis/im/v1/messages/${messageId}`,
			method: "PATCH",
			data: { content: JSON.stringify(card) },
		})) as { code?: number; msg?: string } | undefined;
		if (response && typeof response.code === "number" && response.code !== 0) {
			host.log?.("warn", "feishu.transport.card_update_rejected", {
				messageId, code: response.code, msg: response.msg,
			});
			return false;
		}
		return true;
	} catch (err) {
		host.log?.("warn", "feishu.transport.card_update_failed", {
			messageId, error: err instanceof Error ? err.message : String(err),
		});
		return false;
	}
}

/** 编辑已发文本消息（im.v1.message.update 为 PUT）。 */
export async function putTextMessage(host: TransportRestHost, messageId: string, text: string): Promise<boolean> {
	try {
		if (!host.client) throw new Error("transport not started");
		const response = (await host.client.request({
			url: `/open-apis/im/v1/messages/${messageId}`,
			method: "PUT",
			data: { content: JSON.stringify({ text }), msg_type: "text" },
		})) as { code?: number; msg?: string } | undefined;
		if (response && typeof response.code === "number" && response.code !== 0) {
			host.log?.("warn", "feishu.transport.edit_rejected", {
				messageId,
				code: response.code,
				msg: response.msg,
			});
			return false;
		}
		return true;
	} catch (err) {
		host.log?.("warn", "feishu.transport.edit_failed", {
			messageId,
			error: err instanceof Error ? err.message : String(err),
		});
		return false;
	}
}

/** 撤回消息（im.v1.message.recall）。 */
export async function deleteRecalledMessage(host: TransportRestHost, messageId: string): Promise<boolean> {
	try {
		if (!host.client) throw new Error("transport not started");
		assertApiOk(await host.client.request({
			url: `/open-apis/im/v1/messages/${messageId}`,
			method: "DELETE",
		}), "recall");
		return true;
	} catch (err) {
		host.log?.("warn", "feishu.transport.recall_failed", {
			messageId,
			error: err instanceof Error ? err.message : String(err),
		});
		return false;
	}
}

/**
 * Ogg Opus 时长（毫秒）= 最后一页的 granule position / 48kHz（Opus 在 Ogg 里固定 48k 时钟）。
 * 解析失败返回 undefined（不带 duration 上传，不影响发送）。
 */
export function oggOpusDurationMs(buffer: Buffer): number | undefined {
	try {
		const last = buffer.lastIndexOf("OggS");
		if (last < 0 || last + 14 > buffer.length) return undefined;
		const granule = buffer.readBigInt64LE(last + 6);
		if (granule <= 0n) return undefined;
		const ms = Number((granule * 1000n) / 48000n);
		return Number.isFinite(ms) && ms > 0 ? ms : undefined;
	} catch {
		return undefined;
	}
}
