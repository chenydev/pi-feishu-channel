import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationManager, sanitizeCommand } from "../src/session/conversation-manager.js";
import { PendingStore } from "../src/session/pending-store.js";
import { DEFAULT_CONFIG, type BridgeConfig, type FeishuInboundMessage, type SessionBackend } from "../src/types.js";
import { holdEventLoop } from "./hold-event-loop.js";

function config(over: Partial<BridgeConfig> = {}): BridgeConfig {
	return {
		...DEFAULT_CONFIG, allowChats: ["oc_group", "oc_chat", "oc_x", "oc_real_chat", "oc_a", "oc_b", "oc_g", "oc_y", "oc_other", "oc_ok"],
		reaction: { ...DEFAULT_CONFIG.reaction, enabled: false },
		footer: { enabled: false, showCost: false },
		...over,
	};
}

function message(messageId: string): FeishuInboundMessage {
	return {
		messageId,
		chatId: "oc_real_chat",
		chatType: "p2p",
		senderId: "ou_user",
		isBot: false,
		msgType: "text",
		text: `prompt-${messageId}`,
		mentions: [],
		resources: [],
		raw: undefined,
		ts: Date.now(),
	};
}

async function waitUntil(predicate: () => boolean, timeoutMs = 500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("waitUntil timeout");
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

function sender(sent: Array<{ chatId: string; text: string }>) {
	return {
		async send(chatId: string, text: string) {
			sent.push({ chatId, text });
			return { success: true, messageId: `om_${sent.length}` };
		},
	};
}

test("会话运行成功后退订事件，保留可复用 session", async () => {
	let subscribed = 0;
	let unsubscribed = 0;
	let disposed = 0;
	const sent: Array<{ chatId: string; text: string }> = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-success",
				async prompt() { return "done"; },
				subscribe() {
					subscribed += 1;
					return () => { unsubscribed += 1; };
				},
				async abort() {},
				async dispose() { disposed += 1; },
				modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config(),
		sessionDir: "/tmp/feishu-conversation-success",
		sessionBackend: backend,
		sender: sender(sent) as never,
	});

	await manager.route(message("m-success"));
	await waitUntil(() => sent.some((item) => item.text === "done"));
	await waitUntil(() => unsubscribed === 1);

	assert.equal(subscribed, 1);
	assert.equal(unsubscribed, 1);
	assert.equal(disposed, 0);
});

test("工具命令摘要脱敏并截断", () => {
	const sanitized = sanitizeCommand(`API_TOKEN=secret curl -H "Authorization: Bearer abc" --password hunter2 ${"x".repeat(300)}`);
	assert.doesNotMatch(sanitized, /secret|abc|hunter2/);
	assert.match(sanitized, /API_TOKEN=\*\*/);
	assert.ok(sanitized.length <= 180);
});

test("prompt 失败时释放 session、退订事件并移除处理中表情", async () => {
	let unsubscribed = 0;
	let disposed = 0;
	const removed: Array<{ messageId: string; reactionId: string }> = [];
	const sent: Array<{ chatId: string; text: string }> = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-error",
				async prompt() { throw new Error("model failed"); },
				subscribe() { return () => { unsubscribed += 1; }; },
				async abort() {},
				async dispose() { disposed += 1; },
				modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config({ reaction: { enabled: true, processingEmoji: "Typing" } }),
		sessionDir: "/tmp/feishu-conversation-error",
		sessionBackend: backend,
		sender: sender(sent) as never,
		reactions: {
			async add() { return "reaction-1"; },
			async remove(messageId, reactionId) {
				removed.push({ messageId, reactionId });
				return true;
			},
		},
	});

	await manager.route(message("m-error"));
	// 原始错误不外泄，群里只见类别文案
	await waitUntil(() => sent.some((item) => item.text.startsWith("处理出错：")));
	assert.equal(sent.some((item) => item.text.includes("model failed")), false);
	await waitUntil(() => removed.length === 1);

	assert.equal(disposed, 1);
	assert.equal(unsubscribed, 1);
	assert.deepEqual(removed, [{ messageId: "m-error", reactionId: "reaction-1" }]);
});

test("运行超时会 abort 并 dispose，下一条消息新建 session", async () => {
	let created = 0;
	let aborted = 0;
	let disposed = 0;
	let unsubscribed = 0;
	const sent: Array<{ chatId: string; text: string }> = [];
	const backend: SessionBackend = {
		async createSession() {
			created += 1;
			const ordinal = created;
			return {
				sessionId: `sid-${ordinal}`,
				prompt: ordinal === 1
					? async () => new Promise<never>(() => {})
					: async () => "recovered",
				subscribe() { return () => { unsubscribed += 1; }; },
				async abort() { aborted += 1; },
				async dispose() { disposed += 1; },
				modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config(),
		sessionDir: "/tmp/feishu-conversation-timeout",
		sessionBackend: backend,
		sender: sender(sent) as never,
		runIdleTimeoutMs: 15,
	});

	await manager.route(message("m-timeout"));
	await waitUntil(() => sent.some((item) => item.text.includes("没有收到模型的任何输出")));
	await waitUntil(() => disposed === 1 && unsubscribed === 1);
	await manager.route(message("m-next"));
	await waitUntil(() => sent.some((item) => item.text === "recovered"));

	assert.equal(created, 2);
	assert.equal(aborted, 1);
	assert.equal(disposed, 1);
	assert.equal(unsubscribed, 2);
	assert.ok(sent.every((item) => item.chatId === "oc_real_chat"));
});

test("最终回复只写入 durable outbox，进度消息仍走流式更新", async () => {
	const volatile: Array<{ chatId: string; text: string }> = [];
	const durable: Array<{ chatId: string; text: string; meta: { dedupeKey: string; laneKey: string; kind: string } }> = [];
	const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-durable",
				async prompt() { return "durable-final"; },
				subscribe() { return () => {}; },
				async abort() {},
				async dispose() {},
				modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config(),
		sessionDir: "/tmp/feishu-conversation-durable",
		sessionBackend: backend,
		sender: sender(volatile) as never,
		durableOutbox: {
			enqueue(chatId, text, _opts, meta) {
				durable.push({ chatId, text, meta });
				return ["envelope-1"];
			},
		},
		log: (_level, messageText, meta) => logs.push({ message: messageText, meta: meta as Record<string, unknown> }),
	});

	await manager.route(message("m-durable"));
	await waitUntil(() => durable.length === 1);

	assert.deepEqual(volatile.map((item) => item.text), ["🤖 正在处理…"]);
	assert.deepEqual(durable, [{
		chatId: "oc_real_chat",
		text: "durable-final",
		meta: { dedupeKey: "m-durable:final", laneKey: "oc_real_chat", kind: "final" },
	}]);
	const delivered = logs.find((entry) => entry.message === "feishu.conv.reply_sent")?.meta;
	assert.equal(delivered?.messageId, "m-durable");
	assert.equal(delivered?.conversationKey, "oc_real_chat");
	assert.equal(typeof delivered?.runId, "string");
	assert.equal(delivered?.envelopeId, "envelope-1");
});

test("流式 delta 编辑进度消息，durable final 接管同一消息并最终确认送达", async () => {
	let listener: (event: unknown) => void = () => {};
	const edits: Array<{ messageId: string; text: string }> = [];
	const recalls: string[] = [];
	const durable: Array<{ text: string; opts: { editMessageId?: string } }> = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-stream",
				async prompt() {
					listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "流式" } });
					await new Promise((resolve) => setTimeout(resolve, 10));
					listener({ type: "message_end", message: { role: "assistant", id: "a1", content: [{ type: "text", text: "最终答案" }] } });
				},
				subscribe(fn) { listener = fn; return () => {}; },
				async abort() {}, async dispose() {}, modelId: "m",
			};
		},
	};
	const sent: Array<{ chatId: string; text: string }> = [];
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-conversation-stream", sessionBackend: backend,
		sender: sender(sent) as never,
		editMessage: async (messageId, text) => { edits.push({ messageId, text }); return true; },
		recallMessage: async (messageId) => { recalls.push(messageId); return true; },
		durableOutbox: {
			enqueue(_chatId, text, opts) { durable.push({ text, opts }); return ["final"]; },
		},
	});
	await manager.route(message("m-stream"));
	await waitUntil(() => durable.length === 1);
	assert.deepEqual(edits, [{ messageId: "om_1", text: "流式" }]);
	assert.deepEqual(durable, [{ text: "最终答案", opts: { replyTo: "m-stream", threadId: undefined, editMessageId: "om_1" } }]);
	assert.deepEqual(recalls, []);
});

test("会话控制：model/compact 直接调用公开 API，/new 使用新 session 文件", async () => {
	const files: string[] = [];
	let model = "old";
	const backend: SessionBackend = {
		async createSession(opts) {
			files.push(opts.sessionFile ?? "");
			return {
				sessionId: `sid-${files.length}`, async prompt() { return "ok"; }, subscribe() { return () => {}; },
				async abort() {}, async dispose() {}, get modelId() { return model; },
				async compact(instructions) { return `compact:${instructions ?? ""}`; },
				async setModel(value) { model = value; return true; },
			};
		},
	};
	const sent: Array<{ chatId: string; text: string }> = [];
	const manager = new ConversationManager({ config: config(), sessionDir: "/tmp/feishu-control", sessionBackend: backend, sender: sender(sent) as never });
	const msg = message("control-1");
	await manager.route(msg);
	await waitUntil(() => sent.some((entry) => entry.text === "ok"));
	assert.match(await manager.commands.modelConversation(msg), /^当前模型：old/);
	assert.equal(await manager.commands.modelConversation(msg, "new"), "已切换模型：new");
	assert.equal(await manager.compactConversation(msg, "keep facts"), "compact:keep facts");
	await manager.resetConversation(msg);
	await manager.route({ ...msg, messageId: "control-2" });
	await waitUntil(() => files.length === 2);
	assert.notEqual(files[0], files[1]);
});

test("首次使用 /model 会初始化会话并返回实际默认模型", async () => {
	let created = 0;
	const backend: SessionBackend = {
		async createSession() {
			created += 1;
			return {
				sessionId: "sid-model-lazy", async prompt() { return "ok"; }, subscribe() { return () => {}; },
				async abort() {}, async dispose() {}, modelId: "deepseek-v4-flash",
				async setModel() { return true; },
			};
		},
	};
	const sent: Array<{ chatId: string; text: string }> = [];
	const manager = new ConversationManager({ config: config(), sessionDir: "/tmp/feishu-model-lazy", sessionBackend: backend, sender: sender(sent) as never });
	const msg = message("model-lazy");

	assert.match(await manager.commands.modelConversation(msg), /^当前模型：deepseek-v4-flash/);
	assert.equal(created, 1);
	await manager.route({ ...msg, messageId: "model-lazy-prompt" });
	await waitUntil(() => sent.some((entry) => entry.text === "ok"));
	assert.equal(created, 1);
});

test("首次使用 /model <模型> 会初始化、校验并供后续消息复用", async () => {
	let created = 0;
	let model = "old";
	const backend: SessionBackend = {
		async createSession() {
			created += 1;
			return {
				sessionId: "sid-model-switch", async prompt() { return `using:${model}`; }, subscribe() { return () => {}; },
				async abort() {}, async dispose() {}, get modelId() { return model; },
				async setModel(value) {
					if (value === "missing") return false;
					model = value;
					return true;
				},
			};
		},
	};
	const sent: Array<{ chatId: string; text: string }> = [];
	const manager = new ConversationManager({ config: config(), sessionDir: "/tmp/feishu-model-switch", sessionBackend: backend, sender: sender(sent) as never });
	const msg = message("model-switch");

	assert.equal(await manager.commands.modelConversation(msg, "missing"), "找不到已认证模型：missing（/models 查看全部）");
	assert.equal(await manager.commands.modelConversation(msg, "new"), "已切换模型：new");
	await manager.route({ ...msg, messageId: "model-switch-prompt" });
	await waitUntil(() => sent.some((entry) => entry.text === "using:new"));
	assert.equal(created, 1);
});

test("shutdown：清空 waiting pumps，活动任务结束后不再启动排队会话", async () => {
	let rejectPrompt: (error: Error) => void = () => {};
	let created = 0;
	const backend: SessionBackend = {
		async createSession() {
			created += 1;
			return {
				sessionId: `sid-${created}`,
				prompt: async () => new Promise((_resolve, reject) => { rejectPrompt = reject; }),
				subscribe: () => () => {},
				async abort() { rejectPrompt(new Error("aborted")); }, async dispose() {}, modelId: "m",
			};
		},
	};
	const sent: Array<{ chatId: string; text: string }> = [];
	const manager = new ConversationManager({ config: config({ maxActiveSessions: 1 }), sessionDir: "/tmp/feishu-shutdown-waiting", sessionBackend: backend, sender: sender(sent) as never });
	await manager.route(message("shutdown-active"));
	await waitUntil(() => created === 1);
	await manager.route({ ...message("shutdown-waiting"), chatId: "other-chat" });
	await manager.shutdown();
	assert.equal(created, 1);
	await assert.rejects(() => manager.route(message("after-shutdown")), /shutting down/);
});

test("连续 100 轮订阅数量稳定", async () => {
	let subscribed = 0;
	let unsubscribed = 0;
	const sent: Array<{ chatId: string; text: string }> = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-100",
				async prompt() { return "ok"; },
				subscribe() { subscribed += 1; return () => { unsubscribed += 1; }; },
				async abort() {},
				async dispose() {},
				modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config(),
		sessionDir: "/tmp/feishu-conversation-100",
		sessionBackend: backend,
		sender: sender(sent) as never,
	});
	for (let index = 0; index < 100; index += 1) {
		await manager.route(message(`m-${index}`));
		await waitUntil(() => unsubscribed === index + 1);
	}
	assert.equal(subscribed, 100);
	assert.equal(unsubscribed, 100);
});

test("全局 active session 上限不阻塞不同 conversation 的后续调度", async () => {
	const started: string[] = [];
	const finish = new Map<string, () => void>();
	const backend: SessionBackend = {
		async createSession(opts) {
			return {
				sessionId: opts.conversationKey,
				async prompt() {
					started.push(opts.conversationKey);
					return new Promise<string>((resolve) => finish.set(opts.conversationKey, () => resolve("ok")));
				},
				subscribe() { return () => {}; },
				async abort() {},
				async dispose() {},
				modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config({ maxActiveSessions: 2 }),
		sessionDir: "/tmp/feishu-conversation-cap",
		sessionBackend: backend,
		sender: sender([]) as never,
	});
	const forChat = (id: string): FeishuInboundMessage => ({ ...message(`m-${id}`), chatId: `oc_${id}` });
	await manager.route(forChat("a"));
	await manager.route(forChat("b"));
	await manager.route(forChat("c"));
	await waitUntil(() => started.length === 2);
	assert.deepEqual(new Set(started), new Set(["oc_a", "oc_b"]));
	finish.get("oc_a")?.();
	await waitUntil(() => started.length === 3);
	assert.equal(started[2], "oc_c");
	finish.get("oc_b")?.();
	finish.get("oc_c")?.();
});

test("shutdown 中止活动 turn 并清理 reaction/progress", async () => {
	let rejectPrompt: ((error: Error) => void) | undefined;
	let promptStarted = false;
	let aborted = 0;
	let disposed = 0;
	const removed: string[] = [];
	const recalled: string[] = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-shutdown",
				async prompt() {
					promptStarted = true;
					return new Promise<never>((_, reject) => { rejectPrompt = reject; });
				},
				subscribe() { return () => {}; },
				async abort() { aborted += 1; rejectPrompt?.(new Error("aborted")); },
				async dispose() { disposed += 1; },
				modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config({ reaction: { enabled: true, processingEmoji: "Typing" } }),
		sessionDir: "/tmp/feishu-conversation-shutdown",
		sessionBackend: backend,
		sender: sender([]) as never,
		reactions: {
			async add() { return "reaction-shutdown"; },
			async remove(messageId) { removed.push(messageId); return true; },
		},
		recallMessage: async (messageId) => { recalled.push(messageId); return true; },
	});
	await manager.route(message("m-shutdown"));
	await waitUntil(() => promptStarted);
	await manager.shutdown();
	assert.equal(aborted, 1);
	assert.equal(disposed, 1);
	assert.deepEqual(removed, ["m-shutdown"]);
	assert.ok(recalled.length >= 1);
});

test("shutdown 不再启动同会话排队消息，也不把主动中止发送成用户错误", async () => {
	let rejectActive: ((error: Error) => void) | undefined;
	const prompts: string[] = [];
	const sent: Array<{ chatId: string; text: string }> = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-queued-shutdown",
				async prompt(text) {
					prompts.push(text);
					return new Promise<never>((_, reject) => { rejectActive = reject; });
				},
				subscribe() { return () => {}; },
				async abort() { rejectActive?.(new Error("aborted")); },
				async dispose() {}, modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-queued-shutdown", sessionBackend: backend,
		sender: sender(sent) as never,
	});
	await manager.route(message("queued-one"));
	await waitUntil(() => prompts.length === 1);
	await manager.route(message("queued-two"));
	await manager.shutdown();
	assert.deepEqual(prompts, ["prompt-queued-one"]);
	assert.equal(sent.some((entry) => entry.text.includes("处理出错")), false);
});

test("turn_end 文本作为权威 final 进入 durable outbox", async () => {
	let listener: (event: unknown) => void = () => {};
	const durable: string[] = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-turn-end",
				async prompt() {
					listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "工具前文本" }] } });
					listener({ type: "turn_end", message: { id: "turn-final", content: [{ type: "text", text: "权威最终文本" }] } });
				},
				subscribe(fn) { listener = fn; return () => {}; },
				async abort() {}, async dispose() {}, modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-turn-end", sessionBackend: backend, sender: sender([]) as never,
		durableOutbox: { enqueue(_chatId, text) { durable.push(text); return ["final"]; } },
	});
	await manager.route(message("turn-end"));
	await waitUntil(() => durable.length === 1);
	assert.deepEqual(durable, ["权威最终文本"]);
});

test("assistant message_end error 即使 prompt 正常 resolve 也进入 durable error 通知", async () => {
	let listener: (event: unknown) => void = () => {};
	const durable: Array<{ text: string; kind?: string; meta?: unknown }> = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-event-error",
				async prompt() {
					listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "部分文本" } });
					listener({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Failed to extract accountId from token" } });
					return "";
				},
				subscribe(fn) { listener = fn; return () => {}; },
				async abort() {}, async dispose() {}, modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-event-error", sessionBackend: backend, sender: sender([]) as never,
		durableOutbox: { enqueue(_chatId, text, _opts, meta) { durable.push({ text, kind: meta?.kind, meta }); return ["error"]; } },
	});
	await manager.route(message("m-event-error"));
	await waitUntil(() => durable.length === 1);
	// 原始错误只进日志，群里是类别文案 + 错误编号
	assert.match(durable[0]?.text ?? "", /^处理出错：任务执行失败.*错误编号 E[0-9A-Z]+/);
	assert.equal(durable[0]?.text.includes("accountId"), false);
	assert.equal(durable[0]?.kind, "error");
});

test("assistant 成功轮覆盖此前的错误轮", async () => {
	let listener: (event: unknown) => void = () => {};
	const durable: Array<{ text: string; kind?: string }> = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-event-retry",
				async prompt() {
					listener({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "temporary failure" } });
					listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "重试成功" }], stopReason: "stop" } });
					return "";
				},
				subscribe(fn) { listener = fn; return () => {}; },
				async abort() {}, async dispose() {}, modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-event-retry", sessionBackend: backend, sender: sender([]) as never,
		durableOutbox: { enqueue(_chatId, text, _opts, meta) { durable.push({ text, kind: meta?.kind }); return ["final"]; } },
	});
	await manager.route(message("m-event-retry"));
	await waitUntil(() => durable.length === 1);
	assert.deepEqual(durable, [{ text: "重试成功", kind: "final" }]);
});

test("shutdown 对挂起的外部进度发送有界返回", async () => {
	let backendCreated = 0;
	let releaseSend!: () => void;
	const backend: SessionBackend = {
		async createSession() { backendCreated += 1; throw new Error("must not create after shutdown"); },
	};
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-shutdown-bounded", sessionBackend: backend,
		sender: { async send() {
			return new Promise((resolve) => { releaseSend = () => resolve({ success: false }); });
		} } as never,
		shutdownTimeoutMs: 10,
	});
	await manager.route(message("hung-progress"));
	await new Promise((resolve) => setImmediate(resolve));
	const startedAt = Date.now();
	await holdEventLoop(() => manager.shutdown());
	assert.ok(Date.now() - startedAt < 100);
	assert.equal(backendCreated, 0);
	releaseSend();
	await waitUntil(() => manager.queueStats().active === 0);
});

test("媒体资源解析后以 Pi ImageContent 传入 prompt，并在 turn 后清理", async () => {
	let capturedText = "";
	let capturedImages: unknown[] | undefined;
	let cleaned = 0;
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-image",
				async prompt(text, images) { capturedText = text; capturedImages = images; return "看到了"; },
				subscribe() { return () => {}; },
				async abort() {},
				async dispose() {},
				modelId: "vision",
			};
		},
	};
	const sent: Array<{ chatId: string; text: string }> = [];
	const manager = new ConversationManager({
		config: config(),
		sessionDir: "/tmp/feishu-conversation-image",
		sessionBackend: backend,
		sender: sender(sent) as never,
		resourceResolver: {
			async resolve() {
				return {
					promptSuffix: "\n\n[附件 note.txt 内容]\nhello",
					images: [{ type: "image", data: "iVBORw==", mimeType: "image/png" }],
					cleanup() { cleaned += 1; },
				};
			},
		},
	});
	await manager.route({
		...message("m-image"),
		msgType: "image",
		text: "[图片附件]",
		resources: [{ kind: "image", key: "img", messageId: "m-image" }],
	});
	await waitUntil(() => sent.some((item) => item.text === "看到了"));
	await waitUntil(() => cleaned === 1);
	assert.match(capturedText, /note\.txt/);
	assert.deepEqual(capturedImages, [{ type: "image", data: "iVBORw==", mimeType: "image/png" }]);
	assert.equal(cleaned, 1);
});

test("忙碌时普通消息通过 Pi steer 注入当前 run，不创建第二个完整 turn", async () => {
	let resolvePrompt!: (value: string) => void;
	let promptCount = 0;
	const steered: string[] = [];
	const sent: Array<{ chatId: string; text: string }> = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-steer",
				async prompt() {
					promptCount += 1;
					return new Promise<string>((resolve) => { resolvePrompt = resolve; });
				},
				async steer(text) { steered.push(text); },
				// pi 侧队列为空 = 注入的 steer 已被当前 run 消费
				clearQueue: () => ({ steering: [], followUp: [] }),
				subscribe: () => () => {}, async abort() {}, async dispose() {}, modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({ config: config(), sessionDir: "/tmp/feishu-steer-default", sessionBackend: backend, sender: sender(sent) as never });
	await manager.route(message("steer-active"));
	await waitUntil(() => promptCount === 1);
	assert.equal(await manager.route(message("steer-next")), "steered");
	assert.deepEqual(steered, ["prompt-steer-next"]);
	assert.equal(promptCount, 1);
	resolvePrompt("steered-final");
	await waitUntil(() => sent.some((entry) => entry.text === "steered-final"));
	assert.equal(promptCount, 1);
});

test("steer 与当前消息共同进入 pending 工具边界，成功 final 后一起确认", async () => {
	const dir = mkdtempSync(join(tmpdir(), "feishu-steer-pending-"));
	const pendingFile = join(dir, "pending.jsonl");
	let resolvePrompt!: (value: string) => void;
	try {
		const backend: SessionBackend = {
			async createSession() {
				return {
					sessionId: "sid-steer-pending",
					async prompt() { return new Promise<string>((resolve) => { resolvePrompt = resolve; }); },
					async steer() {},
					clearQueue: () => ({ steering: [], followUp: [] }),
					subscribe: () => () => {}, async abort() {}, async dispose() {}, modelId: "m",
				};
			},
		};
		const manager = new ConversationManager({ config: config(), sessionDir: join(dir, "sessions"), pendingFile, sessionBackend: backend, sender: sender([]) as never });
		await manager.route(message("pending-active"));
		await waitUntil(() => typeof resolvePrompt === "function");
		assert.equal(await manager.route(message("pending-steer")), "steered");
		manager.markPendingToolBoundary("sid-steer-pending");
		// 追加式日志：同一条记录可能有多份快照，取每个 id 的最后一份（后写覆盖先写）
		const latest = new Map<string, string>();
		for (const line of readFileSync(pendingFile, "utf8").split("\n").filter(Boolean)) {
			const row = JSON.parse(line) as { id: string; replayPolicy?: string; removed?: boolean };
			if (row.removed) latest.delete(row.id);
			else latest.set(row.id, row.replayPolicy ?? "auto");
		}
		assert.deepEqual([...latest.values()], ["manual", "manual"]);
		resolvePrompt("done");
		await waitUntil(() => new PendingStore(pendingFile).depth() === 0);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("steer 没被 pi 消费时退回桥队列重跑，不会被当成已并入确认掉", async () => {
	const dir = mkdtempSync(join(tmpdir(), "feishu-steer-lost-"));
	const pendingFile = join(dir, "pending.jsonl");
	const prompts: string[] = [];
	const resolvers: Array<(value: string) => void> = [];
	let steeredText = "";
	try {
		const backend: SessionBackend = {
			async createSession() {
				return {
					sessionId: "sid-steer-lost",
					async prompt(text: string) {
						prompts.push(text);
						return new Promise<string>((resolve) => { resolvers.push(resolve); });
					},
					// pi「接受」了 steer，但这轮在消费它之前就收尾了 —— 文本还留在 pi 队列里
					async steer(text: string) { steeredText = text; },
					clearQueue: () => {
						const steering = steeredText ? [steeredText] : [];
						steeredText = "";
						return { steering, followUp: [] as string[] };
					},
					subscribe: () => () => {}, async abort() {}, async dispose() {}, modelId: "m",
				};
			},
		};
		const manager = new ConversationManager({ config: config(), sessionDir: join(dir, "sessions"), pendingFile, sessionBackend: backend, sender: sender([]) as never });
		await manager.route(message("lost-active"));
		await waitUntil(() => resolvers.length === 1);
		assert.equal(await manager.route(message("lost-steer")), "steered");
		assert.equal(prompts.length, 1);
		resolvers[0]!("first-done");
		// 没被消费 → 必须作为独立一轮重新跑，而不是直接确认（确认就等于消息丢了）
		await waitUntil(() => prompts.length === 2);
		assert.equal(prompts[1], "prompt-lost-steer", "退回的那一轮要带着原消息文本");
		resolvers[1]!("second-done");
		await waitUntil(() => new PendingStore(pendingFile).depth() === 0);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("两条文本相同的 steer 只执行了一条：只退回一条；别的扩展排的 followUp 被清掉时记 warn", async () => {
	const prompts: string[] = [];
	const resolvers: Array<(value: string) => void> = [];
	const steeredTexts: string[] = [];
	const logs: Array<{ event: string; meta: unknown }> = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-steer-dup",
				async prompt(text: string) {
					prompts.push(text);
					return new Promise<string>((resolve) => { resolvers.push(resolve); });
				},
				async steer(text: string) { steeredTexts.push(text); },
				// 两条相同的 steer 执行了一条，队列里只剩一份；另有别的扩展排的 followUp
				clearQueue: () => {
					const steering = steeredTexts.length ? [steeredTexts[0]!] : [];
					const followUp = steeredTexts.length ? ["来自别的扩展的 followUp"] : [];
					steeredTexts.length = 0;
					return { steering, followUp };
				},
				subscribe: () => () => {}, async abort() {}, async dispose() {}, modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-steer-dup", sessionBackend: backend, sender: sender([]) as never,
		log: (level, event, meta) => { logs.push({ event: `${level}:${event}`, meta }); },
	});
	await manager.route(message("dup-active"));
	await waitUntil(() => resolvers.length === 1);
	assert.equal(await manager.route({ ...message("dup-1"), text: "同一句话" }), "steered");
	assert.equal(await manager.route({ ...message("dup-2"), text: "同一句话" }), "steered");
	resolvers[0]!("first-done");
	await waitUntil(() => prompts.length === 2);
	resolvers[1]!("second-done");
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(prompts.length, 2, "只能退回一条，另一条已经执行过了");
	assert.ok(logs.some((entry) => entry.event === "warn:feishu.conv.followup_dropped"), "丢掉别人的 followUp 要留痕");
});

test("Pi 拒绝 steer 时消息降级为独立 FIFO turn", async () => {
	let releaseFirst!: () => void;
	const prompts: string[] = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-steer-fallback",
				async prompt(text) {
					prompts.push(text);
					if (prompts.length === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
					return "done";
				},
				async steer() { throw new Error("no longer streaming"); },
				subscribe: () => () => {}, async abort() {}, async dispose() {}, modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({ config: config(), sessionDir: "/tmp/feishu-steer-fallback", sessionBackend: backend, sender: sender([]) as never });
	await manager.route(message("fallback-active"));
	await waitUntil(() => prompts.length === 1);
	assert.equal(await manager.route({ ...message("fallback-next"), text: "fallback work" }), "queued");
	releaseFirst();
	await waitUntil(() => prompts.length === 2);
	assert.deepEqual(prompts, ["prompt-fallback-active", "fallback work"]);
});

test("/queue 语义始终创建独立 FIFO turn，不调用 steer", async () => {
	let releaseFirst!: () => void;
	const prompts: string[] = [];
	let steerCount = 0;
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-explicit-queue",
				async prompt(text) {
					prompts.push(text);
					if (prompts.length === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
					return `done-${prompts.length}`;
				},
				async steer() { steerCount += 1; },
				subscribe: () => () => {}, async abort() {}, async dispose() {}, modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({ config: config(), sessionDir: "/tmp/feishu-explicit-queue", sessionBackend: backend, sender: sender([]) as never });
	await manager.route(message("queue-active"));
	await waitUntil(() => prompts.length === 1);
	assert.equal(await manager.queueConversation({ ...message("queue-next"), text: "queued work" }), "queued");
	assert.equal(steerCount, 0);
	releaseFirst();
	await waitUntil(() => prompts.length === 2);
	assert.deepEqual(prompts, ["prompt-queue-active", "queued work"]);
});

test("/stop 抑制 aborted 错误且保留显式 /queue 后续任务", async () => {
	let rejectFirst!: (error: Error) => void;
	const prompts: string[] = [];
	const sent: Array<{ chatId: string; text: string }> = [];
	let created = 0;
	const backend: SessionBackend = {
		async createSession() {
			created += 1;
			return {
				sessionId: `sid-stop-${created}`,
				async prompt(text) {
					prompts.push(text);
					if (prompts.length === 1) return new Promise<string>((_resolve, reject) => { rejectFirst = reject; });
					return "queued-after-stop";
				},
				subscribe: () => () => {},
				async abort() { rejectFirst(new Error("aborted")); },
				async dispose() {}, modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({ config: config(), sessionDir: "/tmp/feishu-stop-queue", sessionBackend: backend, sender: sender(sent) as never });
	const active = message("stop-active");
	await manager.route(active);
	await waitUntil(() => prompts.length === 1);
	await manager.queueConversation({ ...message("stop-queued"), text: "queued task" });
	assert.equal(await manager.stopConversation(active), true);
	await waitUntil(() => prompts.length === 2);
	await waitUntil(() => sent.some((entry) => entry.text === "queued-after-stop"));
	assert.equal(sent.some((entry) => entry.text.includes("处理出错：aborted")), false);
	assert.deepEqual(prompts, ["prompt-stop-active", "queued task"]);
});

test("恢复：越过工具边界的 pending 不重跑 Agent，durable 通知后确认", async () => {
	const dir = mkdtempSync(join(tmpdir(), "feishu-recover-manual-"));
	const pendingFile = join(dir, "pending.jsonl");
	try {
		const original = new PendingStore(pendingFile);
		original.claim(message("manual-recover"), "oc_real_chat");
		original.markManual("manual-recover");
		let created = 0;
		const durable: Array<{ text: string; kind: string }> = [];
		const backend: SessionBackend = {
			async createSession() { created += 1; throw new Error("manual pending must not rerun"); },
		};
		const manager = new ConversationManager({
			config: config(), sessionDir: join(dir, "sessions"), pendingFile, sessionBackend: backend,
			sender: sender([]) as never,
			durableOutbox: {
				enqueue(_chatId, text, _opts, meta) { durable.push({ text, kind: meta.kind }); return ["recovery-notice"]; },
			},
		});
		assert.equal(await manager.recoverPending(), 1);
		assert.equal(created, 0);
		assert.equal(durable.length, 1);
		assert.match(durable[0].text, /避免重复副作用/);
		assert.equal(durable[0].kind, "error");
		assert.equal(new PendingStore(pendingFile).depth(), 0);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("/model 不带参数：展示当前模型 + 可用候选 + 切换语法（对齐 hermes）", async () => {
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-model-list", async prompt() { return "ok"; }, subscribe() { return () => {}; },
				async abort() {}, async dispose() {}, modelId: "deepseek-flash",
				async setModel() { return true; },
				async listModels() {
					return [
						{ id: "deepseek-flash", provider: "deepseek" },
						{ id: "deepseek-v4-pro", provider: "deepseek" },
						{ id: "gpt-5.6-luna", provider: "openai" },
					];
				},
				thinkingLevel() { return "high"; },
			};
		},
	};
	const sent: Array<{ chatId: string; text: string }> = [];
	const manager = new ConversationManager({ config: config(), sessionDir: "/tmp/feishu-model-list", sessionBackend: backend, sender: sender(sent) as never });
	const out = await manager.commands.modelConversation(message("model-list"));

	// 当前模型 + 思考等级
	assert.match(out, /^当前模型：deepseek-flash/);
	assert.match(out, /思考等级：high/);
	// 候选带 provider 前缀，且不重复当前模型
	assert.match(out, /deepseek\/deepseek-v4-pro/);
	assert.match(out, /openai\/gpt-5\.6-luna/);
	assert.ok(!out.includes("· deepseek/deepseek-flash"), "当前模型不应出现在可切换列表里");
	// 明确给出切换语法与相关命令
	assert.match(out, /切换：\/model <模型>/);
	assert.match(out, /\/models/);
	assert.match(out, /\/thinking/);
});

test("/model 无 listModels 能力（老 pi）时仍返回当前模型，不报错", async () => {
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-no-list", async prompt() { return "ok"; }, subscribe() { return () => {}; },
				async abort() {}, async dispose() {}, modelId: "legacy-model",
				async setModel() { return true; },
			};
		},
	};
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-model-nolist",
		sessionBackend: backend, sender: sender([]) as never,
	});
	const out = await manager.commands.modelConversation(message("model-nolist"));
	assert.match(out, /^当前模型：legacy-model/);
	assert.match(out, /切换：\/model <模型>/);
});

test("/model 候选超过上限时截断并提示其余数量", async () => {
	const many = Array.from({ length: 15 }, (_, i) => ({ id: `m${i}`, provider: "p" }));
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-many", async prompt() { return "ok"; }, subscribe() { return () => {}; },
				async abort() {}, async dispose() {}, modelId: "m0",
				async setModel() { return true; },
				async listModels() { return many; },
			};
		},
	};
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-model-many",
		sessionBackend: backend, sender: sender([]) as never,
	});
	const out = await manager.commands.modelConversation(message("model-many"));
	assert.match(out, /可切换（14）/);
	assert.match(out, /其余 4 个/);
});

test("引用带页脚的消息：注入提示词里的页脚被剥干净（两种形态都覆盖）", async () => {
	const prompts: string[] = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-quote-footer",
				async prompt(text) { prompts.push(text); return "done"; },
				subscribe: () => () => {}, async abort() {}, async dispose() {}, modelId: "m",
			};
		},
	};
	const dir = mkdtempSync(join(tmpdir(), "feishu-quote-footer-"));
	try {
		const manager = new ConversationManager({
			config: config(), sessionDir: dir, sessionBackend: backend, sender: sender([]) as never,
		});
		const plainFooter = [
			"⚡ deepseek-flash · **1.5s** · 上下文 **2.1%（20.8k / 1.0M）**",
			"📊 本会话 输入 **62.3k** = 未命中 **613** + 缓存命中 **61.7k**（**99.0%**） | 输出 **57**",
			"💰 本会话 **<$0.01 / <¥0.01（估算）**",
		].join("\n");
		// 形态一：文本通道（无分割线）
		await manager.route({ ...message("q1"), replyToMessageId: "om_parent", replyToText: `答案是 42。\n\n${plainFooter}` });
		await waitUntil(() => prompts.length === 1);
		assert.ok(prompts[0]!.includes("答案是 42。"), prompts[0]);
		assert.ok(!prompts[0]!.includes("📊"), `页脚行不得进提示词：${prompts[0]}`);
		assert.ok(!prompts[0]!.includes("本会话"), `页脚行不得进提示词：${prompts[0]}`);
		assert.ok(!prompts[0]!.includes("deepseek-flash"), `页脚行不得进提示词：${prompts[0]}`);

		// 形态二：旧版带分割线
		await manager.route({ ...message("q2"), replyToMessageId: "om_parent2", replyToText: `答案是 42。\n\n———\n本轮 m · 1.0s · in 1 / out 1\n会话 in 2 / out 2` });
		await waitUntil(() => prompts.length === 2);
		assert.ok(!prompts[1]!.includes("———"), prompts[1]);
		assert.ok(!prompts[1]!.includes("本轮"), `旧版页脚也不得进提示词：${prompts[1]}`);

		// 形态三：整条都是页脚 → 注入占位提示，不塞空引用
		await manager.route({ ...message("q3"), replyToMessageId: "om_parent3", replyToText: "📊 本会话 输入 1.0k | 输出 10" });
		await waitUntil(() => prompts.length === 3);
		assert.ok(prompts[2]!.includes("[无法获取被回复消息原文]"), prompts[2]);
		assert.ok(!prompts[2]!.includes("本会话"), prompts[2]);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("文本回答遵守全局页脚开关", async () => {
	const backend = (): SessionBackend => ({
		async createSession() {
			return {
				sessionId: "sid-footer-chat",
				async prompt() { return "答案正文。"; },
				subscribe: () => () => {}, async abort() {}, async dispose() {}, modelId: "deepseek-flash",
			};
		},
	});
	const footerCfg = { enabled: true, showCost: true, showCny: false, showContext: false, showSession: true };

	// ① 全局关闭 → 只有正文（进度消息不算）
	const sentOff: Array<{ chatId: string; text: string }> = [];
	const dirOff = mkdtempSync(join(tmpdir(), "feishu-footer-off-"));
	try {
		const manager = new ConversationManager({
			config: config({ footer: { ...footerCfg, enabled: false } }),
			sessionDir: dirOff, sessionBackend: backend(), sender: sender(sentOff) as never,
		});
		await manager.route(message("footer-off"));
		await waitUntil(() => sentOff.some((m) => m.text.includes("答案正文。")));
		// 文本通道不带分割线（那是卡片里的 hr），所以按页脚行特征判断
		assert.ok(sentOff.every((m) => !m.text.includes("⚡") && !m.text.includes("本会话")), `全局关闭后任何消息都不得带页脚：${JSON.stringify(sentOff)}`);
	} finally { rmSync(dirOff, { recursive: true, force: true }); }

	// ② 全局开启
	const sentOn: Array<{ chatId: string; text: string }> = [];
	const dirOther = mkdtempSync(join(tmpdir(), "feishu-footer-other-"));
	try {
		const manager = new ConversationManager({
			config: config({ footer: footerCfg }),
			sessionDir: dirOther, sessionBackend: backend(), sender: sender(sentOn) as never,
		});
		await manager.route(message("footer-on"));
		await waitUntil(() => sentOn.some((m) => m.text.includes("答案正文。")));
		const body = sentOn.find((m) => m.text.includes("答案正文。"))!.text;
		assert.ok(body.includes("⚡ deepseek-flash"), `开启后应显示页脚：${body}`);
	} finally { rmSync(dirOther, { recursive: true, force: true }); }
});

test("会话复用：模型侧错误不销毁会话（下一条消息复用同一会话，不重新发现扩展）", async () => {
	let listener: (event: unknown) => void = () => {};
	let created = 0;
	let disposed = 0;
	let calls = 0;
	const durable: string[] = [];
	const backend: SessionBackend = {
		async createSession() {
			created += 1;
			return {
				sessionId: `sid-keep-${created}`,
				async prompt() {
					calls += 1;
					if (calls === 1) listener({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 rate limited" } });
					else listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "好了" }], stopReason: "stop" } });
					return "";
				},
				subscribe(fn) { listener = fn; return () => {}; },
				async abort() {}, async dispose() { disposed += 1; }, modelId: "m",
			};
		},
	};
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-keep-session", sessionBackend: backend, sender: sender([]) as never,
		durableOutbox: { enqueue(_chatId, text) { durable.push(text); return [String(durable.length)]; } },
	});
	await manager.route(message("keep-1"));
	await waitUntil(() => durable.length === 1);
	await manager.route(message("keep-2"));
	await waitUntil(() => durable.length === 2);
	assert.equal(created, 1, "同一会话被复用");
	assert.equal(disposed, 0);
});

test("上下文注入：话题里注入发言人与提及对象；群设定只在会话首轮注入一次", async () => {
	const prompts: string[] = [];
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-ctx",
				async prompt(text: string) { prompts.push(text); return "ok"; },
				subscribe() { return () => {}; },
				async abort() {}, async dispose() {}, modelId: "m",
			};
		},
	};
	const durable: string[] = [];
	const manager = new ConversationManager({
		config: config({ groupRules: { oc_real_chat: { prompt: "你是运维值班助手" } } }),
		sessionDir: "/tmp/feishu-ctx", sessionBackend: backend, sender: sender([]) as never,
		durableOutbox: { enqueue(_c, text) { durable.push(text); return [String(durable.length)]; } },
		resolveUserName: async (id) => id === "ou_zhang" ? "张三" : undefined,
	});
	const topicMsg = (id: string) => ({
		...message(id), chatType: "topic" as const, threadId: "th_1", senderId: "ou_zhang",
		mentions: [{ isSelf: true, name: "bot" }, { isSelf: false, name: "李四", id: { open_id: "ou_li" } }],
	});
	await manager.route(topicMsg("ctx-1"));
	await waitUntil(() => prompts.length === 1);
	await manager.route(topicMsg("ctx-2"));
	await waitUntil(() => prompts.length === 2);
	assert.match(prompts[0], /\[本群设定（管理员配置，优先遵守）：你是运维值班助手\]/);
	assert.match(prompts[0], /\[发言人：张三（open_id=ou_zhang）\]/);
	assert.match(prompts[0], /\[提及：李四\(open_id=ou_li\)\]/);
	assert.doesNotMatch(prompts[1], /本群设定/, "群设定只注入一次");
	assert.match(prompts[1], /发言人：张三/);
});

test("上下文注入：按人隔离的群会话与私聊不加发言人（永远是同一个人）", async () => {
	const prompts: string[] = [];
	const backend: SessionBackend = {
		async createSession() {
			return { sessionId: "sid-ctx2", async prompt(text: string) { prompts.push(text); return "ok"; }, subscribe() { return () => {}; }, async abort() {}, async dispose() {}, modelId: "m" };
		},
	};
	const manager = new ConversationManager({
		config: config(), sessionDir: "/tmp/feishu-ctx2", sessionBackend: backend, sender: sender([]) as never,
		durableOutbox: { enqueue() { return ["1"]; } },
		resolveUserName: async () => "张三",
	});
	await manager.route({ ...message("ctx-p2p") });
	await waitUntil(() => prompts.length === 1);
	assert.doesNotMatch(prompts[0], /发言人/);
});

test("上下文注入：按群设置会话模式时，发言人按这个群的模式决定加不加", async () => {
	const prompts: string[] = [];
	const backend: SessionBackend = {
		async createSession() {
			return { sessionId: `sid-ctx3-${prompts.length}`, async prompt(text: string) { prompts.push(text); return "ok"; }, subscribe() { return () => {}; }, async abort() {}, async dispose() {}, modelId: "m" };
		},
	};
	const manager = new ConversationManager({
		config: config({ groupSessionsPerUser: false, groupRules: { oc_a: { sessionsPerUser: true } }, batch: { ...DEFAULT_CONFIG.batch, enabled: false } }),
		sessionDir: "/tmp/feishu-ctx3", sessionBackend: backend, sender: sender([]) as never,
		durableOutbox: { enqueue() { return ["1"]; } },
		resolveUserName: async () => "张三",
	});
	await manager.route({ ...message("ctx-solo"), chatId: "oc_a", chatType: "group" });
	await waitUntil(() => prompts.length === 1);
	assert.doesNotMatch(prompts[0], /发言人/, "这个群设成按人隔离，会话里永远是同一个人");
	await manager.route({ ...message("ctx-team"), chatId: "oc_b", chatType: "group" });
	await waitUntil(() => prompts.length === 2);
	assert.match(prompts[1], /发言人：张三/, "没设的群跟随全局（共用），要加发言人");
});

test("工具档位：工具档位解析（只取实际注册工具的交集）", async () => {
	const { resolveToolPolicy } = await import("../src/session/conversation-manager.js");
	const all = ["read", "bash", "edit", "write", "grep", "feishu_notify"];
	assert.deepEqual(resolveToolPolicy("readonly", all), ["read", "grep", "feishu_notify"]);
	assert.deepEqual(resolveToolPolicy("standard", all), ["read", "edit", "write", "grep", "feishu_notify"]);
	assert.deepEqual(resolveToolPolicy("full", all), all);
	assert.deepEqual(resolveToolPolicy(["read", "nonexistent"], all), ["read"]);
});

test("工具档位：会话创建时按群档位设置工具", async () => {
	let active: string[] | undefined;
	const backend: SessionBackend = {
		async createSession() {
			return {
				sessionId: "sid-tools", async prompt() { return "ok"; }, subscribe() { return () => {}; },
				async abort() {}, async dispose() {}, modelId: "m",
				allToolNames: () => ["read", "bash", "edit"],
				setActiveTools: (names: string[]) => { active = names; },
			};
		},
	};
	const manager = new ConversationManager({
		config: config({ groupRules: { oc_real_chat: { tools: "readonly" } } }),
		sessionDir: "/tmp/feishu-tools", sessionBackend: backend, sender: sender([]) as never,
		durableOutbox: { enqueue() { return ["1"]; } },
	});
	await manager.route(message("tools-1"));
	await waitUntil(() => active !== undefined);
	assert.deepEqual(active, ["read"]);
});

test("失败表情：处理失败时在原消息上加失败表情（先撤 Typing）", async () => {
	const ops: string[] = [];
	const backend: SessionBackend = {
		async createSession() {
			return { sessionId: "sid-fail", async prompt() { throw new Error("boom"); }, subscribe() { return () => {}; }, async abort() {}, async dispose() {}, modelId: "m" };
		},
	};
	const manager = new ConversationManager({
		config: config({ reaction: { ...DEFAULT_CONFIG.reaction, enabled: true } }),
		sessionDir: "/tmp/feishu-fail-emoji", sessionBackend: backend, sender: sender([]) as never,
		durableOutbox: { enqueue() { return ["1"]; } },
		reactions: {
			add: async (id, emoji) => { ops.push(`add:${id}:${emoji}`); return `r-${emoji}`; },
			remove: async (id, rid) => { ops.push(`remove:${id}:${rid}`); return true; },
		},
	});
	await manager.route(message("fail-1"));
	await waitUntil(() => ops.some((op) => op.includes("CrossMark")));
	assert.deepEqual(ops, ["add:fail-1:Typing", "remove:fail-1:r-Typing", "add:fail-1:CrossMark"]);
});

test("恢复：同一条消息反复把进程带走时停止自动重放（防重启循环）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "feishu-recover-exhausted-"));
	const pendingFile = join(dir, "pending.jsonl");
	try {
		const original = new PendingStore(pendingFile);
		original.claim(message("poison"), "oc_real_chat");
		// 模拟「每次启动都恢复一次」：recoverable() 每调用一次 attempts 加一
		for (let i = 0; i < 4; i += 1) new PendingStore(pendingFile).recoverable();
		// 追加式日志：取最后一条快照（后写覆盖先写）
		const attempts = JSON.parse(readFileSync(pendingFile, "utf8").split("\n").filter(Boolean).at(-1)!).attempts as number;
		assert.ok(attempts > 3, `前置条件：attempts=${attempts}`);

		let created = 0;
		const durable: Array<{ text: string; kind: string }> = [];
		const manager = new ConversationManager({
			config: config(), sessionDir: join(dir, "sessions"), pendingFile,
			sessionBackend: { async createSession() { created += 1; throw new Error("poison pending must not rerun"); } },
			sender: sender([]) as never,
			durableOutbox: {
				enqueue(_chatId, text, _opts, meta) { durable.push({ text, kind: meta.kind }); return ["recovery-exhausted"]; },
			},
		});
		assert.equal(await manager.recoverPending(), 1);
		assert.equal(created, 0, "不能再重跑");
		assert.equal(durable.length, 1);
		assert.match(durable[0].text, /不再自动重跑/);
		assert.equal(new PendingStore(pendingFile).depth(), 0, "记录要终结，否则下次启动又重来");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("强制重置后旧轮次迟到：不覆盖新一轮输出、进度和审批路由，旁群照常运行", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-owner-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sent: Array<{ chatId: string; text: string }> = [];
	const completions: Array<(value: string) => void> = [];
	const callbacks: Array<(ev: unknown) => void> = [];
	const invalidations: string[] = [];
	const recalled: string[] = [];
	const logs: string[] = [];
	let sid = 0;
	const manager = new ConversationManager({
		config: config(), sessionDir: dir, sender: sender(sent) as never,
		recallMessage: async (id) => { recalled.push(id); return true; },
		onApprovalInvalidate: ({ reason }) => invalidations.push(reason),
		log: (_level, event) => logs.push(event),
		sessionBackend: { async createSession() {
			const index = sid++;
			return {
				sessionId: `sid-${index}`, modelId: "m",
				prompt: async () => new Promise<string>((resolve) => { completions[index] = resolve; }),
				subscribe(fn) { callbacks[index] = fn; return () => {}; },
				async abort() { assert.ok(invalidations.includes("reset")); }, async dispose() {},
			};
		} },
	});
	const first = message("first");
	await manager.route(first);
	await waitUntil(() => Boolean(completions[0]));
	await manager.resetConversation(first, { force: true });
	assert.ok(invalidations.includes("reset"));
	assert.deepEqual(recalled, ["om_1"]);
	await manager.route(message("next"));
	await waitUntil(() => Boolean(completions[1]));
	await manager.route({ ...message("other"), chatId: "oc_other", chatType: "group", threadId: "thread_other" });
	await waitUntil(() => Boolean(completions[2]));
	const current = manager.routeForSessionId("sid-1");
	assert.equal(current?.sourceMessageId, "next");
	callbacks[0]({ type: "tool_execution_start", toolName: "bash", toolCallId: "late" });
	completions[0]("旧轮次回答");
	await waitUntil(() => invalidations.includes("stopped"));
	assert.deepEqual(manager.routeForSessionId("sid-1"), current);
	assert.equal(manager.routeForSessionId("sid-2")?.threadId, "thread_other");
	assert.ok(logs.includes("feishu.conv.stale_output"));
	completions[2]("旁群回答");
	completions[1]("当前回答");
	await waitUntil(() => sent.some((s) => s.text === "当前回答") && sent.some((s) => s.text === "旁群回答"));
	assert.deepEqual(sent.filter((s) => s.text.endsWith("回答")).sort((a, b) => a.chatId.localeCompare(b.chatId)), [
		{ chatId: "oc_other", text: "旁群回答" }, { chatId: first.chatId, text: "当前回答" },
	]);
	await manager.shutdown();
});

test("停止后即使 prompt 正常返回也不投递旧答案，审批在 abort 前失效", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "stop-owner-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sent: Array<{ chatId: string; text: string }> = [];
	const events: string[] = [];
	let release: ((value: string) => void) | undefined;
	const manager = new ConversationManager({
		config: config(), sessionDir: dir, sender: sender(sent) as never,
		onApprovalInvalidate: ({ reason }) => events.push(reason),
		sessionBackend: { async createSession() {
			return {
				sessionId: "stop", modelId: "m", prompt: async () => new Promise<string>((resolve) => { release = resolve; }),
				subscribe: () => () => {}, async abort() { events.push("abort"); }, async dispose() {},
			};
		} },
	});
	const msg = message("stop-owner");
	await manager.route(msg);
	await waitUntil(() => Boolean(release));
	assert.equal(await manager.stopConversation(msg), true);
	assert.equal(manager.routeForSessionId("stop"), undefined);
	assert.deepEqual(events.slice(0, 2), ["stopped", "abort"]);
	release!("已停止的答案");
	await waitUntil(() => manager.queueStats().active === 0);
	assert.ok(!sent.some((s) => s.text.includes("已停止的答案")));
	await manager.shutdown();
});

test("全局工具事件：同一会话跨轮次拒绝过期 runId 和已结束的工具 ID", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-tool-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ends: Array<(text: string) => void> = [];
	const reasons: unknown[] = [];
	const manager = new ConversationManager({
		config: config(), sessionDir: dir, sender: sender([]) as never,
		log: (_level, name, meta) => { if (name === "feishu.conv.stale_output") reasons.push((meta as { reason?: string })?.reason); },
		sessionBackend: { async createSession() {
			return {
				sessionId: "same", modelId: "m", prompt: async () => new Promise<string>((resolve) => ends.push(resolve)),
				subscribe: () => () => {}, async abort() {}, async dispose() {},
			};
		} },
	});
	await manager.route(message("first"));
	await waitUntil(() => ends.length === 1);
	const first = manager.routeForSessionId("same")!;
	manager.onToolEvent("same", "read", "start", {}, "old-call");
	ends[0]("完成");
	await waitUntil(() => manager.queueStats().active === 0);
	await manager.route(message("second"));
	await waitUntil(() => ends.length === 2);
	manager.onToolEvent("same", "read", "start", {}, "old-call");
	manager.onToolEvent("same", "read", "start", {}, "another-call", first.runId);
	manager.onToolEvent("same", "read", "start", {}, "new-call", manager.routeForSessionId("same")?.runId);
	assert.deepEqual(reasons, ["retired_tool", "retired_tool"]);
	ends[1]("完成");
	await manager.shutdown();
});

test("强制重置时首条进度仍在发送，迟到的进度只撤回原消息", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "reset-sending-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const recalled: string[] = [];
	let release: (() => void) | undefined;
	const manager = new ConversationManager({
		config: config(), sessionDir: dir,
		sender: { async send() {
			await new Promise<void>((resolve) => { release = resolve; });
			return { success: true, messageId: "om_late" };
		} } as never,
		recallMessage: async (id) => { recalled.push(id); return true; },
		sessionBackend: { async createSession() { throw new Error("旧轮次不应启动模型"); } },
	});
	const first = message("late-progress");
	await manager.route(first);
	await waitUntil(() => Boolean(release));
	await manager.resetConversation(first, { force: true });
	release!();
	await waitUntil(() => recalled.length > 0);
	assert.deepEqual(recalled, ["om_late"]);
	await manager.shutdown();
});
