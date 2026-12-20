import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "../../src/types.js";
import { ConversationManager } from "../../src/session/conversation-manager.js";
import { PendingStore } from "../../src/session/pending-store.js";
import { Outbox } from "../../src/outbound/outbox.js";
import { Sender } from "../../src/outbound/sender.js";
import { StreamingCard } from "../../src/outbound/streaming-card.js";
import type { FeishuTransport } from "../../src/inbound/transport.js";
import { FakeFeishu } from "../integration/fake-feishu.js";
import { startHarness } from "../integration/extension-harness.js";

for (const enabled of [true, false]) {
	test(`续卡·${enabled ? "开启只发剩余内容" : "默认关闭保留原全文回退"}`, async (t) => {
		const h = await startHarness({ allowUsers: ["ou_user"], streamingCard: { enabled: true, ...(enabled ? { continuation: true } : {}) } });
		t.after(() => h.stop());
		const create = h.sessions.backend.createSession;
		const answer = `开头${"文".repeat(8050)}末尾`;
		h.sessions.backend.createSession = async (opts) => ({ ...await create(opts), prompt: async () => answer });
		await h.message({ chatId: "oc_dm", sender: "ou_user", text: "长回答" });
		const tail = await h.waitForMessage("oc_dm", /末尾/);
		const head = [...h.fake.cards.values()][0]!.elements.get("stream")!;
		const data = JSON.parse(tail.content);
		if (enabled) {
			assert.equal(h.fake.messages.get(tail.id)?.msgType, "interactive");
			assert.equal(head + data.body.elements[0].content, answer);
		} else {
			assert.match(head, /完整内容见下条消息/);
			assert.equal(data.text, answer);
		}
	});
}

for (const fail of ["timeout", "rejected"]) {
	test(`续卡·中途${fail} 重启后保留围栏和 emoji，正文不重不漏`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "continuation-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const fake = new FakeFeishu();
		const card = new StreamingCard({ maxChars: 200, rawRequest: fake.rawRequest });
		await card.start({ chatId: "oc" });
		const first = await card.prepareHandoff();
		assert.ok(first);
		let now = 100;
		let fault = true;
		const rawRequest: FakeFeishu["rawRequest"] = async (req) => {
			if (!fault || req.method !== "POST") return fake.rawRequest(req);
			fault = false;
			if (fail === "rejected") return { code: 190001, msg: "invalid card content" };
			await fake.rawRequest(req);
			throw new Error("request timeout");
		};
		const restart = () => {
			const sender = new Sender({ config: DEFAULT_CONFIG, transport: { rawRequest } as FeishuTransport });
			return new Outbox({ file: join(dir, "queue.jsonl"), now: () => now, prepare: (...args) => sender.prepare(...args),
				send: (request, checkpoint) => sender.sendPrepared(request, checkpoint) });
		};
		const before = restart();
		const code = "👩‍💻你好".repeat(88);
		const pages = before.enqueue("oc", `\x60\x60\x60ts\n${code}\n\x60\x60\x60`, {}, {
			dedupeKey: "answer", laneKey: "oc", kind: "final", continuation: first,
		});
		await before.drainDue();
		await before.drainDue();
		now += 2000;
		const after = restart();
		for (const _id of pages) await after.drainDue();
		assert.equal(after.stats().sent, pages.length);
		assert.equal(fake.messages.size, pages.length);
		const bodies = [fake.cards.get(first.cardId)!.elements.get("stream")!];
		for (const m of [...fake.messages.values()].slice(1)) {
			const payload = JSON.parse(m.content);
			bodies.push(payload.text ?? payload.body.elements[0].content);
		}
		assert.equal(bodies.map((part) => {
			assert.match(part, /^\x60{3}ts\n(?:👩‍💻|你|好)+\n\x60{3}$/u);
			return part.slice(6, -4);
		}).join(""), code);
	});
}

test("续卡·两行代码和连续空行跨页，去除各页围栏后逐字还原", async () => {
	const { chunkMarkdown } = await import("../../src/outbound/markdown-chunks.js");
	for (const gap of ["\n", "\n\n\n", "\r\n\r\n"]) {
		const code = `${"a".repeat(185)}${gap}${"b".repeat(185)}`;
		const chunks = chunkMarkdown(`\x60\x60\x60ts\n${code}\n\x60\x60\x60`, 200);
		assert.equal(chunks.length, 2);
		assert.equal(chunks.map((x) => x.slice(6, -4)).join(""), code);
		const text = `👩‍💻${code}👩‍💻`;
		assert.equal(chunkMarkdown(text, 200).join(""), text);
	}
});

test("续卡·首卡已有前缀，更新被拒后保留待核查记录，不发重复文本", async () => {
	const fake = new FakeFeishu();
	const card = new StreamingCard({ maxChars: 200, rawRequest: fake.rawRequest });
	await card.start({ chatId: "oc" });
	const first = await card.prepareHandoff();
	assert.ok(first);
	fake.cards.get(first.cardId)!.elements.set("stream", "已有前缀");
	const rawRequest: FakeFeishu["rawRequest"] = async (req) =>
		req.method === "PUT" ? { code: 300301, msg: "invalid card content" } : fake.rawRequest(req);
	const sender = new Sender({ config: DEFAULT_CONFIG, transport: { rawRequest } as FeishuTransport });
	const box = new Outbox({ file: "", prepare: (...args) => sender.prepare(...args),
		send: (request, checkpoint) => sender.sendPrepared(request, checkpoint) });
	box.enqueue("oc", `已有前缀${"文".repeat(210)}`, {}, { dedupeKey: "test", laneKey: "oc", kind: "final", continuation: first });
	await box.drainDue();
	await box.drainDue();
	assert.match(box.failed()[0]!.lastError!, /待核查/);
	assert.equal(box.retryFailed(), 0);
	assert.equal(fake.cards.get(first.cardId)!.elements.get("stream"), "已有前缀");
	assert.equal(fake.visibleTexts("oc").filter((text) => text.includes("已有前缀")).length, 0);
});

for (const fault of ["capacity", "disk"]) {
	test(`续卡·${fault} 入队失败仍能收尾，只有全文落盘后才确认消息`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "continuation-failure-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const fake = new FakeFeishu();
		const config = { ...DEFAULT_CONFIG, streamingCard: { enabled: true, continuation: true, throttleMs: 1000 } };
		const sender = new Sender({ config, transport: fake as unknown as FeishuTransport });
		const file = join(dir, "outbox.jsonl");
		const pendingFile = join(dir, "pending.jsonl");
		const box = new Outbox({
			file, maxActiveEntries: fault === "capacity" ? 1 : 10,
			prepare: (...args) => sender.prepare(...args),
			send: (request, checkpoint) => sender.sendPrepared(request, checkpoint),
		});
		if (fault === "disk") mkdirSync(file); // 使原子 rename 失败，不依赖当前用户的文件权限。
		const answer = "文".repeat(8050);
		let retire!: (reason: string) => void;
		const retired = new Promise<string>((resolve) => { retire = resolve; });
		const manager = new ConversationManager({
			config, sessionDir: dir, pendingFile, sender, durableOutbox: box, rawRequest: fake.rawRequest,
			onApprovalInvalidate: ({ reason }) => retire(reason),
			sessionBackend: { async createSession() {
				return {
					sessionId: "sid", modelId: "test", async prompt() { return answer; },
					subscribe() { return () => {}; }, async abort() {}, async dispose() {},
				};
			} },
		});
		t.after(() => manager.shutdown());
		await manager.route({
			messageId: "om_source", chatId: "oc_dm", chatType: "p2p", senderId: "ou_user", isBot: false,
			msgType: "text", text: "长回答", mentions: [], resources: [], raw: undefined, ts: Date.now(),
		});
		assert.equal(await retired, fault === "capacity" ? "completed" : "failed");
		const head = [...fake.cards.values()][0]!.elements.get("stream")!;
		assert.equal(new PendingStore(pendingFile).depth(), fault === "capacity" ? 0 : 1);
		if (fault === "capacity") {
			assert.match(head, /普通消息/);
			assert.equal(box.depth(), 1);
			await box.drainDue();
			assert.equal(box.stats().sent, 1);
			assert.equal(JSON.parse(fake.visibleTexts("oc_dm").at(-1)!).text, answer);
		} else {
			assert.match(head, /未能保存/);
			assert.ok(head.endsWith(answer.slice(0, 7800)));
			assert.equal(head.length, 8000);
			assert.equal(box.depth(), 0);
		}
	});
}
