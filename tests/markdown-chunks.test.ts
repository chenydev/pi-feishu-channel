/**
 * 长文分片（回归）：
 * - 只在 grapheme 边界切分：emoji 代理对/ZWJ 序列/组合字符不被拆开，重组等于原文；
 * - 围栏状态跨片携带：每片自带闭合与重开，中间片仍是 code_block；
 * - 保留缩进、空行与内容语义（不 trim）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkCardMarkdown, chunkMarkdown, safeCutIndex, splitMarkdownSegments } from "../src/outbound/markdown-chunks.js";
import { buildMarkdownPostPayload, prepareCardPages, truncateMessage } from "../src/outbound/sender.js";

function postRows(payload: string | undefined): Array<{ tag: string; text: string }> {
	if (!payload) return [];
	const parsed = JSON.parse(payload) as { zh_cn: { content: Array<Array<{ tag: string; text: string }>> } };
	return parsed.zh_cn.content.map((row) => row[0]);
}

/** 代码块 = 单独一行 md 元素，以带语言的开围栏开头、闭围栏结尾。 */
function codeRows(payload: string | undefined): Array<{ tag: string; text: string }> {
	return postRows(payload).filter((row) => row.tag === "md" && /^\s*```/.test(row.text) && /```\s*$/.test(row.text));
}

test("长文切分：emoji 代理对不被拆开，重组等于原文", () => {
	const text = "aaa😀bbb";
	const chunks = truncateMessage(text, 4);
	assert.ok(chunks.length >= 2, "应确实发生分片");
	for (const chunk of chunks) {
		assert.ok((chunk as string & { isWellFormed?: () => boolean }).isWellFormed?.() ?? true, `分片必须合法：${JSON.stringify(chunk)}`);
		assert.ok(chunk.length <= 4, `分片长度不得超过上限：${JSON.stringify(chunk)}`);
	}
	assert.equal(chunks.join(""), text, "重组必须等于原文");
	// 修复前：['aaa\ud83d', '\ude00bbb']，两片都不是合法字符串
	assert.deepEqual(chunks, ["aaa", "😀bb", "b"]);
});

test("长文切分：ZWJ 家庭 emoji 与组合字符按 grapheme 切分", () => {
	const family = "👨‍👩‍👧‍👦";
	const text = `x${family}y${family}z`;
	const chunks = chunkMarkdown(text, 3);
	const joined = chunks.join("");
	assert.equal(joined.replace(/\n/g, ""), text, "不得丢字符（允许换行插入）");
	for (const chunk of chunks) {
		const withoutFamily = chunk.replaceAll(family, "");
		assert.ok(!withoutFamily.includes("\u200d"), `不得留下半个 ZWJ 序列：${JSON.stringify(chunk)}`);
		assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), "不得以孤立高代理结尾");
	}

	// é 组合形式：基字符 + 组合附加符不可拆
	const composed = "e\u0301";
	const chunks2 = chunkMarkdown(`ab${composed}cd`, 3);
	const all = chunks2.join("");
	assert.equal(all.replace(/\n/g, ""), `ab${composed}cd`);
	assert.ok(!chunks2.some((chunk) => chunk.startsWith("\u0301")), "组合附加符不得成为片首孤立字符");
});

test("长文切分：代码围栏跨片保留，每片都能渲染成 code_block", () => {
	const body = Array.from({ length: 40 }, (_, i) => `const value${i} = ${i};`).join("\n");
	const code = `\`\`\`js\n${body}\n\`\`\``;
	const chunks = chunkMarkdown(code, 200);
	assert.ok(chunks.length >= 2, `应确实分片，实际 ${chunks.length}`);

	for (const [index, chunk] of chunks.entries()) {
		const rows = codeRows(buildMarkdownPostPayload(chunk));
		assert.equal(rows.length, 1, `第 ${index + 1} 片必须保留完整的代码块（单独一行 md 元素）`);
	}
	// 语言标记每片保留
	for (const chunk of chunks) assert.ok(chunk.startsWith("```js\n"), `每片必须带原语言标记：${JSON.stringify(chunk.slice(0, 12))}`);
	// 代码行不丢
	const joined = chunks.join("\n");
	for (let i = 0; i < 40; i += 1) assert.ok(joined.includes(`const value${i} = ${i};`), `第 ${i} 行不得丢失`);
});

test("长文切分：围栏重开时保留语言标记", () => {
	const body = Array.from({ length: 20 }, (_, i) => `line-${i}`).join("\n");
	const chunks = chunkMarkdown(`\`\`\`python\n${body}\n\`\`\``, 60);
	assert.ok(chunks.length >= 2);
	for (const chunk of chunks.slice(1)) {
		assert.ok(chunk.startsWith("```python\n"), `重开的围栏必须带语言：${JSON.stringify(chunk.slice(0, 20))}`);
	}
	const [row] = codeRows(buildMarkdownPostPayload(chunks[chunks.length - 1]));
	assert.ok(row?.text.startsWith("```python\n"), "渲染出的代码块带语言标记");
});

test("长文切分：保留缩进与空行", () => {
	const text = [
		"def f():",
		"    if x:",
		"        return 1",
		"",
		"    return 0",
	].join("\n");
	const chunks = chunkMarkdown(text, 25);
	assert.ok(chunks.length >= 2);
	const joined = chunks.join("\n");
	assert.ok(joined.includes("        return 1"), "深层缩进必须保留");
	assert.ok(joined.includes("\n\n"), "空行必须保留");
});

test("长文切分：超长单行也能安全切分且每片不超限", () => {
	const limit = 50;
	const long = "字".repeat(400) + "😀".repeat(50);
	const chunks = chunkMarkdown(long, limit);
	assert.ok(chunks.length > 1);
	for (const chunk of chunks) {
		assert.ok(chunk.length <= limit, `分片长度必须 ≤ ${limit}，实际 ${chunk.length}`);
	}
	const rejoined = chunks.join("");
	assert.equal(rejoined, long, "无换行长文必须无损重组");
});

test("长文切分：CRLF 与连续空行语义保持", () => {
	const text = ["第一行\r", "第二行\r", "", "第四行"].join("\n");
	const chunks = chunkMarkdown(text, 12);
	const joined = chunks.join("\n");
	assert.equal(joined.replace(/\n+/g, "\n"), text.replace(/\n+/g, "\n"), "内容行必须完整保留（允许在片边界多一个换行）");
	assert.ok(joined.includes("第一行\r"), "CR 必须原样保留");
});

test("长文切分：短文本原样返回单片", () => {
	const text = "短消息 **bold** `code`";
	assert.deepEqual(chunkMarkdown(text, 1000), [text]);
	assert.deepEqual(chunkMarkdown("", 1000), []);
});

test("续卡：100 个短代码块按卡片容量合并为 2 页，原文逐字保留", () => {
	const text = (`说明${"文".repeat(70)}\n\`\`\`js\nx()\n\`\`\`\n`).repeat(100).trim();
	assert.equal(text.length, 8699);
	const prepared = prepareCardPages("oc_chat", text, {}, {
		cardId: "card", messageId: "om_first", sequence: 1, maxChars: 8000,
	}, "oc_chat");
	assert.equal(prepared.length, 2);
	const pages = prepared.map((request) => request.page!.body);
	assert.equal(pages.join(""), text);
	for (const page of pages) {
		assert.ok(page.length <= 8000);
		assert.ok(splitMarkdownSegments(page).filter((segment) => segment.type === "code").every((segment) => segment.closed));
	}
});

test("续卡：完整围栏保留原始空白和属性，嵌套的短围栏不误认为闭合", () => {
	const text = ("前文\r\n\r\n    ````js title=x\r\n```ts\r\ncode\r\n```\r\n    ````\r\n\r\n后文\n").repeat(30);
	const pages = chunkCardMarkdown(text, 200);
	assert.equal(pages.join(""), text);
	assert.ok(pages.every((page) => page.length <= 200));
	const code = pages.flatMap(splitMarkdownSegments).filter((segment) => segment.type === "code");
	assert.equal(code.length, 30);
	assert.ok(code.every((segment) => segment.closed && segment.marker === "````"));
});

test("续卡：超长代码按原文重组并保留完整围栏、CRLF、emoji", () => {
	const body = ("const value = '👩‍💻';\r\n\r\n").repeat(30);
	const opening = "``` ts title=x\r\n";
	const closing = "\n```";
	const pages = chunkCardMarkdown(opening + body + closing, 150);
	assert.ok(pages.length > 1);
	assert.ok(pages.every((page) => page.length <= 150 && page.startsWith(opening) && page.endsWith(closing)));
	assert.equal(pages.map((page) => page.slice(opening.length, -closing.length)).join(""), body);
});

test("长文切分：safeCutIndex 落在 grapheme 边界且至少推进一个 code point", () => {
	assert.equal(safeCutIndex("abc", 10), 3);
	assert.equal(safeCutIndex("😀😀", 1), 2, "代理对至少整体给出");
	assert.ok(safeCutIndex("👨‍👩‍👧‍👦x", 1) >= 1, "超长 ZWJ 序列也必须推进");
	const text = "ab😀cd";
	const cut = safeCutIndex(text, 3);
	assert.equal(text.slice(0, cut), "ab", "不得切出半个代理对");
});

test("分片：围栏带空格或非 \\w 语言标记时仍然按代码块处理", () => {
	const cases = [
		["``` ts", "```", "ts"],
		["```c++", "```", "c++"],
		["```js title=x", "```", "js"],
		["~~~objective-c", "~~~", "objective-c"],
	] as const;
	for (const [opener, closer, language] of cases) {
		// 分段：这几种写法原来匹配不上围栏，开围栏被当成正文、闭围栏被当成开围栏
		const segments = splitMarkdownSegments(`${opener}\nconst a = 1;\n${closer}\n\nafter`);
		assert.equal(segments[0]?.type, "code", `${opener} 应识别为代码段`);
		assert.equal(segments[0]?.language, language, `${opener} 语言标记`);
		assert.equal(segments[0]?.closed, true, `${opener} 应识别出闭合`);
		assert.deepEqual(segments[1]?.lines, ["", "after"], `${opener} 之后的正文不能被并进代码段`);

		// 分片：长代码块每片自带开闭围栏，正文不会掉进围栏里
		const body = Array.from({ length: 40 }, (_, i) => `const value${i} = ${i};`).join("\n");
		const chunks = chunkMarkdown(`${opener}\n${body}\n${closer}\n\n结尾正文`, 200);
		assert.ok(chunks.length >= 2, `${opener} 应被切分`);
		for (const chunk of chunks) {
			if (chunk.includes("结尾正文")) continue;
			assert.match(chunk, /^(?:```|~~~)/, `${opener}: 分片必须自带开围栏`);
		}
	}
});

test("续卡：超长围栏属性不会按每个字符重复整行", () => {
	const text = `\`\`\`ts title=${"a".repeat(7999)}\n${"b".repeat(8000)}\n\`\`\``;
	const pages = chunkCardMarkdown(text, 8000);
	assert.equal(pages.join(""), text);
	assert.ok(pages.length <= 4);
	assert.ok(pages.every((page) => page.length <= 8000));
});
