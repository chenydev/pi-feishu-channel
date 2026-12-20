/**
 * 应用归属人 / 应用管理员的识别（runtime/app-admins.ts）：协作者里只有 administrator 算管理员。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FeishuTransport } from "../src/inbound/transport.js";
import { BridgeRuntime } from "../src/runtime/bridge-runtime.js";
import { loadAppAdmins } from "../src/runtime/app-admins.js";
import { DEFAULT_CONFIG } from "../src/types.js";

function setup(responses: Record<string, unknown | Error>) {
	const rt = new BridgeRuntime();
	rt.config = { ...DEFAULT_CONFIG, appId: "cli_test" };
	rt.transport = {
		rawRequest: async ({ url, params }: { url: string; params?: Record<string, unknown> }) => {
			const key = url.endsWith("/collaborators") ? "collaborators" : "app";
			let value = responses[key];
			// 协作者支持多页：传数组时按 page_token 取页（page_token 就是页码字符串）
			if (Array.isArray(value)) value = value[Number(params?.page_token ?? 0)] ?? { data: { collaborators: [] } };
			if (value instanceof Error) throw value;
			return value;
		},
		resolveUserName: async () => undefined,
	} as unknown as FeishuTransport;
	const logs: Array<{ event: string; meta: unknown }> = [];
	const push = (event: string, meta?: unknown) => { logs.push({ event, meta }); };
	return { rt, logs, log: { debug: push, info: push, warn: push, error: push } };
}

const APP = { data: { app: { owner: { owner_id: "ou_owner", type: 2 } } } };

test("应用管理员：协作者里只认 administrator，开发者、运营和角色不明的都不算", async () => {
	const { rt, logs, log } = setup({
		app: APP,
		collaborators: { data: { collaborators: [
			{ type: "administrator", user_id: "ou_owner" },
			{ type: "administrator", user_id: "ou_admin" },
			{ type: "developer", user_id: "ou_dev" },
			{ type: "operator", user_id: "ou_ops" },
			{ user_id: "ou_unknown" },
		] } },
	});
	await loadAppAdmins(rt, log);
	assert.equal(rt.config.appOwnerId, "ou_owner");
	assert.deepEqual(rt.config.appAdminIds, ["ou_admin"], "归属人不重复计入应用管理员");
	assert.deepEqual(rt.config.implicitAdmins, ["ou_owner", "ou_admin"]);
	const hydrated = logs.find((l) => l.event === "feishu.config.app_owner_hydrated")?.meta as Record<string, unknown>;
	assert.deepEqual(hydrated.excludedCollaborators, { developer: 1, operator: 1, unknown: 1 });
	assert.ok(logs.some((l) => l.event === "feishu.config.app_collaborator_type_unknown"));
});

test("应用管理员：协作者接口失败时只认归属人", async () => {
	const { rt, logs, log } = setup({ app: APP, collaborators: new Error("99991672 no permission") });
	await loadAppAdmins(rt, log);
	assert.deepEqual(rt.config.implicitAdmins, ["ou_owner"]);
	assert.ok(logs.some((l) => l.event === "feishu.config.app_collaborators_hydrate_failed"));
});

test("应用管理员：应用信息也查不到时没有隐式管理员，只剩 config.admins", async () => {
	const { rt, logs, log } = setup({ app: new Error("no scope"), collaborators: new Error("no scope") });
	await loadAppAdmins(rt, log);
	assert.deepEqual(rt.config.implicitAdmins, []);
	assert.ok(logs.some((l) => l.event === "feishu.config.app_owner_hydrate_failed"));
});

test("应用管理员：协作者超过一页时继续翻页（第 51 位之后的管理员也要认出来）", async () => {
	const firstPage = Array.from({ length: 50 }, (_, i) => ({ type: "developer", user_id: `ou_dev_${i}` }));
	const { rt, logs, log } = setup({
		app: APP,
		collaborators: [
			{ data: { collaborators: [...firstPage, { type: "administrator", user_id: "ou_page1_admin" }], has_more: true, page_token: "1" } },
			{ data: { collaborators: [{ type: "administrator", user_id: "ou_page2_admin" }], has_more: false } },
		],
	});
	await loadAppAdmins(rt, log);
	assert.deepEqual(rt.config.appAdminIds, ["ou_page1_admin", "ou_page2_admin"], "第二页的管理员也要算");
	assert.deepEqual(rt.config.implicitAdmins, ["ou_owner", "ou_page1_admin", "ou_page2_admin"]);
	const info = logs.find((entry) => entry.event === "feishu.config.app_owner_hydrated")?.meta as { appAdminCount?: number };
	assert.equal(info.appAdminCount, 2);
});

test("刷新：返回新增 / 移除的人；查询失败或返回错误码时保留原来的名单", async () => {
	const responses: Record<string, unknown | Error> = {
		app: APP,
		collaborators: { data: { collaborators: [{ type: "administrator", user_id: "ou_a" }] } },
	};
	const { rt, log } = setup(responses);
	await loadAppAdmins(rt, log);
	assert.deepEqual(rt.config.implicitAdmins, ["ou_owner", "ou_a"]);

	// 后台：换了归属人，加了 ou_b、去掉了 ou_a
	responses.app = { data: { app: { owner: { owner_id: "ou_owner2" } } } };
	responses.collaborators = { data: { collaborators: [{ type: "administrator", user_id: "ou_b" }] } };
	const changed = await loadAppAdmins(rt, log, { keepOnFailure: true });
	assert.equal(changed.ok, true);
	assert.deepEqual(changed.added.sort(), ["ou_b", "ou_owner2"]);
	assert.deepEqual(changed.removed.sort(), ["ou_a", "ou_owner"]);
	assert.equal(rt.config.appOwnerId, "ou_owner2");

	// 接口抛错 / 返回错误码：名单不动
	responses.app = new Error("network");
	assert.equal((await loadAppAdmins(rt, log, { keepOnFailure: true })).ok, false);
	responses.app = { code: 99991672, msg: "no permission" };
	const denied = await loadAppAdmins(rt, log, { keepOnFailure: true });
	assert.equal(denied.ok, false);
	assert.match(denied.error ?? "", /99991672/);
	assert.deepEqual(rt.config.implicitAdmins, ["ou_owner2", "ou_b"]);

	// 只有协作者失败：归属人照常更新，应用管理员保留上次的
	responses.app = APP;
	responses.collaborators = new Error("collab down");
	const partial = await loadAppAdmins(rt, log, { keepOnFailure: true });
	assert.equal(partial.ok, true);
	assert.equal(partial.collaboratorsOk, false);
	assert.deepEqual(rt.config.appAdminIds, ["ou_b"]);
	assert.deepEqual(rt.config.implicitAdmins, ["ou_owner", "ou_b"]);
});

test("启动查询失败仍清空隐式管理员（不沿用旧值）", async () => {
	const { rt, log } = setup({ app: new Error("boom") });
	rt.config.implicitAdmins = ["ou_stale"];
	await loadAppAdmins(rt, log);
	assert.deepEqual(rt.config.implicitAdmins, []);
});

test("/feishu admins：列出三类管理员；refresh 回报变化", async () => {
	const { appAdminsCommand } = await import("../src/commands/handlers/admin.js");
	const responses: Record<string, unknown | Error> = { app: APP, collaborators: { data: { collaborators: [] } } };
	const { rt, log } = setup(responses);
	rt.config.admins = ["ou_cfg"];
	await loadAppAdmins(rt, log);
	const shown = await appAdminsCommand({ rt, log }, [], { prefix: "/feishu admins" });
	assert.match(shown, /应用归属人：ou_owner/);
	assert.match(shown, /应用管理员：无/);
	assert.match(shown, /管理员（config.admins）：ou_cfg/);
	assert.match(shown, /\/feishu admins refresh/);

	responses.collaborators = { data: { collaborators: [{ type: "administrator", user_id: "ou_new" }] } };
	const refreshed = await appAdminsCommand({ rt, log }, ["refresh"], { prefix: "/feishu admins" });
	assert.match(refreshed, /新增：应用管理员 ou_new/);
	assert.match(refreshed, /应用管理员：ou_new/);
	assert.match(await appAdminsCommand({ rt, log }, ["refresh"], { prefix: "/feishu admins" }), /没有变化/);
	assert.match(await appAdminsCommand({ rt, log }, ["bogus"], { prefix: "/feishu admins" }), /用法/);

	rt.transport = undefined;
	assert.match(await appAdminsCommand({ rt, log }, ["refresh"], { prefix: "/feishu:admins" }), /刷新失败：飞书桥未启动/);
});
