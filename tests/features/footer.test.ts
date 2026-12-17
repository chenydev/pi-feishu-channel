import assert from "node:assert/strict";
import { test } from "node:test";
import type { BridgeConfig } from "../../src/types.js";
import type { Harness } from "../integration/extension-harness.js";
import { ADMIN, T, USER, withHarness } from "./helpers.js";

const DM = "oc_dm_admin";

async function command(h: Harness, sender: string, chatId: string, text: string, expect: RegExp): Promise<void> {
	await h.message({ chatId, sender, text });
	await h.waitForMessage(chatId, expect);
}

test("页脚·关（默认）：不配置时不显示，命令显示全局状态", T, async () => {
	await withHarness({ allowUsers: [USER, ADMIN] }, async (h) => {
		await command(h, USER, "oc_dm_user", "/feishu footer", /全局页脚：关/);
	});
});

test("页脚·开：跨会话生效，兼容 -g，旧 reset 不修改全局值", T, async () => {
	await withHarness({ allowUsers: [USER, ADMIN] }, async (h) => {
		await command(h, ADMIN, DM, "/feishu footer on", /已开启全局页脚/);
		await command(h, USER, "oc_dm_user", "/feishu footer", /全局页脚：开/);
		await command(h, ADMIN, DM, "/feishu footer reset", /用法/);
		assert.deepEqual(h.config().footer, { enabled: true });
		await command(h, ADMIN, DM, "/feishu footer off -g", /已关闭全局页脚/);
		assert.deepEqual(h.config().footer, { enabled: false });
		assert.equal("footerByChat" in h.config(), false);
	});
});

test("页脚·权限：非管理员能查看不能修改，-g 也不行", T, async () => {
	await withHarness({ allowUsers: [USER, ADMIN] }, async (h) => {
		await command(h, USER, "oc_dm_user", "/feishu footer on", /仅管理员或应用归属人可修改页脚设置/);
		await command(h, USER, "oc_dm_user", "/feishu footer on -g", /仅管理员或应用归属人可修改页脚设置/);
		assert.equal((h.config() as Partial<BridgeConfig>).footer, undefined);
	});
});
