/**
 * fork: the symbol tools as the rest of Prism sees them. edit_symbol and
 * insert_symbol change a file like edit (permissions, checkpoints, produced files); outline reads one like read.
 */

/** Tools that rewrite the file named by their `path`, besides write and edit. */
export const SYMBOL_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit_symbol", "insert_symbol"]);

/** The built-in tool the permission gate judges a call as: edit for the symbol writers, read for outline. */
export function gateToolName(toolName: string): string {
	if (SYMBOL_WRITE_TOOLS.has(toolName)) return "edit";
	if (toolName === "outline") return "read";
	return toolName;
}

/** write, edit and the symbol writers. */
export function isFileWriteTool(toolName: string): boolean {
	return toolName === "write" || toolName === "edit" || SYMBOL_WRITE_TOOLS.has(toolName);
}
