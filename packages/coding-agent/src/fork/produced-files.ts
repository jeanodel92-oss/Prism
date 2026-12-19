/**
 * fork: the files a session produced, so a user finds them without a shell. Files written by
 * `write` and `edit`, the full output of a truncated command, and the files a `bash` command created, changed or
 * deleted. Each record keeps the file's
 * size and modification time when it was produced, so the list can say a file is gone or changed since.
 * Records are custom session entries: they survive a restart and follow the branch, and the model never
 * sees them. The `/files` panel shows them in its "Produced" tab (`file-browser.ts`).
 */
import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "../core/extensions/types.ts";
import type { SessionEntry } from "../core/session-manager.ts";
import { resolveToCwd } from "../core/tools/path-utils.ts";
import { type ChangeKind, commandChangeTracker } from "./command-changes.ts";
import { realPath } from "./real-path.ts";
import { isFileWriteTool } from "./symbol-edit/tool-names.ts";

export const PRODUCED_ENTRY = "prism-produced";
/** Files recorded for one command at most. */
const MAX_PER_COMMAND = 50;

export type ProducedSource = "write" | "edit" | "bash" | "output";

export interface ProducedFile {
	/** Absolute path. */
	path: string;
	source: ProducedSource;
	/** When the file was produced (ms). */
	at: number;
	size?: number;
	mtimeMs?: number;
	/** fork: what a command did to the file; absent for the other sources. */
	change?: ChangeKind;
	/** fork: false when /undo cannot restore the command's change (outside Git, too large). */
	undoable?: boolean;
}

export type ProducedState = "present" | "changed" | "absent";

function isProducedFile(value: unknown): value is ProducedFile {
	const file = value as ProducedFile;
	return (
		typeof file === "object" &&
		file !== null &&
		typeof file.path === "string" &&
		isAbsolute(file.path) &&
		["write", "edit", "bash", "output"].includes(file.source) &&
		typeof file.at === "number" &&
		(file.change === undefined || ["created", "changed", "deleted"].includes(file.change)) &&
		(file.undoable === undefined || typeof file.undoable === "boolean")
	);
}

/** The regular file's (or bash-created symlink's) size and time, or undefined when absent. */
function stamp(path: string, allowSymlink = false): { size: number; mtimeMs: number } | undefined {
	try {
		const stat = lstatSync(path);
		return stat.isFile() || (allowSymlink && stat.isSymbolicLink())
			? { size: stat.size, mtimeMs: stat.mtimeMs }
			: undefined;
	} catch {
		return undefined;
	}
}

/** Whether the file is still there as it was produced. */
export function producedState(file: ProducedFile): ProducedState {
	const now = file.source === "bash" ? stamp(file.path, true) : stamp(realPath(file.path));
	if (!now) return "absent";
	if (file.size === undefined || file.mtimeMs === undefined) return "present";
	return now.size === file.size && now.mtimeMs === file.mtimeMs ? "present" : "changed";
}

/** The session's produced files, newest first, one row per path (its latest record). */
export function producedFiles(branch: readonly SessionEntry[], pending: readonly ProducedFile[] = []): ProducedFile[] {
	const all: ProducedFile[] = [];
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== PRODUCED_ENTRY) continue;
		const files = (entry.data as { files?: unknown } | undefined)?.files;
		if (Array.isArray(files)) all.push(...files.filter(isProducedFile));
	}
	all.push(...pending);
	const latest = new Map<string, ProducedFile>();
	for (const file of all) latest.set(file.path, file);
	return [...latest.values()].sort((a, b) => b.at - a.at);
}

/** Records what the session produces; part of the `files` module, so turning the panel off stops it too. */
export function trackProducedFiles(pi: ExtensionAPI): (ctx: ExtensionContext) => ProducedFile[] {
	let pending: ProducedFile[] = [];

	const record = (written: string, source: ProducedSource, extra: Pick<ProducedFile, "change" | "undoable"> = {}) => {
		// fork: write and edit follow a final link; the file produced is its target.
		// For bash commands, keep the link's own path so creating/deleting a symlink never attributes creation to its target.
		const path = source === "bash" ? join(realPath(dirname(written)), basename(written)) : realPath(written);
		const now = stamp(path, source === "bash");
		// A file a command deleted is recorded without its size and time.
		if (!now && extra.change !== "deleted") return;
		pending.push({ path, source, at: Date.now(), ...now, ...extra });
	};
	const flush = () => {
		if (pending.length === 0) return;
		const files = pending;
		pending = [];
		try {
			pi.appendEntry(PRODUCED_ENTRY, { files });
		} catch {
			// The list is a convenience: losing a record never stops the task.
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		pending = [];
		commandChangeTracker(ctx).start(ctx);
	});
	pi.on("tool_call", async (event, ctx) => {
		// Awaited: the command starts only once the state before it is known.
		if (event.toolName === "bash") await commandChangeTracker(ctx).before(event.toolCallId, ctx);
	});
	pi.on("tool_result", async (event, ctx) => {
		if (event.isError && event.toolName !== "bash") return;
		// fork: the symbol tools write like edit.
		if (isFileWriteTool(event.toolName)) {
			const raw = event.input.path;
			if (typeof raw === "string" && raw.length > 0)
				record(resolveToCwd(raw, ctx.cwd), event.toolName === "write" ? "write" : "edit");
			return;
		}
		if (event.toolName !== "bash") return;
		const output = (event.details as { fullOutputPath?: unknown } | undefined)?.fullOutputPath;
		if (typeof output === "string" && isAbsolute(output)) record(output, "output");
		const result = await commandChangeTracker(ctx).after(event.toolCallId, ctx);
		for (const change of result?.changes.slice(0, MAX_PER_COMMAND) ?? [])
			record(change.path, "bash", { change: change.kind, ...(change.unrestorable ? { undoable: false } : {}) });
	});
	pi.on("turn_end", async (_event, ctx) => {
		flush();
		commandChangeTracker(ctx).endTurn();
	});
	pi.on("agent_end", async (_event, ctx) => {
		flush();
		commandChangeTracker(ctx).endRun();
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		flush();
		commandChangeTracker(ctx).stop();
	});

	// Including the records not written to the session yet.
	return (ctx) => producedFiles(ctx.sessionManager.getBranch(), pending);
}
