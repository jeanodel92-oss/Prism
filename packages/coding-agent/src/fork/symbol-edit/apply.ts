/**
 * fork: finding a symbol by name and replacing or inserting whole lines around it.
 * Pure text functions; the tools in index.ts read and write the file.
 */
import type { SymbolInfo } from "./outline.ts";

/** `a::b`, `a#b` and `a->b` name the same symbol as `a.b`. */
function normalizeName(name: string): string {
	return name
		.trim()
		.replace(/\(\)$/, "")
		.replace(/::|#|->/g, ".");
}

export type Resolution = { symbol: SymbolInfo } | { error: string };

function describe(symbol: SymbolInfo): string {
	return `${symbol.path} (${symbol.kind}, lines ${symbol.startRow + 1}-${symbol.endRow + 1})`;
}

/**
 * The symbol `name` designates: its full dotted path, else a unique last part (`parse` for `Parser.parse`).
 * `line` (1-based) picks among several symbols of the same name, or names the symbol on that line.
 */
export function resolveSymbol(symbols: SymbolInfo[], name: string, line?: number): Resolution {
	const wanted = normalizeName(name);
	const exact = symbols.filter((symbol) => symbol.path === wanted);
	const byLast = exact.length > 0 ? exact : symbols.filter((symbol) => symbol.path.endsWith(`.${wanted}`));
	const candidates =
		byLast.length > 0 ? byLast : symbols.filter((symbol) => symbol.path.toLowerCase() === wanted.toLowerCase());
	if (line !== undefined) {
		const row = line - 1;
		const at = candidates.find((symbol) => symbol.startRow === row);
		if (at) return { symbol: at };
		const containing = candidates.filter((symbol) => symbol.startRow <= row && row <= symbol.endRow);
		if (containing.length > 0) return { symbol: containing[containing.length - 1] as SymbolInfo };
	}
	if (candidates.length === 1) return { symbol: candidates[0] as SymbolInfo };
	if (candidates.length > 1) {
		return {
			error: `"${name}" matches ${candidates.length} symbols: ${candidates.map(describe).join("; ")}. Pass the full name or its start line in line.`,
		};
	}
	const near = symbols
		.filter((symbol) => symbol.path.toLowerCase().includes(wanted.toLowerCase().split(".").pop() ?? ""))
		.slice(0, 8);
	const listed = (near.length > 0 ? near : symbols.slice(0, 20)).map(describe).join("; ");
	return {
		error: `No symbol "${name}" in this file. ${near.length > 0 ? "Similar" : "Symbols"}: ${listed || "none"}. Run outline to list them.`,
	};
}

export type LeadingStyle = "c" | "hash" | "markup";

/** Comment, decorator or attribute line that opens a leading block above a symbol. */
function isLeadingLine(line: string, style: LeadingStyle): boolean {
	const trimmed = line.trim();
	if (!trimmed) return false;
	if (style === "markup") return false;
	if (style === "hash") return trimmed.startsWith("#") || trimmed.startsWith("@");
	return /^(?:\/\/|\/\*|@|#\[|#!\[)/.test(trimmed);
}

/** The first row of the comments, decorators and attributes right above `startRow` (no blank line between). */
export function leadingStart(lines: string[], startRow: number, style: LeadingStyle): number {
	let row = startRow;
	while (row > 0) {
		const line = lines[row - 1] ?? "";
		const trimmed = line.trim();
		if (!trimmed) break;
		if (style === "c" && trimmed.endsWith("*/")) {
			if (trimmed.startsWith("/*")) {
				row--;
				continue;
			}
			let open = row - 1;
			while (open > 0 && !(lines[open] ?? "").includes("/*")) open--;
			if ((lines[open] ?? "").trimStart().startsWith("/*")) {
				row = open;
				continue;
			}
			break;
		}
		if (!isLeadingLine(line, style)) break;
		row--;
	}
	return row;
}

function indentOf(line: string): string {
	return /^[ \t]*/.exec(line)?.[0] ?? "";
}

/** newText's lines, without blank lines around them, indented like the symbol when written without indentation. */
export function fitLines(newText: string, indent: string): string[] {
	const lines = newText.replace(/\r\n/g, "\n").split("\n");
	while (lines.length > 0 && (lines[0] ?? "").trim() === "") lines.shift();
	while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") lines.pop();
	if (lines.length === 0 || !indent) return lines;
	// Lines given flush left (the usual way to write a method out of context) take the symbol's indentation.
	if (!lines.some((line) => line.trim() && indentOf(line).length === 0)) return lines;
	return lines.map((line) => (line.trim() ? indent + line : line));
}

export interface LineChange {
	lines: string[];
	/** First and last changed rows of the new file, 0-based (last < first when only lines were removed). */
	firstRow: number;
	lastRow: number;
	message: string;
}

/** Replaces the symbol's lines with newText; an empty newText removes it. Comments above stay unless newText has its own. */
export function replaceSymbol(lines: string[], symbol: SymbolInfo, newText: string, style: LeadingStyle): LineChange {
	const first = lines[symbol.startRow] ?? "";
	const indent = indentOf(first);
	let start = symbol.startRow;
	const end = symbol.endRow;
	const replacement = fitLines(newText, indent);
	const leading = leadingStart(lines, symbol.startRow, style);
	// newText that starts with a comment, decorator or attribute replaces the ones above the symbol, not adds to them.
	if (leading < start && replacement.length > 0 && isLeadingLine(replacement[0] ?? "", style)) start = leading;
	let removeEnd = end;
	if (replacement.length === 0) {
		// Removing a symbol also removes its comments and one blank line after it.
		start = leading;
		if ((lines[end + 1] ?? "x").trim() === "" && end + 1 < lines.length) removeEnd = end + 1;
	}
	const next = [...lines.slice(0, start), ...replacement, ...lines.slice(removeEnd + 1)];
	const message =
		replacement.length === 0
			? `Removed ${symbol.path} (lines ${start + 1}-${removeEnd + 1}).`
			: `Replaced ${symbol.path}: lines ${start + 1}-${end + 1} are now lines ${start + 1}-${start + replacement.length}.`;
	return { lines: next, firstRow: start, lastRow: start + replacement.length - 1, message };
}

/** Inserts newText before the symbol (above its comments) or after it, one blank line apart; or at the end of the file. */
export function insertNear(
	lines: string[],
	symbol: SymbolInfo | undefined,
	position: "before" | "after",
	newText: string,
	style: LeadingStyle,
): LineChange {
	if (!symbol) {
		const added = fitLines(newText, "");
		let end = lines.length;
		// A final newline leaves an empty last element; insert above it.
		if (end > 0 && lines[end - 1] === "") end--;
		const body = lines.slice(0, end);
		const gap = body.length > 0 && (body[body.length - 1] ?? "").trim() !== "" ? [""] : [];
		const next = [...body, ...gap, ...added, ...lines.slice(end)];
		const firstRow = body.length + gap.length;
		return {
			lines: next,
			firstRow,
			lastRow: firstRow + added.length - 1,
			message: `Added ${added.length} lines at the end of the file (lines ${firstRow + 1}-${firstRow + added.length}).`,
		};
	}
	const indent = indentOf(lines[symbol.startRow] ?? "");
	const added = fitLines(newText, indent);
	if (position === "before") {
		const at = leadingStart(lines, symbol.startRow, style);
		const next = [...lines.slice(0, at), ...added, "", ...lines.slice(at)];
		return {
			lines: next,
			firstRow: at,
			lastRow: at + added.length - 1,
			message: `Inserted ${added.length} lines before ${symbol.path} (now lines ${at + 1}-${at + added.length}).`,
		};
	}
	const at = symbol.endRow + 1;
	const next = [...lines.slice(0, at), "", ...added, ...lines.slice(at)];
	return {
		lines: next,
		firstRow: at + 1,
		lastRow: at + added.length,
		message: `Inserted ${added.length} lines after ${symbol.path} (now lines ${at + 2}-${at + added.length + 1}).`,
	};
}
