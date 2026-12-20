import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CronScheduler, nextFire, parseCron, parseCronAdd } from "../src/runtime/cron.js";

const at = (iso: string) => Date.parse(iso);

test("定时任务：5 段表达式解析与非法值报错", () => {
	assert.throws(() => parseCron("* * *"), /5 段/);
	assert.throws(() => parseCron("61 * * * *"), /超出范围/);
	assert.throws(() => parseCron("*/0 * * * *"), /步长/);
	const fields = parseCron("*/15 9-18 * * 1-5");
	assert.deepEqual([...fields.minute], [0, 15, 30, 45]);
	assert.equal(fields.hour.has(9) && fields.hour.has(18) && !fields.hour.has(19), true);
	assert.equal(parseCron("0 0 * * 7").dow.has(0), true, "7 = 周日");
});

test("定时任务：按时区计算下一次触发", () => {
	// 上海 09:00 工作日 = UTC 01:00
	const fields = parseCron("0 9 * * 1-5");
	assert.equal(nextFire(fields, at("2026-09-28T00:30:00Z"), "Asia/Shanghai"), at("2026-09-28T01:00:00Z"));
	// 周五 09:00 之后 → 下周一
	assert.equal(nextFire(fields, at("2026-10-02T01:00:00Z"), "Asia/Shanghai"), at("2026-10-05T01:00:00Z"));
	assert.equal(nextFire(parseCron("@hourly"), at("2026-09-28T00:30:00Z"), "UTC"), at("2026-09-28T01:00:00Z"));
	// 日与周都受限时取"或"
	const either = parseCron("0 0 1 * 1");
	assert.equal(nextFire(either, at("2026-09-28T00:00:00Z"), "UTC"), at("2026-10-01T00:00:00Z"), "10-01 是 1 号");
});

test("定时任务：/cron add 参数解析", () => {
	assert.deepEqual(parseCronAdd('"0 9 * * 1-5" 汇总昨天的告警'), { expression: "0 9 * * 1-5", text: "汇总昨天的告警" });
	assert.deepEqual(parseCronAdd("@daily 检查磁盘"), { expression: "@daily", text: "检查磁盘" });
	assert.deepEqual(parseCronAdd("*/5 * * * * ping"), { expression: "*/5 * * * *", text: "ping" });
	assert.equal(parseCronAdd("随便"), undefined);
});

test("定时任务：每分钟任务连续 10 分钟恰好触发 10 次；重启不重复；删除后不再触发", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cron-"));
	try {
		const file = join(dir, "jobs.json");
		let now = at("2026-09-28T00:00:10Z");
		const fired: number[] = [];
		const make = () => new CronScheduler({ file, now: () => now, timeZone: () => "UTC", onFire: async (fire) => { fired.push(fire.plannedAt); } });
		let scheduler = make();
		const job = scheduler.add({ expression: "* * * * *", text: "ping", chatId: "oc", chatType: "group", creatorId: "ou" });
		for (let i = 0; i < 10; i++) {
			now += 60_000;
			await scheduler.tick();
			await scheduler.tick(); // 同一分钟内重复巡检不重复触发
		}
		assert.equal(fired.length, 10);
		// 重启：从文件恢复，同一分钟不再触发
		scheduler = make();
		await scheduler.tick();
		assert.equal(fired.length, 10);
		assert.equal(scheduler.remove(job.id), true);
		now += 60_000;
		await scheduler.tick();
		assert.equal(fired.length, 10);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("定时任务：停机错过的触发默认跳过，并在下一次执行时说明错过次数", async () => {
	let now = at("2026-09-28T00:00:00Z");
	const fires: Array<{ missed: number }> = [];
	const scheduler = new CronScheduler({ now: () => now, timeZone: () => "UTC", onFire: async (fire) => { fires.push({ missed: fire.missed }); } });
	scheduler.add({ expression: "0 * * * *", text: "hourly", chatId: "oc", chatType: "group", creatorId: "ou" });
	now = at("2026-09-28T03:30:00Z"); // 停机 3.5 小时：01、02、03 点都错过
	assert.equal(await scheduler.tick(), 0);
	now = at("2026-09-28T04:00:30Z");
	assert.equal(await scheduler.tick(), 1);
	assert.deepEqual(fires, [{ missed: 3 }]);
});

test("定时任务：catchUp=once 时补跑一次", async () => {
	let now = at("2026-09-28T00:00:00Z");
	const fires: Array<{ missed: number }> = [];
	const scheduler = new CronScheduler({ now: () => now, timeZone: () => "UTC", catchUp: () => "once", onFire: async (fire) => { fires.push({ missed: fire.missed }); } });
	scheduler.add({ expression: "0 * * * *", text: "hourly", chatId: "oc", chatType: "group", creatorId: "ou" });
	now = at("2026-09-28T03:30:00Z");
	assert.equal(await scheduler.tick(), 1);
	assert.deepEqual(fires, [{ missed: 2 }]);
});

test("定时任务：极长停机达到扫描上限时只补跑最新时刻一次，错过次数标为下界", async () => {
	let now = at("2026-09-01T00:00:00Z");
	const fires: Array<{ plannedAt: number; missed: number; missedTruncated?: boolean }> = [];
	const scheduler = new CronScheduler({ now: () => now, timeZone: () => "UTC", catchUp: () => "once", onFire: async (fire) => { fires.push(fire); } });
	scheduler.add({ expression: "* * * * *", text: "x", chatId: "oc", chatType: "group", creatorId: "ou" });
	now += 30 * 24 * 60 * 60_000;
	assert.equal(await scheduler.tick(), 1);
	assert.equal(await scheduler.tick(), 0);
	assert.equal(fires[0]?.plannedAt, now);
	assert.equal(fires[0]?.missedTruncated, true);
	assert.ok(fires[0]!.missed >= 10_000);
});

test("定时任务：暂停期间不触发，恢复后从现在起算", async () => {
	let now = at("2026-09-28T00:00:00Z");
	let count = 0;
	const scheduler = new CronScheduler({ now: () => now, timeZone: () => "UTC", onFire: async () => { count += 1; } });
	const job = scheduler.add({ expression: "* * * * *", text: "x", chatId: "oc", chatType: "group", creatorId: "ou" });
	scheduler.setEnabled(job.id, false);
	now += 5 * 60_000;
	await scheduler.tick();
	assert.equal(count, 0);
	scheduler.setEnabled(job.id, true);
	now += 60_000;
	await scheduler.tick();
	assert.equal(count, 1);
	assert.equal(scheduler.list()[0]?.missed ?? 0, 0);
});

test("定时任务：重叠巡检只触发一次，停止等待派发结束", async (t) => {
	let now = at("2026-09-28T00:00:00Z");
	let release!: () => void;
	const barrier = new Promise<void>((resolve) => { release = resolve; });
	let count = 0;
	const scheduler = new CronScheduler({ now: () => now, timeZone: () => "UTC", onFire: async () => {
		count += 1;
		await barrier;
	} });
	t.mock.timers.enable({ apis: ["setInterval"] });
	scheduler.add({ expression: "* * * * *", text: "x", chatId: "oc", chatType: "group", creatorId: "ou" });
	scheduler.add({ expression: "* * * * *", text: "y", chatId: "oc", chatType: "group", creatorId: "ou" });
	scheduler.start();
	now += 60_000;
	t.mock.timers.tick(20_000);
	assert.equal(count, 1);
	assert.equal(await scheduler.tick(), 0);
	let stopped = false;
	const stopping = scheduler.stop().then(() => { stopped = true; });
	await Promise.resolve();
	assert.equal(stopped, false);
	release();
	await stopping;
	now += 60_000;
	t.mock.timers.tick(60_000);
	assert.equal(count, 1);
});

test("定时任务：派发前一个任务的等待期间，后续任务暂停、恢复或删除立即生效", async () => {
	let now = at("2026-09-28T00:00:00Z");
	let release!: () => void;
	const barrier = new Promise<void>((resolve) => { release = resolve; });
	const fired: string[] = [];
	const scheduler = new CronScheduler({ now: () => now, timeZone: () => "UTC", onFire: async ({ job }) => {
		fired.push(job.text);
		await barrier;
	} });
	const add = (text: string) => scheduler.add({ expression: "* * * * *", text, chatId: "oc", chatType: "group", creatorId: "ou" });
	add("first");
	const pause = add("pause");
	const remove = add("remove");
	const resume = add("resume");
	now += 60_000;
	const ticking = scheduler.tick();
	assert.deepEqual(fired, ["first"]);
	scheduler.setEnabled(pause.id, false);
	scheduler.remove(remove.id);
	scheduler.setEnabled(resume.id, false);
	scheduler.setEnabled(resume.id, true);
	release();
	assert.equal(await ticking, 1);
	assert.deepEqual(fired, ["first"]);
	assert.equal(scheduler.list().find((job) => job.id === pause.id)?.runs, undefined);
	now += 60_000;
	assert.equal(await scheduler.tick(), 2);
	assert.deepEqual(fired, ["first", "first", "resume"]);
});

test("定时任务：计划时刻落盘失败可重新触发，成功后重新启动不会重复", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cron-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "jobs.json");
	let now = at("2026-09-28T00:00:00Z");
	let count = 0;
	const make = () => new CronScheduler({ file, now: () => now, timeZone: () => "UTC", onFire: async () => { count += 1; } });
	const scheduler = make();
	const job = scheduler.add({ expression: "* * * * *", text: "x", chatId: "oc", chatType: "group", creatorId: "ou" });
	rmSync(file);
	mkdirSync(file);
	now += 60_000;
	assert.equal(await scheduler.tick(), 0);
	assert.equal(count, 0);
	assert.equal(scheduler.list()[0]?.lastPlannedAt, job.lastPlannedAt);
	rmSync(file, { recursive: true });
	assert.equal(await scheduler.tick(), 1);
	assert.equal(await make().tick(), 0);
	assert.equal(count, 1);
});

test("定时任务：同批到期先按任务恢复检查点，结束只更新一次完整快照", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cron-checkpoint-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "jobs.json");
	let now = at("2026-09-28T00:00:00Z");
	const make = (onFire: ConstructorParameters<typeof CronScheduler>[0]["onFire"]) =>
		new CronScheduler({ file, timeZone: () => "UTC", now: () => now, onFire });
	const observed: Array<{ advanced: number; runs?: number; snapshot: string }> = [];
	const scheduler = make(async ({ job }) => {
		// 每次派发都能从检查点恢复已处理的进度，未派发的任务没有提前推进。
		const reloaded = make(async () => {});
		observed.push({ advanced: reloaded.list().filter((item) => item.lastPlannedAt === now).length,
			runs: reloaded.list().find((item) => item.id === job.id)?.runs, snapshot: readFileSync(file, "utf8") });
	});
	for (let i = 0; i < 20; i++) scheduler.add({ expression: "* * * * *", text: String(i), chatId: "oc", chatType: "group", creatorId: "ou" });
	const before = readFileSync(file, "utf8");
	now += 60_000;
	assert.equal(await scheduler.tick(), 20);
	assert.deepEqual(observed, Array.from({ length: 20 }, (_, index) => ({ advanced: index + 1, runs: 1, snapshot: before })));
	assert.notEqual(readFileSync(file, "utf8"), before);
	assert.deepEqual(readdirSync(`${file}.checkpoints`), []);
	assert.equal(await make(async () => assert.fail("重启重复派发")).tick(), 0);
});

test("定时任务：异步检查点期间暂停、恢复或删除不会被旧进度覆盖", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cron-checkpoint-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "jobs.json");
	let now = at("2026-09-28T00:00:00Z");
	const fired: string[] = [];
	const make = () => new CronScheduler({ file, timeZone: () => "UTC", now: () => now, onFire: async ({ job }) => { fired.push(job.text); } });
	const scheduler = make();
	const add = (text: string) => scheduler.add({ expression: "* * * * *", text, chatId: "oc", chatType: "group", creatorId: "ou" });
	const pause = add("pause");
	const remove = add("remove");
	const resume = add("resume");
	add("keep");
	now += 60_000;
	const ticking = scheduler.tick();
	scheduler.setEnabled(pause.id, false);
	scheduler.remove(remove.id);
	scheduler.setEnabled(resume.id, false);
	scheduler.setEnabled(resume.id, true);
	assert.equal(await ticking, 1);
	assert.deepEqual(fired, ["keep"]);
	const restored = make();
	assert.equal(restored.list().find((job) => job.id === pause.id)?.runs, undefined);
	now += 60_000;
	assert.equal(await restored.tick(), 2);
	assert.deepEqual(fired, ["keep", "resume", "keep"]);
});


test("定时任务：损坏的检查点仅暂停该任务，其他任务仍恢复已派发进度", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cron-checkpoint-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "jobs.json");
	let now = at("2026-09-28T00:00:00Z");
	let count = 0;
	const make = (onFire: ConstructorParameters<typeof CronScheduler>[0]["onFire"]) =>
		new CronScheduler({ file, timeZone: () => "UTC", now: () => now, onFire });
	let recovered: CronScheduler | undefined;
	const scheduler = make(async () => {
		count += 1;
		if (count !== 2) return;
		const { generation } = JSON.parse(readFileSync(file, "utf8"));
		writeFileSync(join(`${file}.checkpoints`, `${first.id}.${generation}.json`), "{");
		recovered = make(async () => {});
	});
	const add = (text: string) => scheduler.add({ expression: "* * * * *", text, chatId: "oc", chatType: "group", creatorId: "ou" });
	const first = add("first");
	const second = add("second");
	now += 60_000;
	assert.equal(await scheduler.tick(), 2);
	assert.equal(count, 2);
	assert.equal(recovered?.list().find((job) => job.id === first.id)?.enabled, false);
	assert.equal(recovered?.list().find((job) => job.id === second.id)?.lastPlannedAt, now);
	assert.equal(await recovered?.tick(), 0);
});

test("定时任务：开始写检查点后停止，等待当前派发，余下任务重启继续", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cron-stop-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let now = 0;
	const fired: string[] = [];
	const make = () => new CronScheduler({
		file: join(dir, "jobs.json"), now: () => now, timeZone: () => "UTC",
		onFire: async ({ job }) => { fired.push(job.text); },
	});
	const scheduler = make();
	for (const text of ["first", "second"]) {
		scheduler.add({ text, expression: "* * * * *", chatId: "oc", chatType: "group", creatorId: "ou" });
	}
	now = 60_000;
	const ticking = scheduler.tick();
	await scheduler.stop();
	assert.equal(await ticking, 1);
	assert.deepEqual(fired, ["first"]);
	assert.equal(await make().tick(), 1);
	assert.deepEqual(fired, ["first", "second"]);
});
