/**
 * The window's list of every saved session (`sessions_list` with `all`), read without reading every file each time.
 *
 * the side menu groups every project's conversations and reads the list again on each
 * focus and after each reply; a file was read again only when its size or modification time changed.
 *
 * that memory was each engine's own. The window starts one engine per
 * conversation, and each read every session file in full for its first list: 518 MB on the maintainer's profile, 1.4 s on an
 * idle machine and 8 to 10 s with every core busy, while the side menu stayed empty. A reply also read the whole file
 * of the conversation again (93 MB for the largest). Now the summaries are kept on disk, shared by every engine
 * (`session-list-cache.json` in the agent folder), and a file that only grew is read from where the last reading
 * stopped. A file whose bytes before that point changed (rewritten, replaced) is read again in full.
 */

import type { Stats } from "node:fs";
import { closeSync, read as readCallback, renameSync, statSync, writeFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { getAgentDir, getSessionsDir } from "../config.ts";
import { openRegularSync } from "./bounded-read.ts";
import { typedSkillCommand } from "./skill-title.ts";

const readAt = promisify(readCallback);

/** What the window lists of a saved session. */
export interface ListedSession {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	parentSessionPath?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
}

/** What a reading of a file up to `offset` found: enough to go on from there. */
interface Summary {
	id: string;
	cwd: string;
	created: string;
	parentSessionPath?: string;
	name?: string;
	messageCount: number;
	firstMessage: string;
	lastActivity?: number;
}

interface CachedFile {
	size: number;
	mtimeMs: number;
	/** Bytes read: up to the end of the last whole line. */
	offset: number;
	/** The bytes just before `offset` (base64): the same bytes there mean the file only grew. */
	tail: string;
	/** Undefined: not a session file (its first line is not a session header). */
	summary?: Summary;
}

const VERSION = 1;
const TAIL_BYTES = 64;
const CHUNK = 1 << 20;
const READS_AT_ONCE = 10;

const memory = new Map<string, CachedFile>();
let loadedStamp: number | undefined;

function cacheFile(): string {
	return join(getAgentDir(), "session-list-cache.json");
}

function isSummary(value: unknown): value is Summary {
	const s = value as Summary;
	return (
		typeof s === "object" &&
		s !== null &&
		typeof s.id === "string" &&
		typeof s.cwd === "string" &&
		typeof s.created === "string" &&
		typeof s.messageCount === "number" &&
		typeof s.firstMessage === "string"
	);
}

function isCachedFile(value: unknown): value is CachedFile {
	const c = value as CachedFile;
	return (
		typeof c === "object" &&
		c !== null &&
		typeof c.size === "number" &&
		typeof c.mtimeMs === "number" &&
		typeof c.offset === "number" &&
		typeof c.tail === "string" &&
		(c.summary === undefined || isSummary(c.summary))
	);
}

/** What another engine saved since this one last looked: taken when it matches the file as it is now. */
async function loadShared(): Promise<void> {
	const file = cacheFile();
	let stamp: number;
	try {
		stamp = (await stat(file)).mtimeMs;
	} catch {
		return;
	}
	if (stamp === loadedStamp) return;
	loadedStamp = stamp;
	let saved: unknown;
	try {
		saved = JSON.parse(await readFile(file, "utf8"));
	} catch {
		return; // Unreadable: rebuilt from the files.
	}
	const { version, files } = (saved ?? {}) as { version?: number; files?: Record<string, unknown> };
	if (version !== VERSION || typeof files !== "object" || files === null) return;
	for (const [path, entry] of Object.entries(files)) {
		if (!isCachedFile(entry)) continue;
		const known = memory.get(path);
		if (!known || entry.offset > known.offset || entry.mtimeMs > known.mtimeMs) memory.set(path, entry);
	}
}

function saveShared(): void {
	const file = cacheFile();
	const temporary = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(temporary, JSON.stringify({ version: VERSION, files: Object.fromEntries(memory) }));
		renameSync(temporary, file);
		loadedStamp = statSync(file).mtimeMs;
	} catch {
		// A list that cannot be kept is read again next time; the window still gets it.
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string",
		)
		.map((block) => block.text)
		.join(" ");
}

/**
 * One line of a session file into the summary, as `buildSessionInfo` reads it (session-manager.ts): the header first,
 * the latest name, every message counted, the last user or assistant activity, the first user text.
 */
function apply(summary: Summary | undefined, line: string): Summary | undefined | "invalid" {
	if (!line.trim()) return summary;
	let entry: Record<string, unknown>;
	try {
		entry = JSON.parse(line);
	} catch {
		return summary; // A broken line is skipped.
	}
	if (!summary) {
		if (entry.type !== "session") return "invalid";
		return {
			id: String(entry.id),
			cwd: typeof entry.cwd === "string" ? entry.cwd : "",
			created: String(entry.timestamp),
			parentSessionPath: typeof entry.parentSession === "string" ? entry.parentSession : undefined,
			messageCount: 0,
			firstMessage: "",
		};
	}
	if (entry.type === "session_info") {
		const name = typeof entry.name === "string" ? entry.name.trim() : "";
		summary.name = name || undefined;
	}
	if (entry.type !== "message") return summary;
	summary.messageCount++;
	const message = entry.message as { role?: unknown; content?: unknown; timestamp?: unknown } | undefined;
	if (!message || typeof message.role !== "string" || !("content" in message)) return summary;
	if (message.role !== "user" && message.role !== "assistant") return summary;
	const time = typeof message.timestamp === "number" ? message.timestamp : new Date(String(entry.timestamp)).getTime();
	if (!Number.isNaN(time)) summary.lastActivity = Math.max(summary.lastActivity ?? 0, time);
	const text = textOf(message.content);
	if (text && !summary.firstMessage && message.role === "user") summary.firstMessage = typedSkillCommand(text) ?? text;
	return summary;
}

/**
 * Reads `path` from `from.offset` (0: from its start) to its end: the entry to keep, and the summary to list now. A last
 * line without its newline (being written) counts for this list only: the next reading starts at its beginning.
 */
async function scan(
	path: string,
	stats: Stats,
	from: CachedFile | undefined,
): Promise<{ kept: CachedFile; shown?: Summary }> {
	const { fd } = openRegularSync(path);
	try {
		let offset = from?.offset ?? 0;
		let summary: Summary | undefined = from?.summary ? { ...from.summary } : undefined;
		let invalid = false;
		let pending = Buffer.alloc(0);
		let position = offset;
		const buffer = Buffer.allocUnsafe(CHUNK);
		while (!invalid) {
			const { bytesRead } = await readAt(fd, buffer, 0, CHUNK, position);
			if (bytesRead === 0) break;
			position += bytesRead;
			let data = pending.length
				? Buffer.concat([pending, buffer.subarray(0, bytesRead)])
				: buffer.subarray(0, bytesRead);
			let start = 0;
			for (let end = data.indexOf(10, start); end >= 0; end = data.indexOf(10, start)) {
				const result = apply(summary, data.toString("utf8", start, end));
				if (result === "invalid") {
					invalid = true;
					break;
				}
				summary = result;
				offset += end + 1 - start;
				start = end + 1;
			}
			data = data.subarray(start);
			pending = Buffer.from(data);
		}
		let tailBytes = Buffer.alloc(0);
		if (offset > 0) {
			const length = Math.min(TAIL_BYTES, offset);
			tailBytes = Buffer.allocUnsafe(length);
			await readAt(fd, tailBytes, 0, length, offset - length);
		}
		const kept: CachedFile = {
			size: stats.size,
			mtimeMs: stats.mtimeMs,
			offset,
			tail: tailBytes.toString("base64"),
			summary: invalid ? undefined : summary,
		};
		if (invalid) return { kept };
		// The unfinished last line: in this list, read again with what follows it next time.
		const last = pending.length ? apply(summary ? { ...summary } : undefined, pending.toString("utf8")) : summary;
		return { kept, shown: last === "invalid" ? undefined : last };
	} finally {
		closeSync(fd);
	}
}

/** Whether the bytes before the place a reading stopped are still those it read: the file only grew since. */
async function onlyGrew(path: string, stats: Stats, known: CachedFile): Promise<boolean> {
	if (known.summary === undefined || stats.size < known.offset || known.offset === 0) return false;
	const tail = Buffer.from(known.tail, "base64");
	const { fd } = openRegularSync(path);
	try {
		const now = Buffer.allocUnsafe(tail.length);
		const { bytesRead } = await readAt(fd, now, 0, tail.length, known.offset - tail.length);
		return bytesRead === tail.length && now.equals(tail);
	} finally {
		closeSync(fd);
	}
}

function listed(path: string, summary: Summary, stats: { mtime: Date }): ListedSession {
	const headerTime = new Date(summary.created).getTime();
	const modified =
		typeof summary.lastActivity === "number" && summary.lastActivity > 0
			? new Date(summary.lastActivity)
			: !Number.isNaN(headerTime)
				? new Date(headerTime)
				: stats.mtime;
	return {
		path,
		id: summary.id,
		cwd: summary.cwd,
		name: summary.name,
		parentSessionPath: summary.parentSessionPath,
		created: new Date(summary.created),
		modified,
		messageCount: summary.messageCount,
		firstMessage: summary.firstMessage || "(no messages)",
	};
}

async function sessionFiles(dir: string): Promise<string[]> {
	try {
		return (await readdir(dir)).filter((file) => file.endsWith(".jsonl")).map((file) => join(dir, file));
	} catch {
		return [];
	}
}

/**
 * Every saved session, newest first, as `SessionManager.listAll` lists them: in each project folder of the default
 * storage, or directly in a chosen `sessionDir`.
 */
export async function listAllSessionsCached(sessionDir?: string): Promise<ListedSession[]> {
	let dirs: string[];
	if (sessionDir) dirs = [sessionDir];
	else {
		const root = getSessionsDir();
		try {
			const entries = await readdir(root, { withFileTypes: true });
			dirs = entries.filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => join(root, e.name));
		} catch {
			dirs = [];
		}
	}
	await loadShared();
	const files = (await Promise.all(dirs.map(sessionFiles))).flat();
	let changed = false;
	const infos: ListedSession[] = [];
	for (let start = 0; start < files.length; start += READS_AT_ONCE) {
		const batch = files.slice(start, start + READS_AT_ONCE);
		const read = await Promise.all(
			batch.map(async (path): Promise<ListedSession | null> => {
				try {
					const stats = await stat(path);
					if (!stats.isFile()) return null;
					const known = memory.get(path);
					if (!known || known.size !== stats.size || known.mtimeMs !== stats.mtimeMs) {
						const grew = known ? await onlyGrew(path, stats, known) : false;
						const { kept, shown } = await scan(path, stats, grew ? known : undefined);
						memory.set(path, kept);
						changed = true;
						return shown ? listed(path, shown, stats) : null;
					}
					return known.summary ? listed(path, known.summary, stats) : null;
				} catch {
					return null;
				}
			}),
		);
		for (const info of read) if (info) infos.push(info);
	}
	// A file gone from the storage read here is forgotten; another storage's files are left to its own readings.
	const seen = new Set(files);
	const root = join(sessionDir ?? getSessionsDir(), "/");
	for (const path of memory.keys()) {
		if (path.startsWith(root) && !seen.has(path)) {
			memory.delete(path);
			changed = true;
		}
	}
	if (changed) saveShared();
	return infos.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

/** Tests: this process forgets what it read, as a newly started engine would; the shared file stays. */
export function forgetSessionListMemory(): void {
	memory.clear();
	loadedStamp = undefined;
}
