/**
 * 未放行的群找人放行（核心行为，不依赖「开通申请」能力）：
 * 审批人在群里（含拉机器人进群的人自己）就在群里弹放行卡，都不在才私聊，并在群里告知发给了谁。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { startHarness, waitUntil, type Harness } from "./integration/extension-harness.js";
import { ADMIN, BASE, T, USER } from "./features/helpers.js";

const BLOCKED = "oc_blocked";

async function withMembers(config: Record<string, unknown>, chatMembers: string[], body: (h: Harness) => Promise<void>): Promise<void> {
	const h = await startHarness({ ...BASE, ...config }, { chatMembers });
	try { await body(h); } finally { await h.stop(); }
}

const botAdded = (operator: string) => ({ chat_id: BLOCKED, name: "项目群", operator_id: { open_id: operator } });

test("审批人把机器人拉进群：放行卡发在群里 @ 他，不私聊；点一下即放行", T, async () => {
	await withMembers({ onboarding: { accessApprovers: "all" } }, [], async (h) => {
		await h.event("im.chat.member.bot.added_v1", botAdded(ADMIN));
		const card = await h.waitForMessage(BLOCKED, /"op":"chat.allow"/);
		assert.match(card.content, new RegExp(`<at id=${ADMIN}></at> 把我拉进了本群`));
		assert.equal(h.sent(ADMIN).length, 0, "不再私聊拉群的人");
		const [allow] = h.buttonValues((v) => v.op === "chat.allow");
		assert.equal(allow.value.requester, undefined, "放行人就是拉群的人，回告里不再 @ 一遍");
		await h.click({ messageId: allow.messageId, chatId: allow.chatId, operator: ADMIN, value: allow.value });
		assert.ok((h.config().allowChats as string[]).includes(BLOCKED));
	});
});

test("普通成员拉群、群里有审批人：在群里 @ 群内审批人，普通成员点不动", T, async () => {
	await withMembers({ onboarding: { accessApprovers: "all" } }, [USER, ADMIN], async (h) => {
		await h.event("im.chat.member.bot.added_v1", botAdded(USER));
		const card = await h.waitForMessage(BLOCKED, /"op":"chat.allow"/);
		assert.match(card.content, new RegExp(`请 管理员 <at id=${ADMIN}></at> 审批`));
		assert.equal(h.sent(ADMIN).length, 0);
		const [allow] = h.buttonValues((v) => v.op === "chat.allow");
		assert.equal(allow.value.requester, USER);
		const refused = await h.click({ messageId: allow.messageId, chatId: allow.chatId, operator: USER, value: allow.value }) as { toast?: { type?: string } };
		assert.equal(refused?.toast?.type, "warning");
		assert.ok(!(h.config().allowChats as string[]).includes(BLOCKED));
	});
});

test("群里没有审批人：私聊审批人，并在群里告诉拉群的人发给了谁", T, async () => {
	await withMembers({ onboarding: { accessApprovers: "all" } }, [USER], async (h) => {
		await h.event("im.chat.member.bot.added_v1", botAdded(USER));
		await h.waitForMessage(ADMIN, /"op":"chat.allow"/);
		const notice = await h.waitForMessage(BLOCKED, /已把开通申请私聊发给/);
		assert.match(notice.content, new RegExp(`<at id=${USER}></at>`));
		assert.equal(h.buttonValues((v) => v.op === "chat.allow").filter((b) => b.chatId === BLOCKED).length, 0, "群里只有告知，没有放行按钮");
	});
});

test("默认审批人是归属人 + 应用管理员：只配了 admins 时没人能批，只记日志", T, async () => {
	await withMembers({}, [ADMIN], async (h) => {
		await h.event("im.chat.member.bot.added_v1", botAdded(ADMIN));
		await waitUntil(() => h.hasLog("feishu.onboarding.no_approver"), 3_000, "no_approver");
		assert.equal(h.sent(BLOCKED).length + h.sent(ADMIN).length, 0);
	});
});

test("notifyAdmins=false：拉进未放行的群什么都不发", T, async () => {
	await withMembers({ onboarding: { accessApprovers: "all", notifyAdmins: false } }, [ADMIN], async (h) => {
		await h.event("im.chat.member.bot.added_v1", botAdded(ADMIN));
		assert.equal(h.sent().length, 0);
		assert.ok(!h.hasLog("feishu.onboarding.allow_prompt"));
	});
});
