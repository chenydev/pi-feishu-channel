import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CardQuotes } from "../src/runtime/card-quotes.js";

test("卡片引用按容量淘汰，撤回删除后重启不可见，损坏文件不阻塞启动", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-quote-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "cards.json");
	let warnings = 0;
	const open = (capacity = 2) => new CardQuotes(file, capacity, () => warnings++);
	const quotes = open();
	quotes.record("a", "chat", "first");
	quotes.record("b", "chat", "second");
	quotes.record("c", "chat", "长".repeat(4000));
	assert.equal(open().get("a"), undefined);
	assert.equal(open().get("c")?.text.length, 2000);
	assert.equal(open(0).get("b"), undefined);
	if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
	quotes.remove("b");
	assert.equal(open().get("b"), undefined);
	assert.equal(warnings, 0);
	writeFileSync(file, "{");
	assert.equal(open().get("c"), undefined);
	assert.equal(warnings, 1);
});
