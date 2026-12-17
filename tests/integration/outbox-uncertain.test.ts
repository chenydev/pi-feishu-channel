import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Sender } from "../../src/outbound/sender.js";
import { Outbox } from "../../src/outbound/outbox.js";
import type { FeishuTransport } from "../../src/inbound/transport.js";
import { DEFAULT_CONFIG } from "../../src/types.js";
import { FakeFeishu } from "./fake-feishu.js";

const meta = { dedupeKey: "logical", laneKey: "oc", kind: "final" } as const;
function harness(t: TestContext, fail: "before" | "after") {
	const dir = mkdtempSync(join(tmpdir(), "outbox-uncertain-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = new FakeFeishu();
	let now = 0;
	let fired = false;
	const rawRequest: FakeFeishu["rawRequest"] = async (request) => {
		if (fired) return fake.rawRequest(request);
		if (fail === "after") {
			const res = await fake.rawRequest(request) as { code: number };
			if (res.code !== 0) return res;
		}
		fired = true;
		throw new Error("request timeout");
	};
	const restart = () => {
		const sender = new Sender({ config: DEFAULT_CONFIG, transport: { rawRequest } as FeishuTransport });
		return new Outbox({
			file: join(dir, "outbox.jsonl"), now: () => now,
			prepare: (...args) => sender.prepare(...args),
			send: (request, checkpoint) => sender.sendPrepared(request, checkpoint),
		});
	};
	return { fake, restart, advance: (ms: number) => { now += ms; } };
}

for (const fault of ["after", "before"] as const) {
	test(`超时发生在服务端写入${fault === "after" ? "后" : "前"}，重启后两片各送达一次`, async (t) => {
		const h = harness(t, fault);
		const box = h.restart();
		const ids = box.enqueue("oc", `${"a".repeat(16_000)}b`, {}, meta);
		assert.equal(ids.length, 2);
		await box.drainDue();
		assert.equal(h.fake.messages.size, fault === "after" ? 1 : 0);
		h.advance(2000);
		const next = h.restart();
		await next.drainDue();
		await next.drainDue();
		assert.equal(next.stats().sent, 2);
		assert.equal(h.fake.messages.size, 2);
		assert.ok(h.fake.visibleTexts("oc").at(-1)?.includes("b"));
	});
}

test("回复目标失效后 create 已送达但丢响应，重启沿用回退路径的 UUID", async (t) => {
	const h = harness(t, "after");
	const box = h.restart();
	box.enqueue("oc", "答案", { replyTo: "om_gone" }, meta);
	await box.drainDue();
	h.advance(2000);
	const next = h.restart();
	await next.drainDue();
	assert.equal(next.stats().sent, 1);
	assert.equal(h.fake.messages.size, 1);
	assert.equal(h.fake.calls.filter((call) => call.url.endsWith("/reply")).length, 1);
});

test("超出幂等窗口后只保留待核查，批量重投不触发发送", async (t) => {
	const h = harness(t, "after");
	const box = h.restart();
	const [id] = box.enqueue("oc", "答案", {}, meta);
	await box.drainDue();
	h.advance(3600_000);
	const next = h.restart();
	await next.drainDue();
	assert.match(next.failed()[0]!.lastError!, /待核查/);
	assert.equal(h.fake.calls.length, 1);
	assert.ok(next.hasDedupeKey(meta.dedupeKey));
	assert.equal(next.retryFailed(), 0);
	assert.equal(h.restart().retryFailed([id!.slice(0, 8)]), 1);
});

test("编辑已写入后超时，禁止退化成新消息", async (t) => {
	const h = harness(t, "after");
	h.fake.messages.set("om_live", { id: "om_live", chatId: "oc", msgType: "text", content: "", edits: 19, recalled: false });
	const box = h.restart();
	box.enqueue("oc", "答案", { editMessageId: "om_live" }, meta);
	await box.drainDue();
	assert.equal(h.fake.messages.get("om_live")!.edits, 20);
	h.advance(2000);
	await h.restart().drainDue();
	assert.equal(h.fake.calls.length, 1);
	assert.match(box.failed()[0]!.lastError!, /待核查/);
	const id = box.failed()[0]!.id;
	assert.equal(box.confirmDelivered(id.slice(0, 4)), false);
	assert.equal(box.confirmDelivered(id.slice(0, 8)), true);
	assert.equal(h.restart().stats().sent, 1);
	assert.equal(h.fake.calls.length, 1);
});

test("流式卡片收尾丢失响应时只保留待核查正文，重启后不再发送", async (t) => {
	const { startHarness } = await import("./extension-harness.js");
	const chatId = "oc_test";
	const h = await startHarness({ allowChats: [chatId], allowUsers: ["ou_user"], streamingCard: { enabled: true } });
	t.after(() => h.stop());
	const original = h.fake.rawRequest;
	const writes: string[] = [];
	h.fake.rawRequest = async (req) => {
		const result = await original(req);
		if (req.url.endsWith("/stream/content")) {
			writes.push((req.data as { uuid: string }).uuid);
			throw new Error("request timeout");
		}
		return result;
	};
	await h.message({ chatId, sender: "ou_user", text: "请执行任务", chatType: "group" });
	await h.waitForMessage(chatId, /card_id/);
	h.sessions.release();
	const deadline = Date.now() + 6000;
	while (!h.logs.some((log) => log.event === "feishu.outbox.needs_review") && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.equal(writes.length, 3);
	assert.equal(new Set(writes).size, 1);
	assert.ok(h.logs.some((log) => log.event === "feishu.outbox.needs_review"));
	assert.equal(await h.pi.commands.get("feishu:restart")!.handler("", undefined as never, []), "started");
	assert.ok(h.fake.visibleTexts(chatId).every((text) => !text.includes("完成")));
});
