import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import checkpoints from "../../src/fork/checkpoints.ts";
import permissions from "../../src/fork/permissions.ts";
import symbolEdit from "../../src/fork/symbol-edit/index.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

const SOURCE = "export function greet(name: string): string {\n\treturn 'hi ' + name;\n}\n";
const NEW_GREET = "export function greet(name: string): string {\n\treturn 'hello ' + name;\n}";

describe("symbol tools in a session", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		vi.unstubAllEnvs();
	});

	async function sessionIn(mode: "broad" | "safe"): Promise<Harness> {
		const harness = await createHarness({ extensionFactories: [permissions, checkpoints, symbolEdit] });
		harnesses.push(harness);
		const agentDir = join(harness.tempDir, "agent");
		mkdirSync(agentDir);
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		writeFileSync(join(agentDir, "permissions.json"), JSON.stringify({ mode }));
		await harness.session.bindExtensions({ uiContext: createTestUiContext({ confirm: async () => true }) });
		return harness;
	}

	const results = (harness: Harness) =>
		harness.session.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
	const text = (result: ToolResultMessage | undefined) =>
		result?.content.map((part) => (part.type === "text" ? part.text : "")).join(" ") ?? "";

	it("edits a function by name and /undo restores it", async () => {
		const harness = await sessionIn("broad");
		const file = join(harness.tempDir, "greet.ts");
		writeFileSync(file, SOURCE);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("outline", { path: "greet.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(
				[fauxToolCall("edit_symbol", { path: "greet.ts", symbol: "greet", newText: NEW_GREET })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("Done."),
		]);

		await harness.session.prompt("Say hello instead.");
		const [outline, edit] = results(harness);
		expect(text(outline)).toContain("function greet");
		expect(edit?.isError).toBe(false);
		expect(readFileSync(file, "utf8")).toBe(`${NEW_GREET}\n`);

		await harness.session.prompt("/undo");
		expect(readFileSync(file, "utf8")).toBe(SOURCE);
	});

	// Two writes to one file in one message: the second was refused by the file binding, the first one
	// having replaced the file.
	it("two edit calls on one file in one message both apply", async () => {
		const harness = await sessionIn("broad");
		const file = join(harness.tempDir, "greet.ts");
		writeFileSync(file, SOURCE);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("edit", { path: "greet.ts", edits: [{ oldText: "'hi '", newText: "'hello '" }] }),
					fauxToolCall("edit", {
						path: "greet.ts",
						edits: [{ oldText: "name: string)", newText: "who: string)" }],
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done."),
		]);

		await harness.session.prompt("Change it.");
		const [first, second] = results(harness);
		expect(text(first)).not.toContain("after it was allowed");
		expect(text(second)).not.toContain("after it was allowed");
		expect(first?.isError).toBe(false);
		expect(second?.isError).toBe(false);
		expect(readFileSync(file, "utf8")).toBe(
			"export function greet(who: string): string {\n\treturn 'hello ' + name;\n}\n",
		);
	});

	it("two edit_symbol calls on one file in one message both apply", async () => {
		const harness = await sessionIn("broad");
		const file = join(harness.tempDir, "greet.ts");
		writeFileSync(file, `${SOURCE}\nexport function bye(): string {\n\treturn 'bye';\n}\n`);
		const NEW_BYE = "export function bye(): string {\n\treturn 'goodbye';\n}";
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("edit_symbol", { path: "greet.ts", symbol: "greet", newText: NEW_GREET }),
					fauxToolCall("edit_symbol", { path: "greet.ts", symbol: "bye", newText: NEW_BYE }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done."),
		]);

		await harness.session.prompt("Change both.");
		const [first, second] = results(harness);
		expect(text(first)).not.toContain("after it was allowed");
		expect(text(second)).not.toContain("after it was allowed");
		expect(first?.isError).toBe(false);
		expect(second?.isError).toBe(false);
		expect(readFileSync(file, "utf8")).toBe(`${NEW_GREET}\n\n${NEW_BYE}\n`);
	});

	it("is judged as edit in safe mode: outline runs, edit_symbol and insert_symbol are refused", async () => {
		const harness = await sessionIn("safe");
		const file = join(harness.tempDir, "greet.ts");
		writeFileSync(file, SOURCE);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("outline", { path: "greet.ts" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(
				[fauxToolCall("edit_symbol", { path: "greet.ts", symbol: "greet", newText: NEW_GREET })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage([fauxToolCall("insert_symbol", { path: "greet.ts", newText: "export const x = 1;" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Blocked."),
		]);

		await harness.session.prompt("Change it.");
		const [outline, edit, insert] = results(harness);
		expect(outline?.isError).toBe(false);
		expect(edit?.isError).toBe(true);
		expect(text(edit)).toContain("safe");
		expect(insert?.isError).toBe(true);
		expect(readFileSync(file, "utf8")).toBe(SOURCE);
	});
});
