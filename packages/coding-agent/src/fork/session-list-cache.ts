/**
 * the window's side menu groups every project's conversations, and reads the list
 * again on each focus and after each reply. `SessionManager.listAll` reads every session file in full each time
 * (hundreds of megabytes on a used profile), so a file is read again only when its size or modification time changed.
 */
import type { Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { getSessionsDir } from "../config.ts";
import { buildSessionInfo, type SessionInfo } from "../core/session-manager.ts";

interface CachedInfo {
	size: number;
	mtimeMs: number;
	info: SessionInfo | null;
}

const READS_AT_ONCE = 10;
const cache = new Map<string, CachedInfo>();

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
export async function listAllSessionsCached(sessionDir?: string): Promise<SessionInfo[]> {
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
	const files = (await Promise.all(dirs.map(sessionFiles))).flat();
	const seen = new Set(files);
	for (const path of cache.keys()) if (!seen.has(path)) cache.delete(path);
	const infos: SessionInfo[] = [];
	for (let start = 0; start < files.length; start += READS_AT_ONCE) {
		const batch = files.slice(start, start + READS_AT_ONCE);
		const read = await Promise.all(
			batch.map(async (path) => {
				let stats: Stats;
				try {
					stats = await stat(path);
				} catch {
					cache.delete(path);
					return null;
				}
				const known = cache.get(path);
				if (known && known.size === stats.size && known.mtimeMs === stats.mtimeMs) return known.info;
				const info = await buildSessionInfo(path, undefined, stats);
				cache.set(path, { size: stats.size, mtimeMs: stats.mtimeMs, info });
				return info;
			}),
		);
		for (const info of read) if (info) infos.push(info);
	}
	return infos.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}
