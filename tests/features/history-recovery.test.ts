import assert from "node:assert/strict";
import { test } from "node:test";
import { DedupeStore } from "../../src/inbound/dedupe-store.js";
import { LastSentCache } from "../../src/inbound/admit.js";
import { InboundPipeline } from "../../src/inbound/pipeline.js";
import { BridgeRuntime } from "../../src/runtime/bridge-runtime.js";
import { BridgeLifecycle } from "../../src/runtime/lifecycle.js";
import { DEFAULT_CONFIG, type FeishuInboundMessage } from "../../src/types.js";

function sample(id: string, extra: Partial<FeishuInboundMessage> = {}): FeishuInboundMessage {
	return { chatId: "oc_a", chatType: "group", senderId: "ou_a", msgType: "text", isBot: false,
		text: "hello", messageId: id, mentions: [{ id: { open_id: "ou_bot" }, isSelf: true }], ts: Date.now() - 10,
		raw: undefined, resources: [], ...extra };
}

function setup(mode?: "off" | "observe" | "replay", beforeClaim?: (id: string) => void) {
	const rt = new BridgeRuntime();
	const queries: string[] = [];
	const delivered: string[] = [];
	const pending = new Set<string>();
	const logs: Record<string, number>[] = [];
	const pages = [[sample("b"), sample("c")], [sample("a"), sample("b")]];
	rt.config = { ...DEFAULT_CONFIG, allowChats: ["oc_a", "oc_unknown"], batch: { ...DEFAULT_CONFIG.batch, enabled: false },
		historyRecovery: mode && { mode, chatIds: ["oc_a", "oc_unknown", "oc_denied"] } };
	rt.knownChats = { has: (id: string) => id !== "oc_unknown" } as never;
	rt.transport = {
		getBotIdentity: () => ({ openId: "ou_bot" }),
		listChatHistory: async (id: string, _from: number, _to: number, _limit: number, token?: string) => {
			queries.push(id);
			return { messages: pages[token ? 1 : 0], hasMore: !token, pageToken: "page2" };
		},
	} as never;
	rt.pipeline = new InboundPipeline({
		config: rt.config, transport: rt.transport, lastSent: new LastSentCache(1),
		intake: { claim: (msg) => { beforeClaim?.(msg.messageId); pending.add(msg.messageId); }, has: (id) => pending.has(id), merge() {} },
		onDispatch: async (msg) => { delivered.push(msg.messageId); },
	});
	const lifecycle = new BridgeLifecycle({ rt, status: { update() {}, setUi() {} },
		log: { info: (_name: string, meta: Record<string, number>) => logs.push(meta), warn() {} },
		features: { async stop() {} },
	} as never);
	const reconnect = async () => {
		rt.downSince = Date.now() - 10_000;
		lifecycle.onConnState("connected");
		await rt.compensationPromise;
	};
	return { rt, queries, delivered, pages, logs, reconnect, stop: () => lifecycle.dispose() };
}

test("断线补收·默认关：不请求历史", async (t) => {
	const h = setup();
	t.after(h.stop);
	await h.reconnect();
	assert.deepEqual(h.queries, []);
});

test("断线补收·观察：只查询授权已知群，统计缺口但不占用实时消息", async (t) => {
	const h = setup("observe");
	t.after(h.stop);
	await h.reconnect();
	assert.deepEqual(h.queries, ["oc_a", "oc_a"]);
	assert.equal(h.logs[0].gap, 3);
	assert.deepEqual(h.delivered, []);
	await h.rt.pipeline!.handle(sample("a"));
	assert.deepEqual(h.delivered, ["a"]);
});

test("断线补收·回放：分页升序，跨页、并发重投不重复，跳过机器人、命令与不可信触发", async (t) => {
	const h = setup("replay");
	t.after(h.stop);
	h.pages[0].push(sample("cmd", { text: " /new" }), sample("bash", { text: "!echo a" }),
		sample("old", { ts: 1 }), sample("app", { isBot: true }), sample("dm", { chatType: "p2p" }),
		sample("wrong", { chatId: "oc_denied" }), sample("empty", { mentions: [] }),
		sample("unverified", { mentions: [{ name: "bot", isSelf: true }] }));
	await h.reconnect();
	assert.deepEqual(h.delivered, ["a", "b", "c"]);
	assert.equal(h.rt.compensatedMessages, 3);
	await Promise.all([h.reconnect(), h.rt.pipeline!.handle(sample("b"))]);
	assert.deepEqual(h.delivered, ["a", "b", "c"]);
	assert.equal(h.logs[1].duplicate, 3);
});

test("断线补收·实时推送和历史同时准入时只执行一次", async (t) => {
	const h = setup("replay");
	t.after(h.stop);
	const p = h.rt.pipeline!;
	await Promise.all([p.recoverHistory(sample("a"), "replay"), p.handle(sample("a"))]);
	assert.deepEqual(h.delivered, ["a"]);
});

test("断线补收·待处理登记中断后只补未落盘消息", async (t) => {
	let fail = true;
	const h = setup("replay", (id) => {
		if (id === "b" && fail) {
			fail = false;
			throw new Error("写入失败");
		}
	});
	t.after(h.stop);
	await h.reconnect();
	assert.deepEqual(h.delivered, ["a"]);
	assert.equal(h.rt.compensationErrors, 1);
	await h.reconnect();
	assert.deepEqual(h.delivered, ["a", "b", "c"]);
});

test("断线补收·第一页和第二页中断均保持原时间窗重试，每页最多两次", async (t) => {
	const h = setup("replay");
	t.after(h.stop);
	const transport = h.rt.transport!;
	const list = transport.listChatHistory;
	const calls: unknown[][] = [];
	transport.listChatHistory = async (...args) => {
		calls.push(args);
		if (calls.length % 2) throw new Error("ETIMEDOUT");
		return list(...args);
	};
	await h.reconnect();
	assert.deepEqual(calls[0], calls[1]);
	assert.deepEqual(calls[2], calls[3]);
	assert.equal(calls.length, 4);
	assert.deepEqual(h.delivered, ["a", "b", "c"]);
	assert.equal(h.logs[0].retries, 2);
});

test("断线补收·翻页失败不提前分发，权限拒绝不重试", async (t) => {
	const h = setup("replay");
	t.after(h.stop);
	let queries = 0;
	h.rt.transport!.listChatHistory = async () => {
		if (++queries === 1) return { messages: [sample("a")], hasMore: true, pageToken: "p" };
		throw { response: { status: 403 } };
	};
	await h.reconnect();
	assert.equal(queries, 2);
	assert.equal(h.rt.compensationErrors, 1);
	assert.deepEqual(h.delivered, []);
});

test("断线补收·在途查询完成前权限撤销或切换桥，旧消息不得投递", async (t) => {
	for (const change of ["permission", "stop", "reassemble"]) {
		const h = setup("replay");
		t.after(h.stop);
		h.rt.transport!.listChatHistory = async () => {
			if (change === "permission") h.rt.config.allowChats = [];
			if (change === "stop") h.rt.stopping = true;
			if (change === "reassemble") h.rt.transport = { ...h.rt.transport } as never;
			return { messages: [sample("x", { ts: Date.now() - 1000 })], hasMore: false };
		};
		await h.reconnect();
		assert.deepEqual(h.delivered, [], change);
	}
});

test("断线补收·去重标记过期或受容量限制被挤出后，不自动执行历史消息", async () => {
	const dedupeStore = new DedupeStore({ capacity: 1, ttlMs: 1000, now: () => 3000 });
	const pipeline = new InboundPipeline({
		config: { ...DEFAULT_CONFIG, allowChats: ["oc_a"] }, dedupeStore,
		transport: {} as never, lastSent: new LastSentCache(1),
		intake: { claim() { assert.fail("不应登记"); }, has: () => false, merge() {} },
		onDispatch: async () => assert.fail("不应执行"),
	});
	assert.equal(await pipeline.recoverHistory(sample("expired", { ts: 1000 }), "replay"), "skipped");
	pipeline.markCompleted("first");
	pipeline.markCompleted("second");
	assert.equal(await pipeline.recoverHistory(sample("first", { ts: 2900 }), "replay"), "skipped");
});
