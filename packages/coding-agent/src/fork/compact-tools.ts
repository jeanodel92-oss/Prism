/**
 * fork: tool instructions where the tool is, and shorter.
 *
 * With the `compactToolInstructions` setting on (the default), each request is projected so that:
 * - a rule of the system prompt's <rules> block that concerns one tool (its prompt guidelines) moves into that tool's
 *   description, and leaves the block;
 * - the longest tool declarations (ask_user_question, show_ui, propose_scope, edit...) get a shorter wording of the
 *   same instructions, their rules included.
 * The transcript keeps the full declarations; only the request changes. Plan and goal tools are left as they are.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Tool } from "@earendil-works/pi-ai";
import { readGlobalSetting, saveGlobalSetting } from "./global-settings.ts";

/** A shorter wording: the description (rules included) and the parameter descriptions, by dotted path. */
interface CompactWording {
	description: string;
	parameters?: Record<string, string>;
}

const COMPACT: Record<string, CompactWording> = {
	edit: {
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match the original file exactly and only once, kept small but unique. Put all changes to one file in one call; edits must not overlap, so merge nearby changes into one.",
		parameters: {
			edits: "Replacements, each matched against the original file",
			"edits.oldText": "Exact text to replace, unique in the file",
			"edits.newText": "Replacement text",
		},
	},
	ask_user_question: {
		description:
			'Ask the user 1-4 multiple-choice questions when the request is ambiguous and you cannot go on without their decision. Put all questions in one call. Each question has 2-4 options, each a short label (1-5 words) with a description of what it means; the user can always type their own answer, so never add "Other" or "Type something." options. Put a recommended option first and add "(Recommended)" to its label. multiSelect: true when several answers can apply. options[].preview (single-select only) shows markdown, such as a mockup or code, beside the options.',
		parameters: {
			questions: "1-4 questions",
			"questions.question": "The full question",
			"questions.header": 'Very short tag shown with the question, e.g. "Library"',
			"questions.options": "2-4 distinct choices",
			"questions.options.label": "Option text, 1-5 words",
			"questions.options.description": "What choosing it means",
			"questions.options.preview": "Optional markdown shown beside the options",
			"questions.multiSelect": "Allow several answers",
		},
	},
	show_ui: {
		description:
			"Show the user tables, lists, key facts, bar or line charts, clickable choices or a short form, for data that reads better that way; keep prose and code in your reply. Strings are plain text. After a choices or form block, end your turn: the answer comes as the user's next message. Blocks: table {columns, rows}; list {items, ordered}; facts {items: [{label, value}]}; chart {kind: bar|line, labels, series: [{name, values}], unit}; choices {options: [label or {label, reply}]}; form {fields: [{label, kind: text|number|select|toggle, options, required}], submit}.",
	},
	propose_scope: {
		description:
			"Ask the user once to approve what a task needs, so it then runs without a question per step, even while they are away: operations in plain words, each with its command prefixes, written files and hosts, and a duration. Use it before builds, test runs, refactors, installs or network work that would ask several times; not for one or two commands, and not in safe mode, where it is refused. Call it alone and wait for the answer. Dangerous commands (sudo, rm -rf) still ask. After a refusal outside the scope, do not retry it or a variant; finish without it and say what is left.",
	},
	propose_scheduled_task: {
		description:
			"Propose a task the user's computer runs later, unattended (a systemd user timer, in this folder); the user sees what it may do and creates it or not. Only when the user asks for something to run later or regularly, and asking for the least it needs. If the user declines, do not propose it again unless asked. Interactive terminal only.",
	},
};

/** Rules buildRules writes for the shell tools when no file tool is active (system-prompt.ts). */
const GENERATED_RULES: Record<string, string[]> = {
	"Use bash for file operations like ls, rg, find": ["bash"],
	"Use PowerShell for file operations like listing, searching, and finding files": ["powershell"],
	"Use bash or PowerShell for file operations like listing, searching, and finding files": ["bash", "powershell"],
};

export const COMPACT_TOOLS_SETTING = "compactToolInstructions";

let enabled: boolean | undefined;

/**
 * The `compactToolInstructions` setting of the global settings.json,
 * read once per process; `/settings` changes it through setCompactToolInstructions.
 */
export function compactToolInstructionsEnabled(): boolean {
	enabled ??= readGlobalSetting(COMPACT_TOOLS_SETTING) !== false;
	return enabled;
}

/** Saves the setting (only `false` is written; on is the default) and applies it from the next request. */
export function setCompactToolInstructions(on: boolean): void {
	saveGlobalSetting([COMPACT_TOOLS_SETTING], on ? undefined : false);
	enabled = on;
}

/** Tests only: forces the setting for this process without writing settings.json; undefined reads it again. */
export function overrideCompactToolInstructions(on: boolean | undefined): void {
	enabled = on;
}

type Schema = Record<string, unknown>;

/** A copy of `schema` with the description at `path` (property names, arrays crossed) replaced. */
function withDescription(schema: Schema, path: string[], text: string): Schema {
	if (path.length === 0) return { ...schema, description: text };
	const [head, ...rest] = path as [string, ...string[]];
	if (schema.type === "array" && typeof schema.items === "object" && schema.items !== null) {
		return { ...schema, items: withDescription(schema.items as Schema, path, text) };
	}
	const properties = schema.properties as Record<string, Schema> | undefined;
	const child = properties?.[head];
	if (!properties || !child) return schema;
	return { ...schema, properties: { ...properties, [head]: withDescription(child, rest, text) } };
}

function compactTool(tool: Tool, rules: string[]): Tool {
	const wording = Object.hasOwn(COMPACT, tool.name) ? COMPACT[tool.name] : undefined;
	if (!wording) {
		if (rules.length === 0) return tool;
		const description = [tool.description.trim(), ...rules].map((s) => (/[.!?:]$/.test(s) ? s : `${s}.`)).join(" ");
		return { ...tool, description };
	}
	let parameters = tool.parameters as unknown as Schema;
	for (const [path, text] of Object.entries(wording.parameters ?? {})) {
		parameters = withDescription(parameters, path.split("."), text);
	}
	return { ...tool, description: wording.description, parameters: parameters as unknown as Tool["parameters"] };
}

/** The rules of `section` that belong to one tool, by tool, and the section without them. */
function splitRules(section: string, guidelines: ReadonlyMap<string, readonly string[]>) {
	const owners = new Map<string, string[]>();
	for (const [tool, rules] of guidelines) {
		for (const rule of rules) owners.set(rule.trim(), [...(owners.get(rule.trim()) ?? []), tool]);
	}
	for (const [rule, tools] of Object.entries(GENERATED_RULES))
		owners.set(rule, [...(owners.get(rule) ?? []), ...tools]);
	const byTool = new Map<string, string[]>();
	const kept = section.split("\n").filter((line) => {
		const rule = line.startsWith("- ") ? line.slice(2).trim() : undefined;
		const tools = rule === undefined ? undefined : owners.get(rule);
		if (!tools || rule === undefined) return true;
		for (const tool of tools) byTool.set(tool, [...(byTool.get(tool) ?? []), rule]);
		return false;
	});
	return { section: kept.join("\n"), byTool };
}

/**
 * A projection for one session that remembers every tool's rules it has seen. A module turned off mid-session takes
 * its tool's guidelines with it, but the leading system message sent before still holds that tool and its rules: the
 * rules must keep moving the same way, or that message changes and the provider's prompt cache is lost from the
 * start of the conversation.
 */
export function createCompactToolInstructions(): (
	messages: AgentMessage[],
	guidelines: ReadonlyMap<string, readonly string[]>,
) => AgentMessage[] {
	const known = new Map<string, string[]>();
	return (messages, guidelines) => {
		for (const [tool, rules] of guidelines) {
			const list = known.get(tool) ?? [];
			for (const rule of rules) if (!list.includes(rule)) list.push(rule);
			known.set(tool, list);
		}
		return compactToolInstructions(messages, known);
	};
}

/**
 * The request's messages with tool rules moved into the tool declarations and the long declarations shortened.
 * `guidelines`: each tool's prompt guidelines, as the session collected them.
 */
export function compactToolInstructions(
	messages: AgentMessage[],
	guidelines: ReadonlyMap<string, readonly string[]>,
): AgentMessage[] {
	const moved = new Map<string, string[]>();
	const rewritten = messages.map((message) => {
		if (message.role !== "system") return message;
		const rules = message.sections?.rules;
		if (typeof rules !== "string") return message;
		const { section, byTool } = splitRules(rules, guidelines);
		for (const [tool, list] of byTool) moved.set(tool, list);
		return { ...message, sections: { ...message.sections, rules: section } };
	});
	return rewritten.map((message) => {
		if (message.role !== "system" || !message.toolsAdded) return message;
		return {
			...message,
			toolsAdded: message.toolsAdded.map((tool) => compactTool(tool, moved.get(tool.name) ?? [])),
		};
	});
}
