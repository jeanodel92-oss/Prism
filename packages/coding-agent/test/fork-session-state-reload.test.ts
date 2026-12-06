// fork: a /reload during a turn ran the session-state card's
// session_start check while a tool was still running. That call had no result yet, so the turn read as interrupted:
// the card « Last turn: interrupted » showed over a working session and stayed until the next prompt.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import sessionStateExtension from "../src/fork/session-state.ts";
import { createHarness, createTestUiContext, type Harness } from "./suite/harness.ts";

describe("fork: session state card during a turn", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	it("is not shown by a reload while a tool is running", async () => {
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let running = false;
		const harness = await createHarness({
			extensionFactories: [
				{ name: "session-state", factory: sessionStateExtension },
				{
					name: "wait-tool",
					factory: (pi) =>
						pi.registerTool({
							name: "wait_tool",
							label: "Wait",
							description: "Waits until the test releases it",
							parameters: Type.Object({}),
							execute: async () => {
								running = true;
								await released;
								return { content: [{ type: "text", text: "done" }], details: undefined };
							},
						}),
				},
			],
		});
		harnesses.push(harness);
		const widgets: string[] = [];
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({
				setWidget: (key: string, content: unknown) => {
					if (key === "session-state" && content !== undefined) widgets.push(key);
				},
			}),
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait_tool", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("finished"),
		]);
		const turn = harness.session.prompt("wait");
		await vi.waitFor(() => expect(running).toBe(true));

		await harness.session.reload();
		expect(widgets).toEqual([]);

		release();
		await turn;
		expect(widgets).toEqual([]);
	}, 30_000);
});
