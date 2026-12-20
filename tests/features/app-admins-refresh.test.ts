/**
 * 可选能力·管理员名单定时刷新（appAdmins.refreshMinutes > 0）：开、关两种配置。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { appAdminsRefreshFeature, refreshIntervalMs } from "../../src/features/app-admins-refresh.js";
import type { FeishuTransport } from "../../src/inbound/transport.js";
import { featureHostFor } from "./helpers.js";

/** 假的开放平台：归属人固定，协作者按 `admins` 现读。 */
function fakeTransport(state: { admins: string[]; calls: number }): FeishuTransport {
	return {
		rawRequest: async ({ url }: { url: string }) => {
			state.calls += 1;
			if (url.endsWith("/collaborators")) return { data: { collaborators: state.admins.map((id) => ({ type: "administrator", user_id: id })) } };
			return { data: { app: { owner: { owner_id: "ou_owner" } } } };
		},
		resolveUserName: async () => undefined,
	} as unknown as FeishuTransport;
}

test("间隔：最小 10 分钟", () => {
	assert.equal(refreshIntervalMs(1), 10 * 60_000);
	assert.equal(refreshIntervalMs(30), 30 * 60_000);
});

test("管理员名单定时刷新·关：不装配，不查询", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const { host, rt } = await featureHostFor([appAdminsRefreshFeature], {});
	const state = { admins: ["ou_a"], calls: 0 };
	rt.transport = fakeTransport(state);
	await host.start();
	assert.deepEqual(host.names(), []);
	t.mock.timers.tick(24 * 60 * 60_000);
	assert.equal(state.calls, 0);
	await host.stop();
});

test("管理员名单定时刷新·开：到点重新查询，后台新增的管理员生效；停止后不再查", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const { host, rt, logs } = await featureHostFor([appAdminsRefreshFeature], { appAdmins: { refreshMinutes: 15 } });
	const state = { admins: ["ou_a"], calls: 0 };
	rt.transport = fakeTransport(state);
	rt.config.appOwnerId = "ou_owner";
	rt.config.appAdminIds = ["ou_a"];
	rt.config.implicitAdmins = ["ou_owner", "ou_a"];
	await host.start();
	assert.deepEqual(host.names(), ["appAdminsRefresh"]);
	assert.equal(state.calls, 0, "启动那一次由入口做，start 不立即查");

	state.admins = ["ou_a", "ou_b"];
	t.mock.timers.tick(14 * 60_000);
	assert.equal(state.calls, 0);
	t.mock.timers.tick(60_000);
	for (let i = 0; i < 5 && !rt.config.implicitAdmins?.includes("ou_b"); i += 1) await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(rt.config.implicitAdmins, ["ou_owner", "ou_a", "ou_b"]);
	assert.ok(logs.includes("feishu.config.app_admins_refreshed"));

	await host.stop();
	const calls = state.calls;
	t.mock.timers.tick(60 * 60_000);
	assert.equal(state.calls, calls);
});
