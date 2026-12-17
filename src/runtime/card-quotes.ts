import { readFileSync } from "node:fs";
import { atomicWriteJson } from "./atomic-file.js";

interface CardQuote {
	messageId: string;
	conversationKey: string;
	text: string;
}

/** 仅保存已送达的流式卡片正文片段。读写失败不能使已送达的回答重发。 */
export class CardQuotes {
	private readonly entries = new Map<string, CardQuote>();

	constructor(private file: string, private capacity: number, private warn: () => void) {
		if (!capacity) return;
		try {
			const rows: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (!Array.isArray(rows)) return;
			for (const row of rows.slice(-capacity)) {
				if (row && typeof row.messageId === "string" && typeof row.conversationKey === "string" &&
					typeof row.text === "string" && row.text.length <= 2000) this.entries.set(row.messageId, row);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn();
		}
	}

	get(id: string): CardQuote | undefined {
		return this.entries.get(id);
	}

	record(messageId: string, conversationKey: string, text: string): void {
		if (!this.capacity) return;
		this.entries.delete(messageId);
		this.entries.set(messageId, { messageId, conversationKey, text: text.slice(0, 2000) });
		while (this.entries.size > this.capacity) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
		this.save();
	}

	remove(id: string): void {
		if (this.entries.delete(id)) this.save();
	}

	private save(): void {
		try {
			atomicWriteJson(this.file, [...this.entries.values()]);
		} catch {
			this.warn();
		}
	}
}
