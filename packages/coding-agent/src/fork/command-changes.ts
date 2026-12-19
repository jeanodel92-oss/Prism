/**
 * fork: what a model's `bash` command changed in the project, so `/files`
 * lists it and `/undo` restores it. Models write files with heredocs, scripts, `sed -i` and build tools as often as
 * with `write` and `edit`; checkpoints.ts only copied a file before those two tools.
 *
 * Inside a Git work tree, the project is snapshot before and after each command as a Git tree, the equivalent of
 * `git add -A` then `git write-tree`, through a private index (`GIT_INDEX_FILE`) and a private object folder
 * (`GIT_OBJECT_DIRECTORY`) under the session's checkpoint folder, with the repository's objects as an alternate. The
 * user's index, refs, HEAD, stash, configuration and objects are never written. The private index starts as a copy of
 * the user's index, so Git hashes only what differs from it (its stat cache), and is kept for the session. Comparing
 * the two trees gives the files created, changed and deleted, and the "before" tree holds the content `/undo` writes
 * back. What Git ignores (.gitignore: build outputs, node_modules) is not tracked, nor submodules' and nested
 * repositories' files. A file above `MAX_FILE_BYTES`, or past `MAX_SNAPSHOT_BYTES` hashed in one snapshot, is not
 * hashed: listed as changed when its size or time changed, never restored.
 *
 * Outside Git, a bounded walk of the project (size and modification time, `.git`, `node_modules` and the like left
 * out) lists created, changed and deleted files, which `/undo` cannot restore.
 *
 * Git runs on the host, never in the sandbox, through host-program.ts (no hooks, fsmonitor or repository filters). The
 * `commandChanges` setting (default on) turns it off; a session whose snapshots get slow turns it off by itself.
 * Background tasks the model starts are not tracked: they run alongside later commands, so no before/after pair
 * belongs to them.
 *
 * The private folder holds plain (zlib) copies of the files that differ from the user's index, unlike /undo's backups,
 * which are encrypted (secrets.md): checkpoints.ts seals the "before" content of a command's changes as soon as the
 * command ends, so /undo, after a resume too, never reads this folder. It is the maintainer's alone (folders 0700, files
 * 0600, whatever the umask or the repository's `core.sharedRepository`), emptied at the end of each prompt run (owner,
 * 2026-12-15: between runs it keeps no earlier content of a file; the next run's first snapshot hashes the files that
 * differ from the user's index again), removed when the session ends, and a crashed session's is removed when the next
 * session starts (pruneOrphanCommandGit).
 *
 * One tracker per session, shared by the checkpoints and files modules: the first one that asks takes the snapshot,
 * the other gets the same result.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	type Dirent,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { getAgentDir } from "../config.ts";
import type { ExtensionContext } from "../core/extensions/types.ts";
import { checkpointDir } from "./checkpoints.ts";
import { readGlobalSetting, saveGlobalSetting } from "./global-settings.ts";
import { hostGit } from "./host-program.ts";
import { fill, t } from "./i18n/index.ts";
import { takeProcessLock } from "./process-lock.ts";
import { realPath } from "./real-path.ts";
import { type SettingsSection, setSettingsSection, settingsSections } from "./settings-sections.ts";

export const COMMAND_CHANGES_SETTING = "commandChanges";
/** A file larger than this is not hashed: listed, never restored (the checkpoints' own limit). */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** The most file content one snapshot hashes; the files past it are treated as too large. */
export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
/** Above this many changed paths in one snapshot, the command is not tracked (a generated tree, not files to undo). */
export const MAX_CHANGED_PATHS = 5000;
/** The most files the walk outside Git reads; a larger project is not tracked. */
export const MAX_WALK_FILES = 20000;
/** Folders the walk outside Git does not enter. */
const WALK_SKIP = new Set([
	".git",
	".hg",
	".svn",
	"node_modules",
	".venv",
	"venv",
	"__pycache__",
	".cache",
	".tox",
	".mypy_cache",
	".pytest_cache",
	".gradle",
	".next",
	".nuxt",
]);
/** A snapshot slower than this, twice in a row, turns tracking off for the session. */
export const SLOW_SNAPSHOT_MS = 1500;
/** The private object folder is emptied, between commands, once roughly this much was hashed into it. */
const MAX_PRIVATE_BYTES = 256 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15000;
const MAX_GIT_OUTPUT = MAX_SNAPSHOT_BYTES + 16 * 1024 * 1024;

export type ChangeKind = "created" | "changed" | "deleted";

export interface CommandChange {
	/** Absolute path, under the session's folder as the tools name it. */
	path: string;
	/** The same file with no link on the way (Git never goes through a link inside the work tree). */
	real: string;
	kind: ChangeKind;
	/** Git mode: the file before the command, when /undo can write it back (`changed`, `deleted`). */
	before?: { oid: string; mode: number };
	/** Why /undo cannot restore this change (translated), when it cannot. */
	unrestorable?: string;
}

export interface CommandChanges {
	mode: "git" | "walk";
	changes: CommandChange[];
}

interface Repo {
	/** The work tree's top, real path. */
	top: string;
	/** The session folder relative to `top`, with `/` and a trailing `/`, or "". */
	prefix: string;
	/** The user's index, copied once into the private one. */
	index: string;
	/** The repository's object folder, the private store's alternate. */
	objects: string;
}

interface GitSnapshot {
	tree: string;
	/** Files not hashed (too large), repository-relative, with their size and time. */
	skipped: Map<string, string>;
}

type Snapshot = { kind: "git"; snap: GitSnapshot } | { kind: "walk"; files: Map<string, string> };

export interface CommandChangeTracker {
	/** Starts a session: finds the repository and warms the private index in the background. */
	start(ctx: ExtensionContext): void;
	/** Takes the snapshot before the command `id`; resolves once it is taken. */
	before(id: string, ctx: ExtensionContext): Promise<void>;
	/** What the command `id` changed, or undefined when it was not tracked. */
	after(id: string, ctx: ExtensionContext): Promise<CommandChanges | undefined>;
	/** The content of "before" blobs (Git mode), by object id; a missing one is left out. */
	read(oids: readonly string[]): Promise<Map<string, Buffer>>;
	/** One line for /undo saying what commands' changes it covers, translated. */
	note(): string;
	/** The turn ended: a call blocked before it ran never gets its "after". */
	endTurn(): void;
	/**
	 * The prompt run ended (agent_end): the private folder is emptied, so between runs it holds no copy of a file's
	 * earlier content. Every "before" content a checkpoint needed was read and sealed during the
	 * run, in the command's tool_result.
	 */
	endRun(): void;
	/** Drops the session's private Git folder. */
	stop(): void;
}

const trackers = new WeakMap<ExtensionContext["sessionManager"], CommandChangeTracker>();
/** Private Git folders held by live sessions in this process: never pruned while active. */
const activeGitDirs = new Set<string>();

/**
 * Removes orphaned `command-git` folders left under `checkpointsRoot` by sessions whose process crashed (SIGKILL,
 * power loss). A session whose `command-git.lock` is held by a live process, or that is active in this process, is
 * never touched.
 */
export function pruneOrphanCommandGit(checkpointsRoot = join(getAgentDir(), "checkpoints")): void {
	let entries: Dirent[];
	try {
		entries = readdirSync(checkpointsRoot, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const sessionDir = join(checkpointsRoot, entry.name);
		const candidate = join(sessionDir, "command-git");
		if (activeGitDirs.has(candidate)) continue;
		const lockFile = join(sessionDir, "command-git.lock");
		let stat: ReturnType<typeof lstatSync> | undefined;
		try {
			stat = lstatSync(candidate, { throwIfNoEntry: false });
		} catch {
			continue;
		}
		if (stat?.isSymbolicLink()) continue;
		if (!stat) {
			try {
				if (lstatSync(lockFile, { throwIfNoEntry: false })?.isFile()) takeProcessLock(lockFile)?.();
			} catch {
				// best-effort cleanup of a stray lock file
			}
			continue;
		}
		if (!stat.isDirectory()) continue;
		let release: (() => void) | undefined;
		try {
			release = takeProcessLock(lockFile);
		} catch {
			continue;
		}
		if (!release) continue;
		try {
			rmSync(candidate, { recursive: true, force: true });
		} catch {
			// best-effort cleanup
		} finally {
			release();
		}
		if (entry.name.startsWith("command-")) {
			try {
				rmdirSync(sessionDir);
			} catch {
				// keep if anything else lives there
			}
		}
	}
}

/** The session's tracker, made at its first use. */
export function commandChangeTracker(ctx: ExtensionContext): CommandChangeTracker {
	let tracker = trackers.get(ctx.sessionManager);
	if (!tracker) {
		tracker = createTracker(ctx);
		trackers.set(ctx.sessionManager, tracker);
	}
	return tracker;
}

/** Whether the `commandChanges` setting leaves tracking on (default). */
export function commandChangesEnabled(agentDir = getAgentDir()): boolean {
	return readGlobalSetting(COMMAND_CHANGES_SETTING, agentDir) !== false;
}

/** Runs Git with `env`, `input` on its standard input; its output, or a rejection naming what failed. */
function runGit(
	git: { program: string; options: string[] },
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	input?: string,
): Promise<Buffer> {
	return new Promise((resolvePromise, reject) => {
		let child: ChildProcess;
		try {
			child = spawn(git.program, [...git.options, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		} catch (error) {
			reject(error);
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		let errorText = "";
		let failure: Error | undefined;
		const timer = setTimeout(() => {
			failure = new Error(`git ${args[0]} timed out`);
			child.kill("SIGKILL");
		}, GIT_TIMEOUT_MS);
		child.stdout?.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_GIT_OUTPUT) {
				failure = new Error(`git ${args[0]} printed too much`);
				child.kill("SIGKILL");
				return;
			}
			chunks.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (errorText.length < 2000) errorText += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			failure ??= error;
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (failure) reject(failure);
			else if (code !== 0) reject(new Error(`git ${args[0]} failed (${code}): ${errorText.trim()}`));
			else resolvePromise(Buffer.concat(chunks));
		});
		child.stdin?.on("error", () => {});
		child.stdin?.end(input ?? "");
	});
}

/** The file's size and time as one string, or undefined when nothing is there. */
function stampOf(path: string): string | undefined {
	try {
		const stat = lstatSync(path);
		return `${stat.size}:${stat.mtimeMs}`;
	} catch {
		return undefined;
	}
}

async function stampOfAsync(path: string): Promise<string | undefined> {
	try {
		const stat = await lstat(path);
		return `${stat.size}:${stat.mtimeMs}`;
	} catch {
		return undefined;
	}
}

/**
 * Regular files and links under `root`, by path relative to it, with their size and time; undefined past `limit`
 * files. Links are not followed; the folders of WALK_SKIP are not entered.
 */
export function walkProject(root: string, limit = MAX_WALK_FILES): Map<string, string> | undefined {
	const files = new Map<string, string>();
	const pending = [""];
	while (pending.length > 0) {
		const dir = pending.pop()!;
		let entries: Dirent[];
		try {
			entries = readdirSync(join(root, dir), { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
			if (entry.isDirectory()) {
				if (!WALK_SKIP.has(entry.name)) pending.push(rel);
				continue;
			}
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			const stamp = stampOf(join(root, rel));
			if (stamp === undefined) continue;
			files.set(rel, stamp);
			if (files.size > limit) return undefined;
		}
	}
	return files;
}

/**
 * Asynchronous equivalent of {@link walkProject}: uses `fs/promises` and yields periodically so large projects
 * outside Git do not block the event loop. Produces the same entries and cutoff as {@link walkProject}.
 */
export async function walkProjectAsync(root: string, limit = MAX_WALK_FILES): Promise<Map<string, string> | undefined> {
	const files = new Map<string, string>();
	const pending = [""];
	let steps = 0;
	while (pending.length > 0) {
		const dir = pending.pop()!;
		let entries: Dirent[];
		try {
			entries = await readdir(join(root, dir), { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
			if (entry.isDirectory()) {
				if (!WALK_SKIP.has(entry.name)) pending.push(rel);
				continue;
			}
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			const stamp = await stampOfAsync(join(root, rel));
			if (stamp === undefined) continue;
			files.set(rel, stamp);
			if (files.size > limit) return undefined;
			if (++steps % 64 === 0) await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
		}
	}
	return files;
}

/** The files created, changed and deleted between two walks. */
export function walkChanges(
	before: ReadonlyMap<string, string>,
	after: ReadonlyMap<string, string>,
): { rel: string; kind: ChangeKind }[] {
	const changes: { rel: string; kind: ChangeKind }[] = [];
	for (const [rel, stamp] of after) {
		const old = before.get(rel);
		if (old === undefined) changes.push({ rel, kind: "created" });
		else if (old !== stamp) changes.push({ rel, kind: "changed" });
	}
	for (const rel of before.keys()) if (!after.has(rel)) changes.push({ rel, kind: "deleted" });
	return changes;
}

/** Entries of `git diff-tree -r -z --raw`: `:<old mode> <new mode> <old id> <new id> <status>\0<path>\0`. */
export function parseRawDiff(
	out: string,
): { oldMode: number; newMode: number; oldOid: string; status: string; path: string }[] {
	const fields = out.split("\0");
	const records: { oldMode: number; newMode: number; oldOid: string; status: string; path: string }[] = [];
	for (let at = 0; at + 1 < fields.length; at += 2) {
		const head = fields[at]!;
		if (!head.startsWith(":")) break;
		const [oldMode, newMode, oldOid, , status] = head.slice(1).split(" ");
		records.push({
			oldMode: Number.parseInt(oldMode ?? "0", 8),
			newMode: Number.parseInt(newMode ?? "0", 8),
			oldOid: oldOid ?? "",
			status: (status ?? "").charAt(0),
			path: fields[at + 1]!,
		});
	}
	return records;
}

const GITLINK = 0o160000;
const SYMLINK = 0o120000;

function createTracker(first: ExtensionContext): CommandChangeTracker {
	let cwd = first.cwd;
	let checkpointsRoot = join(getAgentDir(), "checkpoints");
	let fallbackBase = false;
	let base = checkpointDir(first.sessionManager) ?? join(checkpointsRoot, `command-${randomUUID()}`);
	fallbackBase = checkpointDir(first.sessionManager) === undefined;
	let gitDir = join(base, "command-git");
	let lockFile = join(base, "command-git.lock");
	let releaseLock: (() => void) | undefined;
	let repo: Repo | undefined | null; // null: looked for, none (walk mode)
	let found: Promise<void> | undefined;
	let enabled = true;
	/** Why tracking stopped for this session, once said. */
	let stopped: string | undefined;
	let slow = 0;
	let hashed = 0;
	let warned = false;
	const befores = new Map<string, Promise<Snapshot | undefined>>();
	const afters = new Map<string, Promise<CommandChanges | undefined>>();
	let queue: Promise<unknown> = Promise.resolve();
	/** Git runs on the private index one command at a time. */
	const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
		const run = queue.then(work, work);
		queue = run.catch(() => {});
		return run;
	};

	const privateIndex = () => join(gitDir, "index");
	const privateObjects = () => join(gitDir, "objects");
	const envFor = (found: Repo): NodeJS.ProcessEnv => ({
		...process.env,
		GIT_INDEX_FILE: privateIndex(),
		GIT_OBJECT_DIRECTORY: privateObjects(),
		// A path holding the list separator is given quoted, as Git reads it.
		GIT_ALTERNATE_OBJECT_DIRECTORIES:
			found.objects.includes(delimiter) || found.objects.startsWith('"')
				? JSON.stringify(found.objects)
				: found.objects,
		GIT_LITERAL_PATHSPECS: "1",
		GIT_TERMINAL_PROMPT: "0",
	});
	/**
	 * Git as Prism runs it on the host; optional locks are allowed, they only write the private index. The objects and
	 * the index it writes are the maintainer's alone (0600, folders 0700), even in a repository shared with a group.
	 */
	const gitFor = (top: string) => {
		const git = hostGit(top);
		return git
			? {
					program: git.program,
					options: [...git.options.filter((o) => o !== "--no-optional-locks"), "-c", "core.sharedRepository=0600"],
				}
			: undefined;
	};

	const resetPrivate = (found: Repo): boolean => {
		if (!releaseLock) {
			mkdirSync(base, { recursive: true, mode: 0o700 });
			let acquired = takeProcessLock(lockFile);
			if (!acquired) {
				const fallback = join(checkpointsRoot, `command-${randomUUID()}`);
				mkdirSync(fallback, { recursive: true, mode: 0o700 });
				const fallbackLock = join(fallback, "command-git.lock");
				acquired = takeProcessLock(fallbackLock);
				if (acquired) {
					base = fallback;
					gitDir = join(fallback, "command-git");
					lockFile = fallbackLock;
					fallbackBase = true;
				}
			}
			if (!acquired) return false;
			releaseLock = acquired;
			activeGitDirs.add(gitDir);
		}
		rmSync(gitDir, { recursive: true, force: true });
		mkdirSync(privateObjects(), { recursive: true, mode: 0o700 });
		hashed = 0;
		try {
			// The user's index as a stat cache: what it already matches is not hashed again. The copy keeps its mode.
			copyFileSync(found.index, privateIndex());
			chmodSync(privateIndex(), 0o600);
		} catch {
			// No index yet (no commit, nothing added): Git starts from an empty one.
		}
		return true;
	};

	async function findRepo(ctx: ExtensionContext): Promise<void> {
		const git = gitFor(ctx.cwd);
		if (!git) {
			repo = null;
			return;
		}
		try {
			const out = (
				await runGit(
					git,
					["rev-parse", "--show-toplevel", "--show-prefix", "--git-path", "index", "--git-path", "objects"],
					ctx.cwd,
					process.env,
				)
			)
				.toString("utf8")
				.split("\n");
			const [top, prefix, index, objects] = out;
			if (!top) throw new Error("not a work tree");
			const found: Repo = {
				top: realPath(top),
				prefix: prefix ?? "",
				index: resolve(ctx.cwd, index ?? ""),
				objects: resolve(ctx.cwd, objects ?? ""),
			};
			// A project Git ignores as a whole (inside a home folder kept in Git) is walked instead.
			if (found.prefix !== "") {
				const ignored = await runGit(
					git,
					["check-ignore", "-q", "--", found.prefix.replace(/\/$/, "")],
					found.top,
					process.env,
				).then(
					() => true,
					() => false,
				);
				if (ignored) {
					repo = null;
					return;
				}
			}
			const locked = await exclusive(async () => resetPrivate(found));
			repo = locked ? found : null;
		} catch {
			repo = null;
		}
	}

	async function gitSnapshot(found: Repo): Promise<GitSnapshot> {
		const git = gitFor(found.top);
		if (!git) throw new Error("git is not available on the host");
		const env = envFor(found);
		const scope = found.prefix === "" ? "." : found.prefix.replace(/\/$/, "");
		const status = (
			await runGit(
				git,
				[
					"status",
					"--porcelain=v1",
					"-z",
					"--untracked-files=all",
					"--ignore-submodules=all",
					"--no-renames",
					"--",
					scope,
				],
				found.top,
				env,
			)
		).toString("utf8");
		const entries = status.split("\0");
		const update: string[] = [];
		const skipped = new Map<string, string>();
		let budget = MAX_SNAPSHOT_BYTES;
		let candidates = 0;
		for (let at = 0; at < entries.length; at++) {
			const entry = entries[at]!;
			if (entry.length < 4) continue;
			// A rename or copy (not shown with --no-renames, kept safe) is followed by its original path.
			if (entry[0] === "R" || entry[0] === "C") at++;
			// The work tree's side: what changed since the private index last took it.
			if (entry[1] === " ") continue;
			const rel = entry.slice(3);
			// A nested repository: its files are its own.
			if (rel.endsWith("/")) continue;
			candidates += 1;
			if (candidates > MAX_CHANGED_PATHS) throw new Error("too many changed files");
			let stat: ReturnType<typeof lstatSync> | undefined;
			try {
				stat = lstatSync(join(found.top, rel));
			} catch {
				stat = undefined;
			}
			if (!stat) {
				update.push(rel); // gone: --remove takes it out
				continue;
			}
			if (stat.isSymbolicLink()) {
				update.push(rel);
				continue;
			}
			if (!stat.isFile()) continue;
			if (stat.size > MAX_FILE_BYTES || stat.size > budget) {
				skipped.set(rel, `${stat.size}:${stat.mtimeMs}`);
				continue;
			}
			budget -= stat.size;
			hashed += stat.size;
			update.push(rel);
		}
		if (update.length > 0) {
			await runGit(
				git,
				["update-index", "--add", "--remove", "--replace", "-z", "--stdin"],
				found.top,
				env,
				`${update.join("\0")}\0`,
			);
		}
		const tree = (await runGit(git, ["write-tree"], found.top, env)).toString("utf8").trim();
		if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error("git write-tree gave no tree");
		return { tree, skipped };
	}

	/** Takes one snapshot, timed; turns tracking off after two slow ones. */
	async function snapshot(ctx: ExtensionContext, warmUp = false): Promise<Snapshot | undefined> {
		if (!enabled || stopped) return undefined;
		await found;
		const started = performance.now();
		let result: Snapshot | undefined;
		try {
			if (repo) {
				const current = repo;
				result = { kind: "git", snap: await exclusive(() => gitSnapshot(current)) };
			} else {
				const files = await walkProjectAsync(cwd);
				result = files ? { kind: "walk", files } : undefined;
			}
		} catch {
			result = undefined;
		}
		const cost = Math.round(performance.now() - started);
		if (!warmUp) {
			slow = cost > SLOW_SNAPSHOT_MS ? slow + 1 : 0;
			if (slow >= 2 && !stopped) {
				stopped = fill(
					"Files changed by commands are no longer tracked in this session: a snapshot of the project took {0} ms.",
					String(cost),
				);
				ctx.ui.notify(stopped, "warning");
			}
		}
		return result;
	}

	const toChange = (found: Repo, rel: string, kind: ChangeKind): CommandChange => ({
		path: join(cwd, rel.slice(found.prefix.length)),
		real: join(found.top, rel),
		kind,
	});

	async function compare(ctx: ExtensionContext, first: Snapshot, last: Snapshot): Promise<CommandChanges | undefined> {
		if (first.kind === "walk" && last.kind === "walk") {
			const reason = t("changed by a command outside a Git repository");
			const changes = walkChanges(first.files, last.files).map(({ rel, kind }) => ({
				path: join(cwd, rel),
				real: join(realPath(cwd), rel),
				kind,
				unrestorable: reason,
			}));
			if (changes.length > 0 && !warned) {
				warned = true;
				ctx.ui.notify(
					t("Outside a Git repository, /files lists the files commands change, but /undo cannot restore them."),
					"info",
				);
			}
			return { mode: "walk", changes };
		}
		if (first.kind !== "git" || last.kind !== "git" || !repo) return undefined;
		const found = repo;
		const before = first.snap;
		const after = last.snap;
		const changes: CommandChange[] = [];
		const seen = new Set<string>();
		const tooLarge = fill("larger than {0} MB, or past the snapshot's limit", String(MAX_FILE_BYTES / 1024 / 1024));
		if (before.tree !== after.tree) {
			const git = gitFor(found.top);
			if (!git) return undefined;
			const out = (
				await exclusive(() =>
					runGit(
						git,
						["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", before.tree, after.tree],
						found.top,
						envFor(found),
					),
				)
			).toString("utf8");
			for (const record of parseRawDiff(out)) {
				if (!record.path.startsWith(found.prefix)) continue;
				if (record.oldMode === GITLINK || record.newMode === GITLINK) continue;
				seen.add(record.path);
				const kind: ChangeKind = record.status === "A" ? "created" : record.status === "D" ? "deleted" : "changed";
				const change = toChange(found, record.path, kind);
				if (before.skipped.has(record.path)) {
					// Its earlier content was never hashed: the tree's older copy is not what the command changed.
					changes.push({ ...change, kind: kind === "created" ? "changed" : kind, unrestorable: tooLarge });
				} else if (kind !== "created" && record.oldMode === SYMLINK) {
					changes.push({ ...change, unrestorable: t("a symbolic link") });
				} else if (kind === "created") changes.push(change);
				else changes.push({ ...change, before: { oid: record.oldOid, mode: record.oldMode & 0o777 } });
			}
		}
		// Files too large to hash: created when absent before (neither in before.skipped nor in before.tree),
		// otherwise changed when their size or time did.
		const newLarge: string[] = [];
		for (const rel of after.skipped.keys()) {
			if (!seen.has(rel) && !before.skipped.has(rel)) newLarge.push(rel);
		}
		const existedInBeforeTree = new Set<string>();
		if (newLarge.length > 0) {
			const git = gitFor(found.top);
			if (git) {
				try {
					const out = (
						await exclusive(() =>
							runGit(
								git,
								["ls-tree", "-r", "--name-only", "-z", before.tree, "--", ...newLarge],
								found.top,
								envFor(found),
							),
						)
					).toString("utf8");
					for (const name of out.split("\0")) if (name.length > 0) existedInBeforeTree.add(name);
				} catch {
					// If ls-tree fails, fall back conservatively to treating as changed.
					for (const rel of newLarge) existedInBeforeTree.add(rel);
				}
			}
		}
		for (const [rel, stamp] of after.skipped) {
			if (seen.has(rel) || before.skipped.get(rel) === stamp) continue;
			seen.add(rel);
			const kind: ChangeKind = before.skipped.has(rel) || existedInBeforeTree.has(rel) ? "changed" : "created";
			changes.push({ ...toChange(found, rel, kind), unrestorable: tooLarge });
		}
		for (const rel of before.skipped.keys()) {
			if (seen.has(rel) || after.skipped.has(rel)) continue;
			const gone = stampOf(join(found.top, rel)) === undefined;
			changes.push({ ...toChange(found, rel, gone ? "deleted" : "changed"), unrestorable: tooLarge });
		}
		return { mode: "git", changes };
	}

	let section: SettingsSection | undefined;
	const tracker: CommandChangeTracker = {
		start(ctx) {
			// Both modules start the session: one search, one warm-up.
			if (found) return;
			cwd = ctx.cwd;
			checkpointsRoot = join(getAgentDir(), "checkpoints");
			const sessionDir = checkpointDir(ctx.sessionManager);
			base = sessionDir ?? join(checkpointsRoot, `command-${randomUUID()}`);
			fallbackBase = sessionDir === undefined;
			gitDir = join(base, "command-git");
			lockFile = join(base, "command-git.lock");
			pruneOrphanCommandGit();
			enabled = commandChangesEnabled();
			stopped = undefined;
			slow = 0;
			warned = false;
			befores.clear();
			afters.clear();
			section = {
				domain: "conversation",
				items: () => [
					{
						id: "command-changes",
						label: "Track files changed by commands",
						description:
							"Snapshots the project around each command the model runs, so /files lists the files it created, changed or deleted and /undo restores them. Inside a Git repository only; files Git ignores (build outputs, node_modules) are not tracked. Outside Git, the files are listed but cannot be restored.",
						currentValue: enabled ? "on" : "off",
						values: ["on", "off"],
					},
				],
				onChange: (id, value) => {
					if (id !== "command-changes") return;
					try {
						saveGlobalSetting([COMMAND_CHANGES_SETTING], value === "on");
						enabled = value === "on";
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					}
				},
			};
			setSettingsSection("command-changes", section);
			found = findRepo(ctx);
			if (enabled) void found.then(() => snapshot(ctx, true));
		},
		before(id, ctx) {
			let pending = befores.get(id);
			if (!pending) {
				// A provider may give the same call id again in a later turn: that call's answer is not this one's.
				afters.delete(id);
				pending = (async () => {
					await found;
					// A repository made during the session (`git init`) is used from the next command on.
					if (repo === null && enabled && existsSync(join(cwd, ".git"))) {
						found = findRepo(ctx);
						await found;
					}
					// Emptied between commands only, when no other command waits for its "after".
					if (repo && hashed > MAX_PRIVATE_BYTES && befores.size <= 1) {
						const current = repo;
						await exclusive(async () => resetPrivate(current));
					}
					return snapshot(ctx);
				})();
				befores.set(id, pending);
			}
			return pending.then(() => undefined);
		},
		after(id, ctx) {
			let pending = afters.get(id);
			if (!pending) {
				const first = befores.get(id);
				befores.delete(id);
				pending = (async () => {
					const start = await first;
					if (!start) return undefined;
					const end = await snapshot(ctx);
					if (!end) return undefined;
					try {
						return await compare(ctx, start, end);
					} catch {
						return undefined;
					}
				})();
				afters.set(id, pending);
				// Both modules ask once; the oldest answers go.
				while (afters.size > 16) afters.delete(afters.keys().next().value as string);
			}
			return pending;
		},
		async read(oids) {
			const contents = new Map<string, Buffer>();
			const found = repo;
			const git = found ? gitFor(found.top) : undefined;
			if (!found || !git || oids.length === 0) return contents;
			const out = await exclusive(() =>
				runGit(git, ["cat-file", "--batch"], found.top, envFor(found), `${oids.join("\n")}\n`),
			);
			let at = 0;
			while (at < out.length) {
				const end = out.indexOf(10, at);
				if (end < 0) break;
				const [oid, type, size] = out.subarray(at, end).toString("utf8").split(" ");
				at = end + 1;
				if (type !== "blob" || size === undefined) continue;
				const length = Number(size);
				contents.set(oid!, Buffer.from(out.subarray(at, at + length)));
				at += length + 1;
			}
			return contents;
		},
		note() {
			if (!enabled) return t("Files changed by commands are not tracked (setting off).");
			if (stopped) return stopped;
			if (repo === null)
				return t("Outside a Git repository, files changed by commands are listed in /files but not restored.");
			return t("Files changed by commands are restored too, except those Git ignores.");
		},
		endTurn() {
			befores.clear();
		},
		endRun() {
			const current = repo;
			if (!current || hashed === 0) return;
			// After the Git commands still queued (a checkpoint's read of "before" contents included).
			void exclusive(async () => {
				if (repo === current && befores.size === 0) resetPrivate(current);
			});
		},
		stop() {
			if (!found) return;
			found = undefined;
			befores.clear();
			afters.clear();
			if (section && settingsSections().includes(section)) setSettingsSection("command-changes", undefined);
			const dir = gitDir;
			const dirBase = base;
			const isFallback = fallbackBase;
			const release = releaseLock;
			releaseLock = undefined;
			repo = undefined;
			// After the Git commands still running, before the next session's first one.
			// Only the lock holder may remove the private Git folder.
			if (!release) return;
			void exclusive(async () => {
				try {
					rmSync(dir, { recursive: true, force: true });
				} finally {
					activeGitDirs.delete(dir);
					release();
					if (isFallback) {
						try {
							rmdirSync(dirBase);
						} catch {
							// Not empty or already gone.
						}
					}
				}
			});
		},
	};
	return tracker;
}
