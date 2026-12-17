import assert from "node:assert/strict";
import { test } from "node:test";
import { extractCardText } from "../src/inbound/card-text.js";

test("卡片解析：按顺序提取消息查询中的标题、正文和备注", () => {
	const text = extractCardText({
		title: "订单异常",
		elements: [
			[{ tag: "text", text: "订单号：EXAMPLE-12" }, { tag: "a", text: "查看报表", href: "https://example.com/path" }],
			[{ tag: "note", elements: [{ tag: "text", text: "系统生成" }] }],
			[{ tag: "button", text: "重试", value: { payload: "hidden" } }],
		],
	});
	assert.equal(text, "订单异常\n订单号：EXAMPLE-12\n查看报表\n系统生成");
});

test("卡片解析：兼容 1.0 字段及 2.0 嵌套列，排除隐藏字段和未知元素", () => {
	const header = { title: { tag: "plain_text", content: "同步结果" } };
	const div = {
		tag: "div",
		fields: [
			{ text: { tag: "lark_md", content: "**状态**：失败" } },
			{ hidden: true, text: { tag: "plain_text", content: "内部说明" } },
		],
	};
	assert.equal(extractCardText({ header, elements: [div] }), "同步结果\n**状态**：失败");
	assert.equal(extractCardText({
		type: "interactive",
		data: { card: { schema: "2.0", header, body: { elements: [
			{ tag: "column_set", columns: [{ tag: "column", elements: [{ tag: "markdown", content: "原因：接口超时" }] }] },
			{ tag: "unknown", elements: [{ tag: "text", text: "内部字段" }] },
			{ tag: "markdown", content: "条件显示", display_condition: "condition" },
		] } } },
	}), "同步结果\n原因：接口超时");
});

test("卡片解析：卡片引用、未渲染模板和恶意隐藏数据没有正文", () => {
	assert.equal(extractCardText({ type: "card", data: { card_id: "card_1" } }), undefined);
	assert.equal(extractCardText({ type: "template", data: { template_variable: { secret: "hidden" } } }), undefined);
	assert.equal(extractCardText({ elements: [{ tag: "button", value: { title: "hidden" } }] }), undefined);
	assert.equal(extractCardText({ elements: [{ tag: "markdown", content: "x".repeat(20_000) }] })?.length, 8_000);
});
