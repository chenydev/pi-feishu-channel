/**
 * 生命周期（runtime/lifecycle.ts）：启动顺序、重复启停、启动失败回滚、启停串行。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CommandDispatcher } from "../src/commands/dispatch.js";
import { resolvePaths } from "../src/config.js";
import { FeatureHost } from "../src/features/feature.js";
import { CardRouter } from "../src/interaction/card-router.js";
import { BridgeRuntime } from "../src/runtime/bridge-runtime.js";
import { BridgeLifecycle } from "../src/runtime/lifecycle.js";
import { Onboarding } from "../src/runtime/onboarding.js";
import { StatusReporter } from "../src/runtime/status-reporter.js";
import { DEFAULT_CONFIG } from "../src/types.js";
import { startHarness, waitUntil } from "./integration/extension-harness.js";

const T = { timeout: 10_000 };

function unit(assemble: (rt: BridgeRuntime) => Promise<void>) {
	const rt = new BridgeRuntime();
	rt.homeDir = mkdtempSync(join(tmpdir(), "lifecycle-"));
	rt.config = { ...DEFAULT_CONFIG, appId: "cli_unit", appSecret: "s" };
	const events: string[] = [];
	const push = (m: string) => { events.push(m); };
	const log = { debug: push, info: push, warn: push, error: push };
	const replier = () => ({ reply() {}, trySendCard: async () => false });
	const features = new FeatureHost([], {
		dispatcher: new CommandDispatcher({ log, isAdmin: () => false, replier, piCommands: () => [] }),
		cardRouter: new CardRouter({ log, admins: () => [] }),
		log,
	});
	const lifecycle: BridgeLifecycle = new BridgeLifecycle({
		rt, log, features,
		status: new StatusReporter({ rt, log, setUiStatus() {}, reconnects: () => ({ total: 0, last5m: 0 }), featureLines: () => [] }),
		featureContext: () => ({ rt, log, onboarding: new Onboarding(rt, log), replier, sendLocalFile: () => ({ ok: true }), reconnectsLast5m: () => 0 }),
		assemble: () => assemble(rt),
	});
	return { rt, lifecycle, events, cleanup: async () => { await lifecycle.dispose(); rmSync(rt.homeDir, { recursive: true, force: true }); } };
}

test("生命周期：装配失败时回滚到未启动，释放单实例锁，之后可以重新启动", async () => {
	let fail = true;
	const { rt, lifecycle, events, cleanup } = unit(async () => { if (fail) throw new Error("boom"); throw new Error("second"); });
	try {
		assert.equal(await lifecycle.start(), "启动失败：boom");
		assert.equal(rt.started, false);
		assert.equal(rt.appLock, undefined, "锁已释放");
		assert.equal(rt.reportedConnState, "error");
		assert.ok(events.includes("bridge start failed"));
		fail = false;
		assert.equal(await lifecycle.start(), "启动失败：second", "锁释放后可以再次尝试启动");
	} finally { await cleanup(); }
});

test("生命周期：启停串行执行，同时到达的请求按顺序处理", async () => {
	const order: string[] = [];
	const { lifecycle, cleanup } = unit(async () => { order.push("assemble"); throw new Error("x"); });
	try {
		const results = await Promise.all([lifecycle.start(), lifecycle.stop(), lifecycle.start()]);
		assert.deepEqual(results, ["启动失败：x", "stopped", "启动失败：x"]);
		assert.deepEqual(order, ["assemble", "assemble"]);
	} finally { await cleanup(); }
});

test("生命周期：新配置启动失败时停止已装配的连接，再持锁恢复旧配置", async () => {
	const order: string[] = [];
	let active = false;
	const { rt, lifecycle, cleanup } = unit(async (runtime) => {
		const timeout = runtime.config.runIdleTimeoutMs;
		let ready = false;
		runtime.transport = {
			getBotIdentity: () => ({}),
			isConnected: () => ready,
			isRunning: () => active,
			start: async () => {
				assert.equal(active, false);
				active = true;
				order.push(`start:${timeout}`);
				setImmediate(() => {
					if (timeout === 120_000) lifecycle.onConnState("error");
					else {
						ready = true;
						lifecycle.onConnState("connected");
					}
				});
			},
			stop: async () => {
				if (active) order.push(`stop:${timeout}`);
				active = false;
			},
		} as NonNullable<BridgeRuntime["transport"]>;
		runtime.outbox = { start() {}, async stop() {}, stats: () => runtime.status.outbox } as NonNullable<BridgeRuntime["outbox"]>;
	});
	try {
		rt.config.runIdleTimeoutMs = 60_000;
		assert.equal(await lifecycle.start(), "started");
		const oldConfig = rt.config;
		const { configFile } = resolvePaths(rt.homeDir);
		mkdirSync(join(rt.homeDir, "feishu-channel"), { recursive: true });
		writeFileSync(configFile, JSON.stringify({ appId: "cli_unit", appSecret: "s", runIdleTimeoutMs: 120_000 }));
		assert.match(await lifecycle.restart(), /启动失败：飞书长连接握手失败。已恢复原配置运行/);
		assert.equal(rt.config, oldConfig);
		assert.equal(rt.started, true);
		assert.ok(rt.appLock);
		assert.deepEqual(order, ["start:60000", "stop:60000", "start:120000", "stop:120000", "start:60000"]);
	} finally { await cleanup(); }
});

test("生命周期：停桥收尾时配置再次写回，重启应用磁盘上的最终配置", async () => {
	const applied: Array<number | undefined> = [];
	const { rt, lifecycle, cleanup } = unit(async (runtime) => {
		applied.push(runtime.config.runIdleTimeoutMs);
		runtime.transport = {
			getBotIdentity: () => ({}),
			isConnected: () => true,
			isRunning: () => true,
			async start() {},
			async stop() {},
			async drainInbound() { write(180_000); },
		} as NonNullable<BridgeRuntime["transport"]>;
		runtime.outbox = { start() {}, async stop() {}, stats: () => runtime.status.outbox } as NonNullable<BridgeRuntime["outbox"]>;
	});
	const { configFile } = resolvePaths(rt.homeDir);
	const write = (runIdleTimeoutMs: number) => writeFileSync(configFile, JSON.stringify({ appId: "cli_unit", appSecret: "s", runIdleTimeoutMs }));
	try {
		rt.config.runIdleTimeoutMs = 60_000;
		assert.equal(await lifecycle.start(), "started");
		write(120_000);
		assert.equal(await lifecycle.restart(), "started");
		assert.deepEqual(applied, [60_000, 180_000]);
	} finally { await cleanup(); }
});

test("生命周期：TUI 重启预校验配置，失败时原桥继续工作，成功时新配置生效", T, async () => {
	const h = await startHarness({ cron: { enabled: true } });
	try {
		const run = (name: string) => h.pi.commands.get(name)!.handler("", {} as never, []);
		const old = h.config();
		const { configFile } = resolvePaths(h.home);
		writeFileSync(configFile, JSON.stringify({ ...old, progress: { mode: "bad" } }));
		assert.match(String(await run("feishu:restart")), /重启失败.*progress.mode/);
		assert.match(String(await run("feishu:status")), /定时任务: 0 个启用/);
		assert.equal(h.logs.filter((l) => l.event === "bridge started").length, 1);

		writeFileSync(configFile, JSON.stringify({ ...old, cron: { enabled: false }, runIdleTimeoutMs: 120_000 }));
		assert.equal(await run("feishu:restart"), "started");
		assert.doesNotMatch(String(await run("feishu:status")), /定时任务:/);
		assert.equal(h.logs.filter((l) => l.event === "bridge started").length, 2);
	} finally { await h.stop(); }
});

test("生命周期：TUI 重启拒绝在同一运行目录切换应用和域名，同一应用可轮换 Secret", T, async () => {
	const h = await startHarness({});
	try {
		const restart = () => h.pi.commands.get("feishu:restart")!.handler("", {} as never, []);
		const original = h.config();
		const { configFile } = resolvePaths(h.home);
		for (const change of [{ appId: "cli_other" }, { domain: "lark" }]) {
			writeFileSync(configFile, JSON.stringify({ ...original, ...change }));
			assert.match(String(await restart()), /重启失败.*独立的 FEISHU_CHANNEL_HOME/);
			assert.equal(h.logs.filter((line) => line.event === "bridge started").length, 1);
		}
		writeFileSync(configFile, JSON.stringify({ ...original, appSecret: "rotated-secret" }));
		assert.equal(await restart(), "started");
		assert.equal(h.logs.filter((line) => line.event === "bridge started").length, 2);
	} finally { await h.stop(); }
});

test("生命周期：从入口启动后重复启动返回 already；停止后可以再启动，可选能力重新登记不冲突", T, async () => {
	const h = await startHarness({ admins: ["ou_admin"], cron: { enabled: true } });
	try {
		const run = (name: string) => h.pi.commands.get(name)!.handler("", {} as never, []);
		const statusFile = join(h.home, "feishu-channel", "status.json");
		assert.ok(h.logs.findIndex((l) => l.event === "feishu.bridge.features") < h.logs.findIndex((l) => l.event === "bridge started"));
		assert.equal(await run("feishu:start"), "already");
		assert.equal(await run("feishu:stop"), "stopped");
		assert.equal(JSON.parse(readFileSync(statusFile, "utf8")).connState, "disconnected");
		const before = statSync(statusFile).mtimeMs;
		assert.equal(await run("feishu:start"), "started");
		assert.ok(statSync(statusFile).mtimeMs >= before);
		assert.equal(h.logs.filter((l) => l.event === "bridge started").length, 2);
		assert.equal(await run("feishu:restart"), "started");
		assert.match(String(await run("feishu:status")), /定时任务: 0 个启用/);
	} finally { await h.stop(); }
});

test("生命周期：手动重启不会打断待处理任务", T, async () => {
	const h = await startHarness({ allowUsers: ["ou_user"] });
	try {
		await h.message({ sender: "ou_user", chatId: "oc_dm_user", text: "执行任务" });
		await waitUntil(() => h.sessions.prompts[0]);
		const result = await h.pi.commands.get("feishu:restart")!.handler("", {} as never, []);
		assert.match(String(result), /仍有待处理消息/);
		assert.equal(h.logs.filter((line) => line.event === "bridge started").length, 1);
		h.sessions.release();
	} finally { await h.stop(); }
});
