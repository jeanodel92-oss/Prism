/**
 * fork: outline, edit_symbol and insert_symbol.
 *
 * outline lists a file's symbols with their lines; edit_symbol replaces a whole symbol by name; insert_symbol adds
 * code next to one. The model reads less and no longer copies existing text exactly, which smaller models often
 * get wrong with edit. The permission gate judges edit_symbol and insert_symbol as `edit` and outline as `read`
 * (file-edit-tools.ts); checkpoints save the file before they write.
 */
import { constants } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import {
	detectLineEnding,
	generateDiffString,
	generateUnifiedPatch,
	normalizeToLF,
	restoreLineEndings,
} from "../../core/tools/edit-diff.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { renderToolPath } from "../../core/tools/render-utils.ts";
import { renderDiff } from "../../modes/interactive/components/diff.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { splitBom } from "../../utils/text.ts";
import { anchoredOpenSupported, publishFile } from "../anchored-open.ts";
import {
	type FileBinding,
	openBoundOnce,
	readBoundFile,
	replaceBoundFile,
	takeFileBinding,
	withBoundFileQueue,
} from "../file-binding.ts";
import { realPath } from "../real-path.ts";
import { assertEditableSize, assertNotSpecialFile } from "../regular-file.ts";
import { hideSecrets, revealSecrets } from "../secrets/reveal.ts";
import { insertNear, type LeadingStyle, type LineChange, replaceSymbol, resolveSymbol } from "./apply.ts";
import { type FileOutline, formatOutline, outlineOf, SUPPORTED_LANGUAGES } from "./outline.ts";

const outlineSchema = Type.Object({
	path: Type.String({ description: "File to outline (relative or absolute)" }),
});

const editSymbolSchema = Type.Object({
	path: Type.String({ description: "File to edit (relative or absolute)" }),
	symbol: Type.String({ description: "Symbol name as outline shows it, e.g. Parser.parse or parse" }),
	newText: Type.String({
		description: "The complete new symbol: signature and body. Empty string removes the symbol.",
	}),
	line: Type.Optional(
		Type.Number({ description: "Start line from outline, only when several symbols share the name" }),
	),
});

const insertSymbolSchema = Type.Object({
	path: Type.String({ description: "File to edit (relative or absolute)" }),
	newText: Type.String({ description: "The code to insert: one or more complete symbols" }),
	symbol: Type.Optional(
		Type.String({
			description: "Symbol to insert next to, as outline shows it. Omit to append at the end of the file",
		}),
	),
	position: Type.Optional(
		Type.Union([Type.Literal("before"), Type.Literal("after")], { description: "Default: after" }),
	),
	line: Type.Optional(
		Type.Number({ description: "Start line from outline, only when several symbols share the name" }),
	),
});

export interface SymbolEditDetails {
	diff: string;
	patch: string;
	firstChangedLine?: number;
}

function leadingStyle(language: string): LeadingStyle {
	if (language === "python" || language === "bash" || language === "yaml") return "hash";
	if (language === "markdown" || language === "json") return "markup";
	return "c";
}

/** The source and its outline; the error the model can act on when the language is not supported. */
async function outlineOrThrow(path: string, content: string): Promise<FileOutline> {
	const outline = await outlineOf(path, content);
	if (!outline)
		throw new Error(`${path}: symbol tools support ${SUPPORTED_LANGUAGES}. Use read and edit for this file.`);
	return outline;
}

type Change = (lines: string[], outline: FileOutline) => LineChange;

/** Reads the file the permission judged, applies `change` to its lines, writes it back as edit does. */
async function mutateFile(
	toolCallId: string,
	path: string,
	cwd: string,
	signal: AbortSignal | undefined,
	change: Change,
): Promise<{ text: string; details: SymbolEditDetails }> {
	const absolutePath = resolveToCwd(path, cwd);
	// fork: open the object the permission judged, read and written through one descriptor.
	const binding = takeFileBinding(toolCallId, absolutePath);
	let bound: number | undefined;
	return withBoundFileQueue(binding, absolutePath, async () => {
		const throwIfAborted = (): void => {
			if (signal?.aborted) throw new Error("Operation aborted");
		};
		throwIfAborted();
		try {
			await access(absolutePath, constants.R_OK | constants.W_OK);
			await assertNotSpecialFile(absolutePath);
			await assertEditableSize(absolutePath);
			if (binding) bound = openBoundOnce(binding, "update");
		} catch (error: unknown) {
			const detail = error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
			throw new Error(`Could not edit file: ${path}. ${detail}.`);
		}
		const buffer = bound === undefined ? await readFile(absolutePath) : readBoundFile(bound);
		const raw = hideSecrets(toolCallId, buffer.toString("utf-8"));
		throwIfAborted();
		const { bom, text } = splitBom(raw);
		const ending = detectLineEnding(text);
		const before = normalizeToLF(text);
		const outline = await outlineOrThrow(path, before);
		const result = change(before.split("\n"), outline);
		const after = result.lines.join("\n");
		if (after === before) throw new Error(`${path}: no change; newText is the same as the current text.`);
		throwIfAborted();
		const final = revealSecrets(toolCallId, bom + restoreLineEndings(after, ending));
		if (bound === undefined) {
			if (anchoredOpenSupported) publishFile(realPath(absolutePath), final);
			else await writeFile(absolutePath, final, "utf-8");
		} else replaceBoundFile(binding as FileBinding, bound, final);
		// A syntax error the edit introduced is reported, so the model fixes it now rather than at the next build.
		let note = "";
		const checked = await outlineOf(path, after);
		const newErrors = (checked?.errorRows ?? []).filter((row) => !outline.errorRows.includes(row));
		if (checked && checked.errorRows.length > outline.errorRows.length && newErrors.length > 0) {
			const row = newErrors[0] as number;
			const shown = result.lines
				.slice(Math.max(0, row - 2), row + 3)
				.map((line, index) => `${Math.max(0, row - 2) + index + 1}: ${line}`)
				.join("\n");
			note = `\nWarning: the file now has a syntax error near line ${row + 1}:\n${shown}`;
		}
		const diff = generateDiffString(before, after);
		return {
			text: `${result.message}${note}`,
			details: {
				diff: diff.diff,
				patch: generateUnifiedPatch(path, before, after),
				firstChangedLine: diff.firstChangedLine,
			},
		};
	});
}

function renderTitle(name: string, args: { path?: unknown; symbol?: unknown } | undefined, theme: Theme, cwd: string) {
	const path = typeof args?.path === "string" ? args.path : null;
	const symbol = typeof args?.symbol === "string" && args.symbol ? ` ${theme.fg("muted", args.symbol)}` : "";
	return new Text(`${theme.fg("toolTitle", theme.bold(name))} ${renderToolPath(path, theme, cwd)}${symbol}`, 0, 0);
}

export default function symbolEdit(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "outline",
		label: "outline",
		description: `List the classes, functions, methods and other symbols of a source file with their line ranges. Use it before reading a large file, then read only the lines you need. Supports ${SUPPORTED_LANGUAGES}.`,
		promptSnippet: "List a file's symbols (classes, functions) with their lines",
		parameters: outlineSchema,
		permissions: (input) => [{ capability: "fs.read", path: typeof input.path === "string" ? input.path : "" }],
		async execute(_id, params: Static<typeof outlineSchema>, signal, _onUpdate, ctx: ExtensionContext) {
			const absolutePath = resolveToCwd(params.path, ctx.cwd);
			await assertNotSpecialFile(absolutePath);
			const content = normalizeToLF(splitBom((await readFile(absolutePath)).toString("utf-8")).text);
			if (signal?.aborted) throw new Error("Operation aborted");
			const outline = await outlineOrThrow(params.path, content);
			const lineCount = content.endsWith("\n") ? content.split("\n").length - 1 : content.split("\n").length;
			return {
				content: [{ type: "text", text: formatOutline(params.path, outline, lineCount) }],
				details: undefined,
			};
		},
		renderCall: (args, theme, context) => renderTitle("outline", args, theme, context.cwd),
	});

	pi.registerTool({
		name: "edit_symbol",
		label: "edit_symbol",
		description:
			"Replace a whole function, method, class or other symbol that outline lists, by name, without copying the old text. newText is the complete new symbol; comments above it are kept unless newText starts with a comment. An empty newText removes the symbol. For a change of a few lines inside a large symbol, edit is cheaper.",
		promptSnippet: "Replace or remove a whole symbol (function, method, class) by name",
		parameters: editSymbolSchema,
		permissions: (input) => [{ capability: "fs.write", path: typeof input.path === "string" ? input.path : "" }],
		async execute(toolCallId, params: Static<typeof editSymbolSchema>, signal, _onUpdate, ctx: ExtensionContext) {
			const { text, details } = await mutateFile(toolCallId, params.path, ctx.cwd, signal, (lines, outline) => {
				const found = resolveSymbol(outline.symbols, params.symbol, params.line);
				if ("error" in found) throw new Error(found.error);
				return replaceSymbol(lines, found.symbol, params.newText, leadingStyle(outline.language));
			});
			return { content: [{ type: "text", text }], details };
		},
		renderCall: (args, theme, context) => renderTitle("edit_symbol", args, theme, context.cwd),
		renderResult: (result, _options, theme, context) => renderChange(result, theme, context.isError),
	});

	pi.registerTool({
		name: "insert_symbol",
		label: "insert_symbol",
		description:
			"Insert new code (functions, methods, classes...) before or after a symbol that outline lists, or at the end of the file when symbol is omitted. Indentation follows the neighbouring symbol.",
		promptSnippet: "Insert new functions, methods or classes next to a symbol",
		parameters: insertSymbolSchema,
		permissions: (input) => [{ capability: "fs.write", path: typeof input.path === "string" ? input.path : "" }],
		async execute(toolCallId, params: Static<typeof insertSymbolSchema>, signal, _onUpdate, ctx: ExtensionContext) {
			const { text, details } = await mutateFile(toolCallId, params.path, ctx.cwd, signal, (lines, outline) => {
				let anchor: ReturnType<typeof resolveSymbol> | undefined;
				if (params.symbol) {
					anchor = resolveSymbol(outline.symbols, params.symbol, params.line);
					if ("error" in anchor) throw new Error(anchor.error);
				}
				return insertNear(
					lines,
					anchor && "symbol" in anchor ? anchor.symbol : undefined,
					params.position ?? "after",
					params.newText,
					leadingStyle(outline.language),
				);
			});
			return { content: [{ type: "text", text }], details };
		},
		renderCall: (args, theme, context) => renderTitle("insert_symbol", args, theme, context.cwd),
		renderResult: (result, _options, theme, context) => renderChange(result, theme, context.isError),
	});
}

function renderChange(
	result: { content: Array<{ type: string; text?: string }>; details?: unknown },
	theme: Theme,
	isError: boolean,
): Text {
	const text = result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n");
	if (isError) return new Text(theme.fg("error", text), 0, 0);
	const diff = (result.details as SymbolEditDetails | undefined)?.diff;
	return new Text(diff ? renderDiff(diff) : theme.fg("toolOutput", text), 0, 0);
}
