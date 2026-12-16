// fork: a cut moved back over metadata (custom entries, model changes) made every manual compaction a split
// turn: the first summary started with "No prior history." and each later one re-appended the previous
// summary verbatim with a new "Turn Context (split turn)" section instead of updating it.
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	type TranscriptContext,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const LONG = "message, long enough to exceed the recent window that compaction keeps on its own";

function lastUserText(context: TranscriptContext): string {
	const users = context.messages.filter((message) => message.role === "user");
	return getMessageText(users[users.length - 1]);
}

/** Scripted summarizer: records each request's prompt and answers with the next text. */
function summarizer(harness: Harness, texts: string[], prompts: string[]): void {
	harness.setResponses(
		texts.map((text) => (context: TranscriptContext) => {
			prompts.push(lastUserText(context));
			return fauxAssistantMessage(text);
		}),
	);
}

function assistantWith(harness: Harness, content: AssistantMessage["content"]): AssistantMessage {
	const model = harness.getModel();
	return {
		...fauxAssistantMessage(""),
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
	};
}

describe("fork: compaction across metadata entries", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("updates the previous summary once instead of stacking split-turn sections", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 10 } },
			models: [{ id: "chat" }, { id: "summarizer" }],
		});
		harnesses.push(harness);
		const chat = harness.getModel("chat");
		const summary = harness.getModel("summarizer");
		if (!chat || !summary) throw new Error("missing faux models");

		const turn = async (text: string) => {
			harness.setResponses([fauxAssistantMessage("ok")]);
			await harness.session.prompt(text);
			// Context-invisible metadata after each turn, as the fork's turn records are.
			harness.sessionManager.appendCustomEntry("probe-turn", { text });
		};
		await turn(`first ${LONG}`);
		await turn(`second ${LONG}`);

		const prompts: string[] = [];
		const summaries: string[] = [];
		for (const label of ["A", "B", "C"]) {
			await harness.session.setModel(summary);
			summarizer(harness, [`Summary ${label}.`], prompts);
			summaries.push((await harness.session.compact()).summary);
			await harness.session.setModel(chat);
			await turn(`next-${label} ${LONG}`);
		}

		expect(summaries).toEqual(["Summary A.", "Summary B.", "Summary C."]);
		expect(prompts).toHaveLength(3);
		expect(prompts[0]).toContain("[User]: first");
		expect(prompts[0]).not.toContain("<previous-summary>");
		// Each later request updates exactly the previous summary and summarizes the turn that was kept last time.
		expect(prompts[1]).toContain("<previous-summary>\nSummary A.\n</previous-summary>");
		expect(prompts[1]).toContain("[User]: second");
		expect(prompts[2]).toContain("<previous-summary>\nSummary B.\n</previous-summary>");
		expect(prompts[2]).toContain("[User]: next-A");
		for (const prompt of prompts) expect(prompt).not.toContain("Summary A.\n\n---");
		expect(summaries.join("\n")).not.toContain("No prior history.");
		expect(summaries.join("\n")).not.toContain("Turn Context (split turn)");
	});

	it("still splits a long turn with the default kept window, across metadata", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sm = harness.sessionManager;
		const now = Date.now();
		const user = (text: string): UserMessage => ({
			role: "user",
			content: [{ type: "text", text }],
			timestamp: now,
		});

		sm.appendMessage(user("earlier request"));
		sm.appendMessage(assistantWith(harness, [{ type: "text", text: "earlier answer" }]));
		sm.appendCustomEntry("probe-turn", {});
		sm.appendMessage(user("long request"));
		const call = fauxToolCall("read", { path: "big.txt" });
		sm.appendMessage(assistantWith(harness, [call]));
		// About 25k estimated tokens: more than the default 20k kept window on its own.
		sm.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			content: [{ type: "text", text: "x".repeat(100_000) }],
			isError: false,
			timestamp: now,
		});
		sm.appendCustomEntry("probe-progress", {});
		sm.appendMessage(assistantWith(harness, [{ type: "text", text: "done reading" }]));
		harness.session.agent.state.messages = sm.buildSessionContext().messages;

		const prompts: string[] = [];
		summarizer(harness, ["History.", "Prefix."], prompts);
		const result = await harness.session.compact();

		expect(result.summary).toBe(
			"History.\n\n---\n\n**Turn Context (split turn):**\n\nPrefix.\n\n<read-files>\nbig.txt\n</read-files>",
		);
		expect(prompts[0]).toContain("[User]: earlier request");
		expect(prompts[0]).not.toContain("long request");
		expect(prompts[1]).toContain("[User]: long request");
		const kept = harness.session.messages.filter((message) => message.role !== "system");
		expect(kept.map((message) => message.role)).toEqual(["compactionSummary", "assistant"]);
	});
});
