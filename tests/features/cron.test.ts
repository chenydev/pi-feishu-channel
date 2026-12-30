/**
 * 可选能力·定时任务（cron.enabled）：开、关两种配置。
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "../../src/types.js";
import { fireCronJob } from "../../src/features/cron.js";
import type { BridgeRuntime } from "../../src/runtime/bridge-runtime.js";
import { PendingStore } from "../../src/session/pending-store.js";
import { resolvePaths } from "../../src/config.js";
import { holdEventLoop } from "../hold-event-loop.js";
import { waitUntil } from "../integration/extension-harness.js";
import { ADMIN, DM, T, USER, enabledIn, hasLogPrefix, withHarness } from "./helpers.js";

test("定时任务·关：/cron 只回复未启用，不出现在已启用能力里，也没有定时任务日志", T, async () => {
	await withHarness({}, async (h) => {
		await h.message({ chatId: DM, sender: USER, text: "/cron list" });
		await h.waitForMessage(DM, /定时任务未启用（config\.cron\.enabled）/);
		assert.ok(!enabledIn(h).status.includes("cron"));
		assert.ok(!enabledIn(h).log.includes("cron"));
		assert.ok(!hasLogPrefix(h, "feishu.cron"));
	});
});

test("定时任务·开：管理员能新建任务，列表与 /feishu status 可见；普通用户不能新建", T, async () => {
	await withHarness({ admins: [ADMIN], allowUsers: [USER, ADMIN], cron: { enabled: true } }, async (h) => {
		assert.ok(enabledIn(h).status.includes("cron"));
		assert.ok(enabledIn(h).log.includes("cron"));

		await h.message({ chatId: DM, sender: USER, text: "/cron list" });
		await h.waitForMessage(DM, /本会话没有定时任务/);
		await h.message({ chatId: DM, sender: USER, text: '/cron add "0 9 * * *" 汇总告警' });
		await h.waitForMessage(DM, /仅管理员或应用归属人可管理定时任务/);

		const adminDm = "oc_dm_admin";
		await h.message({ chatId: adminDm, sender: ADMIN, text: '/cron add "0 9 * * *" 汇总告警' });
		await h.waitForMessage(adminDm, /已创建定时任务/);
		assert.ok(h.hasLog("feishu.cron.added"));
		await h.message({ chatId: adminDm, sender: ADMIN, text: "/feishu status" });
		await h.waitForMessage(adminDm, /定时任务: 1 个启用/);
	});
});

test("定时任务·归属：其他会话无法修改，普通成员可以查看任务，暂停恢复可重复操作", T, async () => {
	await withHarness({ admins: [ADMIN], allowUsers: [USER, ADMIN], cron: { enabled: true } }, async (h) => {
		await h.message({ chatId: DM, sender: ADMIN, text: '/cron add "0 9 * * *" 汇总告警' });
		await h.waitForMessage(DM, /已创建定时任务/);
		const file = join(h.home, "feishu-channel", "cron-jobs.json");
		const { id } = JSON.parse(readFileSync(file, "utf8")).jobs[0];
		await h.message({ chatId: DM, sender: USER, text: "/cron" });
		await h.waitForMessage(DM, /本会话定时任务.*时区.*启用.*下次/s);
		await h.message({ chatId: "oc_other", sender: ADMIN, text: `/cron rm ${id}` });
		await h.waitForMessage("oc_other", /本会话没有任务/);
		await h.message({ chatId: DM, sender: USER, text: `/cron pause ${id}` });
		await h.waitForMessage(DM, /仅管理员或应用归属人可管理定时任务/);
		await h.message({ chatId: DM, sender: ADMIN, text: `/cron pause ${id}` });
		await h.waitForMessage(DM, /已暂停定时任务/);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).jobs[0].enabled, false);
		await h.message({ chatId: DM, sender: ADMIN, text: `/cron resume ${id}` });
		await h.waitForMessage(DM, /已恢复定时任务/);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).jobs[0].enabled, true);
	});
});

test("定时任务·空话题 ID 与缺省话题 ID 归属相同", T, async () => {
	await withHarness({ admins: [ADMIN], cron: { enabled: true } }, async (h) => {
		h.fake.messages.set("om_empty_thread_add", { id: "om_empty_thread_add", chatId: DM, msgType: "text", content: "{}", edits: 0, recalled: false });
		await h.event("im.message.receive_v1", { event: {
			sender: { sender_id: { open_id: ADMIN }, sender_type: "user" },
			message: { message_id: "om_empty_thread_add", chat_id: DM, chat_type: "p2p", message_type: "text",
				thread_id: "", content: JSON.stringify({ text: '/cron add "0 9 * * *" 汇总告警' }), mentions: [] },
		} });
		await h.waitForMessage(DM, /已创建定时任务/);
		const file = resolvePaths(h.home).cronJobsFile;
		const { id } = JSON.parse(readFileSync(file, "utf8")).jobs[0];
		h.fake.messages.set("om_empty_thread_pause", { id: "om_empty_thread_pause", chatId: DM, msgType: "text", content: "{}", edits: 0, recalled: false });
		await h.event("im.message.receive_v1", { event: {
			sender: { sender_id: { open_id: ADMIN }, sender_type: "user" },
			message: { message_id: "om_empty_thread_pause", chat_id: DM, chat_type: "p2p", message_type: "text",
				thread_id: "", content: JSON.stringify({ text: `/cron pause ${id}` }), mentions: [] },
		} });
		await h.waitForMessage(DM, /已暂停定时任务/);
		await h.message({ chatId: DM, sender: ADMIN, text: `/cron rm ${id}` });
		await h.waitForMessage(DM, /已删除定时任务/);
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).jobs, []);
	});
});

test("定时任务·投递：保留创建人及话题，撤销管理资格或群准入后拒绝", async () => {
	const routed: unknown[] = [];
	const config = { ...DEFAULT_CONFIG, admins: [ADMIN], allowChats: ["oc_group"] };
	const rt = { config, convManager: { route: async (...args: unknown[]) => { routed.push(args); } } as unknown as BridgeRuntime["convManager"] };
	const fire = { job: { id: "example", expression: "0 * * * *", text: "报告", chatId: "oc_group",
		threadId: "omt_topic", chatType: "group" as const, creatorId: ADMIN, createdAt: 0, enabled: true }, plannedAt: 3600000, missed: 0 };
	await fireCronJob(rt, fire);
	assert.equal(routed.length, 1);
	const [[message, options]] = routed as [[Record<string, unknown>, Record<string, unknown>]];
	assert.equal(message.threadId, "omt_topic");
	assert.equal(message.senderId, ADMIN);
	assert.equal(message.replyTarget, null);
	assert.equal(message.synthetic, true);
	assert.equal(options.behavior, "queue");
	config.admins = [];
	await assert.rejects(fireCronJob(rt, fire), /已无权限/);
	config.admins = [ADMIN];
	config.allowChats = [];
	await assert.rejects(fireCronJob(rt, fire), /已无权限/);
	assert.equal(routed.length, 1);
});

test("定时任务·真实审批链：无人审批时超时拒绝，关闭能力保留旧任务文件", T, async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: new Date("2026-09-28T00:00:00Z") });
	await withHarness({ admins: [ADMIN], cron: { enabled: true }, approval: { mode: "builtin", timeoutMs: 100 } }, async (h) => {
		await h.message({ chatId: DM, sender: ADMIN, text: '/cron add "* * * * *" 汇总告警' });
		await h.waitForMessage(DM, /已创建定时任务/);
		t.mock.timers.tick(60_000);
		await waitUntil(() => h.sessions.prompts.find((p) => p.conversationKey === DM), 3000, "定时任务进入会话");
		const verdict = h.pi.emit("tool_call", { toolCallId: "cron-call", toolName: "write", input: { path: "a.txt", content: "x" } }, { cwd: "/", sessionManager: { getSessionId: () => h.sessions.sessionIdFor(DM) } });
		t.mock.timers.reset();
		await h.waitForMessage(DM, /"op":"approval"/);
		const decision = await holdEventLoop(async () => await verdict) as { block?: boolean } | undefined;
		assert.ok(decision?.block);
		h.sessions.release();
		await h.waitForMessage(DM, /完成/);
		const pending = join(resolvePaths(h.home).sessionDir, "..", "pending.jsonl");
		await waitUntil(() => new PendingStore(pending).depth() === 0 || undefined, 1000, "定时任务待处理记录已清理");
		const file = join(h.home, "feishu-channel", "cron-jobs.json");
		const saved = readFileSync(file, "utf8");
		const configFile = join(h.home, "feishu-channel", "config.json");
		writeFileSync(configFile, JSON.stringify({ ...h.config(), cron: { enabled: false } }));
		const restart = h.pi.commands.get("feishu:restart");
		assert.ok(restart);
		assert.equal(await restart.handler("", undefined as never, []), "started");
		await h.message({ chatId: DM, sender: ADMIN, text: "/cron" });
		await h.waitForMessage(DM, /定时任务未启用/);
		assert.equal(readFileSync(file, "utf8"), saved);
	});
});
