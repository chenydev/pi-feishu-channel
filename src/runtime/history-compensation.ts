import type { FeishuInboundMessage } from "../types.js";

export interface HistoryCompensationResult {
	recovered: number;
	errors: number;
	windowTruncated: boolean;
	truncatedChats: number;
}

export async function compensateKnownChats(options: {
	chatIds: Iterable<string>;
	outageStartedAt: number;
	now: number;
	maxWindowMs: number;
	maxPerChat: number;
	/** 每页内部为升序，下一页比当前页更早。 */
	list: (chatId: string, startTime: number, endTime: number, limit: number, token?: string) =>
		Promise<{ messages: FeishuInboundMessage[]; hasMore: boolean; pageToken?: string; skipped?: number }>;
	handle: (message: FeishuInboundMessage) => Promise<void> | Promise<boolean>;
	onSkipped?: (count: number) => void;
	onError?: (chatId: string, error: unknown) => void;
}): Promise<HistoryCompensationResult> {
	const startTime = Math.max(options.outageStartedAt, options.now - options.maxWindowMs);
	let recovered = 0;
	let errors = 0;
	let truncatedChats = 0;
	for (const chatId of options.chatIds) {
		try {
			const limit = Math.max(1, options.maxPerChat);
			const batch: FeishuInboundMessage[] = [];
			const tokens = new Set<string>();
			let token: string | undefined;
			// 旧页取完才按时间正序投递。不持久化飞书翻页游标，重试时以入站持久化记录逐条去重。
			for (let i = 0; i < 3; i++) {
				const page = await options.list(chatId, startTime, options.now, limit, token);
				options.onSkipped?.(page.skipped ?? 0);
				batch.unshift(...page.messages.slice(-limit));
				if (!page.hasMore) break;
				token = page.pageToken;
				if (i === 2 || !token || tokens.has(token)) {
					truncatedChats++;
					break;
				}
				tokens.add(token);
			}
			const seen = new Set<string>();
			for (const message of batch) {
				if (message.chatId !== chatId || seen.has(message.messageId)) {
					options.onSkipped?.(1);
					continue;
				}
				seen.add(message.messageId);
				if (await options.handle(message) !== false) recovered++;
			}
		} catch (error) {
			errors++;
			options.onError?.(chatId, error);
		}
	}
	return { recovered, errors, windowTruncated: options.outageStartedAt < startTime, truncatedChats };
}
