// fork: when a request alone exceeded the recent-token window, overflow recovery summarized it with the rest
// and the retry received only the summary: the request it had to answer was gone
// . It is now kept as sent whenever earlier context can be summarized instead.
import { type Context, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

const INSTRUCTION = "reply-with-the-word-amber-7f3";

function textOf(context: Context): string {
	return context.messages
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => ("text" in part ? part.text : "")).join(" "),
		)
		.join("\n");
}

describe("fork: overflow recovery keeps the request it retries", () => {
	let harness: Harness | undefined;
	afterEach(() => harness?.cleanup());

	it("sends the overflowing request once, after the summary of earlier turns", async () => {
		const summarized: string[] = [];
		harness = await createHarness({
			tools: [],
			settings: { compaction: { keepRecentTokens: 10 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => {
						summarized.push(
							...[...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages].map(
								(message) => message.role,
							),
						);
						return {
							compaction: {
								summary: "summary of earlier turns",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		let retried: Context | undefined;
		harness.setResponses([
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long: 213462 tokens" }),
			(context) => {
				retried = context;
				return fauxAssistantMessage("amber");
			},
		]);

		await harness.session.prompt("first question, long enough to fill the recent window on its own");
		await harness.session.prompt(`${INSTRUCTION}: this request alone is longer than the recent window`);

		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({ reason: "overflow", willRetry: true });
		expect(summarized).toEqual(["user", "assistant"]);
		const sent = textOf(retried!);
		expect(sent).toContain("summary of earlier turns");
		expect(sent.split(INSTRUCTION)).toHaveLength(2);
		expect(harness.session.getLastAssistantText()).toBe("amber");
	});
});
