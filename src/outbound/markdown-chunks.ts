/**
 * 长文安全分片。
 *
 * 必须避免的问题：
 * - 用 `String.slice` 按 UTF-16 码元切分 → 拆开代理对（`'aaa😀bbb'` 切成 `'aaa\ud83d'` + `'\ude00bbb'`，两片都不合法）；
 * - 围栏状态不跨片携带 → 中间片失去 ``` 上下文，`buildMarkdownPostPayload` 渲染出的不是 code_block，代码块语义丢失；
 * - 对 tail 首部做 `replace(/^\n/, "")` 会改变原始内容。
 *
 * 做法（先分块、再分片）：
 *   1. 把文本切成「文本段 / 代码段」两类逻辑块，代码段记录围栏标记与语言；
 *   2. 文本段按行累积成片（保留空行）；
 *   3. 代码段每片自带围栏开合（预留开销后按行分片），语言标记保留；
 *   4. 切分一律走 grapheme 边界（`safeCutIndex`），不拆坏 emoji/组合字符。
 */

const DEFAULT_MAX_CHARS = 16_000;
/** 代码段每片至少留出的正文额度，避免围栏开销把小片切碎。 */
const MIN_CODE_BODY = 32;

const segmenter: Intl.Segmenter | undefined = typeof Intl.Segmenter === "function"
	? new Intl.Segmenter("zh", { granularity: "grapheme" })
	: undefined;

/**
 * 返回不超过 maxChars 个 UTF-16 单元、且落在 grapheme 边界的最长前缀长度。
 * 若首个 grapheme 本身就超过上限（超长 ZWJ 序列），**整体返回它** ——
 * 宁可单片略超限，也不拆坏不可分割的字形。
 */
export function safeCutIndex(text: string, maxChars: number): number {
	if (maxChars <= 0) return 0;
	if (text.length <= maxChars) return text.length;
	if (!segmenter) {
		let cut = maxChars;
		const code = text.charCodeAt(cut - 1);
		if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // 不切开代理对
		return Math.max(cut, 1);
	}
	let consumed = 0;
	let firstSegmentLength = 0;
	for (const { segment } of segmenter.segment(text)) {
		if (firstSegmentLength === 0) firstSegmentLength = segment.length;
		const next = consumed + segment.length;
		if (next > maxChars) break;
		consumed = next;
	}
	if (consumed > 0) return consumed;
	return firstSegmentLength > 0 ? firstSegmentLength : 1;
}

/**
 * 围栏行：``` 或 ~~~（允许缩进、围栏与语言之间带空格、以及任意 info string）。
 *
 * 原来只认 `\w*`，于是 ` ``` ts `（带空格）、` ```c++ `、` ```js title=x ` 这些写法匹配不上：
 * 开围栏当选正文、闭围栏当开围栏，长回答分片时会把正文包成代码块、又在下一片里多出一段围栏。
 */
const FENCE_RE = /^\s*(`{3,}|~{3,})[ \t]*([^`\s]*)(?:[ \t].*)?$/;

export interface MarkdownSegment {
	type: "text" | "code";
	lines: string[];
	/** 代码段的围栏标记（``` 或 ~~~ 或更长）。 */
	marker?: string;
	/** 代码段语言。 */
	language?: string;
	/** 源围栏行（保留缩进、语言参数和行尾 CR）。 */
	openingLine?: string;
	closingLine?: string;
	/** 代码段是否在源文本中闭合（未闭合时保持原样，不凭空补围栏）。 */
	closed?: boolean;
}

/** 按围栏把文本切成文本段与代码段。 */
export function splitMarkdownSegments(text: string): MarkdownSegment[] {
	const segments: MarkdownSegment[] = [];
	let section: MarkdownSegment = { type: "text", lines: [] };
	let fence: { marker: string; language: string } | undefined;

	const flushText = (): void => {
		if (section.lines.length > 0) segments.push(section);
	};

	for (const line of text.split("\n")) {
		const match = line.replace(/\r$/, "").match(FENCE_RE);
		if (!fence && match) {
			flushText();
			fence = { marker: match[1], language: match[2] ?? "" };
			section = { type: "code", lines: [], marker: fence.marker, language: fence.language, openingLine: line, closed: false };
			continue;
		}
		if (fence && match && match[1][0] === fence.marker[0] && match[1].length >= fence.marker.length && /^\s*$/.test(line.slice(line.indexOf(match[1]) + match[1].length))) {
			section.closed = true;
			section.closingLine = line;
			segments.push(section);
			fence = undefined;
			section = { type: "text", lines: [] };
			continue;
		}
		section.lines.push(line);
	}
	if (section.lines.length > 0) segments.push(section);
	else if (section.type === "code" && section.lines.length === 0) segments.push(section);
	return segments;
}

/** 把若干行累积成不超过 limit 的片段（单行超长时走 grapheme 安全硬切）。 */
function splitLines(lines: string[], limit: number): string[] {
	const parts: string[] = [];
	// 换行属于前一行。若只在片内 join，跨页断点的换行及空行就会消失。
	let buffer = "";
	for (let i = 0; i < lines.length; i++) {
		let line = i + 1 < lines.length ? `${lines[i]}\n` : lines[i]!;
		if (buffer && buffer.length + line.length > limit) {
			parts.push(buffer);
			buffer = "";
		}
		while (line.length > limit) {
			const cut = safeCutIndex(line, limit);
			parts.push(line.slice(0, cut));
			line = line.slice(cut);
		}
		buffer += line;
	}
	if (buffer) parts.push(buffer);
	return parts;
}

/**
 * 把 markdown 长文切成可独立渲染的片：
 * 文本段按行分片，代码段每片自带围栏开合与语言标记。
 */
export function chunkMarkdown(text: string, maxChars: number = DEFAULT_MAX_CHARS): string[] {
	if (text.length === 0) return [];
	const limit = Math.max(1, maxChars);
	if (text.length <= limit) return [text];

	const chunks: string[] = [];
	for (const segment of splitMarkdownSegments(text)) {
		if (segment.type === "text") {
			for (const part of splitLines(segment.lines, limit)) {
				if (part.length > 0) chunks.push(part);
			}
			continue;
		}
		const marker = segment.marker ?? "```";
		const language = segment.language ?? "";
		const opener = `${marker}${language}`;
		// 每片的围栏开销：opener + "\n" + 正文 + "\n" + marker
		const overhead = opener.length + marker.length + 2;
		const bodyLimit = Math.max(MIN_CODE_BODY, limit - overhead);
		const parts = splitLines(segment.lines, bodyLimit);
		if (parts.length === 0) {
			chunks.push(segment.closed ? `${opener}\n${marker}` : opener);
			continue;
		}
		for (const part of parts) {
			chunks.push(segment.closed ? `${opener}\n${part}\n${marker}` : `${opener}\n${part}`);
		}
	}
	return chunks.length > 0 ? chunks : [text];
}

/** 续卡按容量合并相邻完整 Markdown 段，仅对超过单卡容量的代码块补围栏。
 * 短代码块用原始围栏，段间换行也保留，未跨页的正文逐字不变。
 */
export function chunkCardMarkdown(text: string, maxChars: number): string[] {
	if (!text) return [];
	const limit = Math.max(1, maxChars);
	if (text.length <= limit) return [text];
	const pages: string[] = [];
	let page = "";
	const append = (part: string): void => {
		if (!part) return;
		if (page && page.length + part.length > limit) {
			pages.push(page);
			page = "";
		}
		page += part;
	};
	const segments = splitMarkdownSegments(text);
	for (const [index, segment] of segments.entries()) {
		const separator = index < segments.length - 1 ? "\n" : "";
		if (segment.type === "text") {
			const lines = separator ? [...segment.lines, ""] : segment.lines;
			for (const part of splitLines(lines, limit)) append(part);
			continue;
		}
		const opener = segment.openingLine!;
		const closer = segment.closingLine;
		const original = [opener, ...segment.lines, ...(closer === undefined ? [] : [closer])].join("\n") + separator;
		if (original.length <= limit) {
			append(original);
		} else {
			const closingFence = closer ?? segment.marker!;
			const bodyLimit = limit - opener.length - closingFence.length - 2 - separator.length;
			// 异常长的围栏或属性若每页重复，可能把几 KB 正文放大成数千页。
			// 围栏开销超过半页时按源文本切分，优先保留原文和页长上限。
			if (bodyLimit < limit / 2) {
				for (const part of splitLines(original.split("\n"), limit)) append(part);
				continue;
			}
			const pieces = splitLines(segment.lines, bodyLimit);
			for (const [pieceIndex, body] of pieces.entries()) {
				if (pieceIndex > 0 && page) {
					pages.push(page);
					page = "";
				}
				const closed = closer !== undefined || pieceIndex < pieces.length - 1;
				const suffix = pieceIndex === pieces.length - 1 ? separator : "";
				append(`${opener}\n${body}${closed ? `\n${closingFence}` : ""}${suffix}`);
			}
		}
	}
	if (page) pages.push(page);
	return pages;
}
