import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SystemMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { compactToolInstructions, createCompactToolInstructions } from "../src/fork/compact-tools.ts";

const tool = (name: string, description: string, parameters: Record<string, unknown> = { type: "object" }) => ({
	name,
	description,
	parameters,
});

describe("compact tool instructions", () => {
	const system = (): SystemMessage => ({
		role: "system",
		content: "",
		sections: {
			rules: "<rules>\n- Use bash for file operations like ls, rg, find\n- Use read to examine files instead of cat or sed.\n- Be concise in your responses\n</rules>",
		},
		toolsAdded: [
			tool("read", "Read a file."),
			tool("bash", "Run a command."),
			tool("edit", "Edit a file.", {
				type: "object",
				properties: {
					edits: {
						type: "array",
						description: "long",
						items: { type: "object", properties: { oldText: { type: "string", description: "long old" } } },
					},
				},
			}),
		] as SystemMessage["toolsAdded"],
		timestamp: 0,
	});

	it("moves a tool's rules into its description and leaves the others in the block", () => {
		const [out] = compactToolInstructions(
			[system() as AgentMessage],
			new Map([["read", ["Use read to examine files instead of cat or sed."]]]),
		) as SystemMessage[];
		expect(out?.sections?.rules).toBe("<rules>\n- Be concise in your responses\n</rules>");
		const tools = out?.toolsAdded ?? [];
		expect(tools.find((t) => t.name === "read")?.description).toBe(
			"Read a file. Use read to examine files instead of cat or sed.",
		);
		expect(tools.find((t) => t.name === "bash")?.description).toBe(
			"Run a command. Use bash for file operations like ls, rg, find.",
		);
	});

	it("gives the long declarations a shorter wording, parameter descriptions included", () => {
		const [out] = compactToolInstructions([system() as AgentMessage], new Map()) as SystemMessage[];
		const edit = out?.toolsAdded?.find((t) => t.name === "edit");
		expect(edit?.description).toMatch(/^Edit one file by exact text replacement/);
		const schema = edit?.parameters as unknown as {
			properties: { edits: { description: string; items: { properties: { oldText: { description: string } } } } };
		};
		expect(schema.properties.edits.description).toBe("Replacements, each matched against the original file");
		expect(schema.properties.edits.items.properties.oldText.description).toBe(
			"Exact text to replace, unique in the file",
		);
	});

	it("keeps moving a tool's rules after its module is turned off, so the first request stays the same", () => {
		const project = createCompactToolInstructions();
		const guidelines = new Map([["read", ["Use read to examine files instead of cat or sed."]]]);
		const first = project([system() as AgentMessage], guidelines);
		// The module that provided read is off: its guidelines are gone, its declaration stays in the history.
		const later = project([system() as AgentMessage], new Map());
		expect(later).toEqual(first);
	});

	it("leaves user and assistant messages alone", () => {
		const user: AgentMessage = { role: "user", content: "hi", timestamp: 0 };
		expect(compactToolInstructions([user], new Map())).toEqual([user]);
	});
});
