/**
 * what the window's side menu keeps about saved sessions, shared by every window
 * and the phone through the engine: the folders' order the user dragged, the pinned sessions and the archived ones
 * (paths). One small file in the agent folder; a missing or unreadable one is empty.
 * fork: and the pinned folders, which never move on their own.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "../config.ts";

export interface SessionMarks {
	order: string[];
	pinned: string[];
	archived: string[];
	pinnedFolders: string[];
}

const KEYS = ["order", "pinned", "archived", "pinnedFolders"] as const;

function marksFile(): string {
	return path.join(getAgentDir(), "session-marks.json");
}

/** A list of distinct strings, or undefined when `value` is not one. */
function pathList(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return undefined;
	return [...new Set(value as string[])];
}

export function readSessionMarks(): SessionMarks {
	let stored: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(marksFile(), "utf8"));
		if (parsed && typeof parsed === "object") stored = parsed as Record<string, unknown>;
	} catch {
		// None yet, or unreadable: empty.
	}
	return {
		order: pathList(stored.order) ?? [],
		pinned: pathList(stored.pinned) ?? [],
		archived: pathList(stored.archived) ?? [],
		pinnedFolders: pathList(stored.pinnedFolders) ?? [],
	};
}

/** Replaces the lists `change` carries (a list that is not one of strings is refused), keeps the others. */
export function writeSessionMarks(change: Record<string, unknown>): SessionMarks {
	const marks = readSessionMarks();
	for (const key of KEYS) {
		if (change[key] === undefined) continue;
		const list = pathList(change[key]);
		if (!list) throw new Error(`${key} must be a list of paths`);
		marks[key] = list;
	}
	const file = marksFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, `${JSON.stringify(marks)}\n`);
	fs.renameSync(temporary, file);
	return marks;
}
