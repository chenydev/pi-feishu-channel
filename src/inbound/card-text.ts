/** 从消息查询返回的卡片摘要及 1.0/2.0 卡片正文提取可见文字。 */
const MAX_CARD_CHARS = 8_000;
const MAX_CARD_NODES = 512;

export const UNREADABLE_CARD_TEXT = "[卡片正文不可用]";

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

/** 不解析模板变量、回调载荷或无法判断显示条件的元素。 */
function visible(element: Record<string, unknown>): boolean {
	return element.hidden !== true && element.visible !== false && element.display !== false
		&& element.display_condition === undefined;
}

function displayText(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	const node = record(value);
	if (!node || !visible(node)) return undefined;
	if (node.tag !== "plain_text" && node.tag !== "lark_md" && node.tag !== "text") return undefined;
	return typeof node.content === "string" ? node.content : typeof node.text === "string" ? node.text : undefined;
}

function localizedElements(value: unknown): unknown[] | undefined {
	const localized = record(value);
	if (!localized) return undefined;
	return [localized.zh_cn, localized.en_us, ...Object.values(localized)].find(Array.isArray);
}

export function extractCardText(input: unknown): string | undefined {
	const envelope = record(input);
	if (!envelope) return undefined;
	const data = record(envelope.data);
	const card = record(envelope.card) ?? record(data?.card) ?? envelope;
	if (!visible(card)) return undefined;
	const header = record(card.header);
	const body = record(card.body);
	const parts: string[] = [];
	let remaining = MAX_CARD_CHARS;
	let nodes = MAX_CARD_NODES;

	function append(value: unknown): void {
		if (!remaining) return;
		const text = displayText(value)?.slice(0, remaining).trim();
		if (!text) return;
		parts.push(text);
		remaining = Math.max(0, remaining - text.length - 1);
	}

	function visit(value: unknown, depth: number): void {
		if (depth > 12 || nodes <= 0 || remaining <= 0) return;
		nodes--;
		if (Array.isArray(value)) {
			if (depth === 12) return;
			for (const child of value) {
				if (nodes <= 0 || remaining <= 0) break;
				visit(child, depth + 1);
			}
			return;
		}
		const element = record(value);
		if (!element || !visible(element)) return;

		switch (element.tag) {
			case "markdown":
				append(element.content);
				break;
			case "text":
			case "a":
			case "plain_text":
			case "lark_md":
				append(element.text ?? element.content);
				break;
			case "div":
				append(element.text);
				if (Array.isArray(element.fields)) {
					for (const field of element.fields) {
						if (nodes <= 0 || remaining <= 0) break;
						nodes--;
						const item = record(field);
						if (item && visible(item)) append(item.text);
					}
				}
				break;
			case "note":
			case "column":
			case "form":
			case "collapsible_panel":
				visit(element.elements, depth + 1);
				break;
			case "column_set":
				visit(element.columns, depth + 1);
				break;
		}
	}

	append(card.title);
	if (header && visible(header)) {
		append(header.title);
		append(header.subtitle);
	}
	visit(card.elements ?? localizedElements(card.i18n_elements), 0);
	if (body && visible(body)) visit(body.elements ?? localizedElements(body.i18n_elements), 0);
	return parts.length ? parts.join("\n") : undefined;
}
