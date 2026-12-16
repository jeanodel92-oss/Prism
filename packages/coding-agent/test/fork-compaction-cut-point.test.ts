// fork: findCutPoint (exported for extensions) moved the cut back over metadata entries and then judged the split
// on that metadata, so a cut at the start of a turn was reported as a split of the previous, complete turn. Same
// defect as the one fixed in findProjectedCutPoint (fork-compaction-metadata-split-turn).
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { findCutPoint } from "../src/core/compaction/index.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";

let counter = 0;
const base = () => ({ id: `e${counter}`, parentId: counter === 0 ? null : `e${counter - 1}`, timestamp: "" });

function message(message: AgentMessage): SessionEntry {
	const entry: SessionEntry = { type: "message", ...base(), message };
	counter++;
	return entry;
}

function user(text: string): SessionEntry {
	return message({ role: "user", content: text, timestamp: 0 });
}

function assistant(text: string): SessionEntry {
	return message({
		role: "assistant",
		content: [{ type: "text", text }],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
		api: "faux",
		provider: "faux",
		model: "faux",
	});
}

function modelChange(): SessionEntry {
	const entry: SessionEntry = { type: "model_change", ...base(), provider: "faux", modelId: "other" };
	counter++;
	return entry;
}

describe("fork: findCutPoint across metadata entries", () => {
	it("does not report a split turn when metadata sits before the kept turn's user message", () => {
		counter = 0;
		const entries = [
			user("first question ".repeat(40)),
			assistant("first answer ".repeat(40)),
			modelChange(),
			user("second question ".repeat(5)),
			assistant("second answer"),
		];
		const result = findCutPoint(entries, 0, entries.length, 10);
		expect(result).toEqual({ firstKeptEntryIndex: 2, turnStartIndex: -1, isSplitTurn: false });
	});

	it("still reports a split turn when the first kept message is an assistant message", () => {
		counter = 0;
		const entries = [
			user("first question ".repeat(40)),
			assistant("first answer ".repeat(40)),
			modelChange(),
			assistant("second answer"),
		];
		const result = findCutPoint(entries, 0, entries.length, 1);
		expect(result).toEqual({ firstKeptEntryIndex: 2, turnStartIndex: 0, isSplitTurn: true });
	});
});
