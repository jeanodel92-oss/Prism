// fork: the files a model's `bash` command created, changed or deleted are
// listed in /files and restored by /undo and /checkpoints, through snapshots that never write the user's repository.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import checkpoints, { checkpointDir, checkpointPanel } from "../src/fork/checkpoints.ts";
import {
	type CommandChange,
	commandChangeTracker,
	MAX_FILE_BYTES,
	pruneOrphanCommandGit,
	walkChanges,
	walkProject,
	walkProjectAsync,
} from "../src/fork/command-changes.ts";
import fileBrowser from "../src/fork/file-browser.ts";
import permissionsExtension from "../src/fork/permissions.ts";
import { processStamp } from "../src/fork/process-lock.ts";
import { producedFiles } from "../src/fork/produced-files.ts";
import { findBwrap, removeSessionTmpDir } from "../src/fork/sandbox/runtime.ts";
import { createHarness, createTestUiContext, type Harness } from "./suite/harness.ts";

const GIT_ENV = {
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.invalid",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.invalid",
};

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** Every file under `dir` with a hash of its content and its time: a repository's metadata, to see it untouched. */
function fingerprint(dir: string): Map<string, string> {
	const files = new Map<string, string>();
	const walk = (at: string) => {
		for (const name of readdirSync(at)) {
			const path = join(at, name);
			const stat = lstatSync(path);
			if (stat.isDirectory()) walk(path);
			else
				files.set(
					path,
					`${createHash("sha256").update(readFileSync(path)).digest("hex")} ${stat.mtimeMs} ${stat.mode}`,
				);
		}
	};
	walk(dir);
	return files;
}

function setEnv(home: string) {
	vi.stubEnv("HOME", home);
	vi.stubEnv(ENV_AGENT_DIR, home);
	vi.stubEnv("PRISM_SECRET_SERVICE", "off");
	for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
	for (const [key, value] of Object.entries(GIT_ENV)) vi.stubEnv(key, value);
}

describe("fork: files changed by commands", () => {
	let home: string;
	const harnesses: Harness[] = [];
	let notices: string[];

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "prism-command-changes-"));
		setEnv(home);
		notices = [];
	});
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
		}
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	});

	async function engine(options: { repo?: "commit" | "empty"; setup?: (cwd: string) => void } = {}) {
		const harness = await createHarness({ extensionFactories: [checkpoints, fileBrowser] });
		harnesses.push(harness);
		const cwd = harness.tempDir;
		if (options.repo) git(cwd, "init", "-q", "-b", "main");
		options.setup?.(cwd);
		if (options.repo === "commit") {
			git(cwd, "add", "-A");
			git(cwd, "commit", "-qm", "initial");
		}
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notices.push(message) }),
		});
		const ctx = () => harness.session.extensionRunner.createContext();
		const panel = () => checkpointPanel(ctx())!;
		const turns = () =>
			panel()
				.snapshot()
				.turns.map((entry) => entry.turn);
		const restore = async (turn: number) => panel().restore(turn, panel().preview(turn).revision);
		const produced = () => producedFiles(harness.sessionManager.getBranch());
		/** One model turn per command. */
		const bash = async (...commands: string[]) => {
			harness.setResponses([
				...commands.map((command) =>
					fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" }),
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");
		};
		return { harness, cwd, ctx, panel, turns, restore, produced, bash };
	}

	it("restores the files a command created, changed and deleted in a Git repository", async () => {
		const { cwd, panel, turns, restore, produced, bash } = await engine({
			repo: "commit",
			setup: (dir) => {
				writeFileSync(join(dir, "tracked.txt"), "v0\n");
				writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho hi\n");
				chmodSync(join(dir, "run.sh"), 0o755);
			},
		});
		// Untracked before the command, changed by it: restored from the snapshot too.
		writeFileSync(join(cwd, "notes.txt"), "u0\n");
		await bash("echo v1 > tracked.txt && echo u1 > notes.txt && rm run.sh && mkdir -p out && echo n > out/made.txt");
		expect(readFileSync(join(cwd, "tracked.txt"), "utf8")).toBe("v1\n");

		const [turn] = turns();
		const plan = panel().preview(turn!);
		expect(Object.fromEntries(plan.files.map((file) => [file.path, file.action]))).toEqual({
			[join(cwd, "tracked.txt")]: "restore",
			[join(cwd, "notes.txt")]: "restore",
			[join(cwd, "run.sh")]: "restore",
			[join(cwd, "out", "made.txt")]: "delete",
		});
		expect(plan.skipped).toEqual([]);
		expect(plan.note).toContain("restored too");

		// /files lists them as made by a command, the deleted one included.
		const listed = Object.fromEntries(
			produced()
				.filter((file) => file.source === "bash")
				.map((file) => [file.path, file.change]),
		);
		expect(listed).toEqual({
			[join(cwd, "tracked.txt")]: "changed",
			[join(cwd, "notes.txt")]: "changed",
			[join(cwd, "run.sh")]: "deleted",
			[join(cwd, "out", "made.txt")]: "created",
		});

		const result = await restore(turn!);
		expect(result).toEqual({ restored: 3, removed: 1, failed: [] });
		expect(readFileSync(join(cwd, "tracked.txt"), "utf8")).toBe("v0\n");
		expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("u0\n");
		expect(readFileSync(join(cwd, "run.sh"), "utf8")).toBe("#!/bin/sh\necho hi\n");
		expect(statSync(join(cwd, "run.sh")).mode & 0o777).toBe(0o755);
		expect(existsSync(join(cwd, "out", "made.txt"))).toBe(false);
	});

	it("keeps the order of write, edit and command checkpoints in one turn and across turns", async () => {
		const { harness, cwd, turns, restore } = await engine({
			repo: "commit",
			setup: (dir) => writeFileSync(join(dir, "f.txt"), "o\n"),
		});
		harness.session.agent.toolExecution = "sequential";
		// One turn: write, then a command over the written file, then an edit of the command's result.
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("write", { path: "f.txt", content: "w1\n" }),
					fauxToolCall("bash", { command: "echo b1 > f.txt && echo g > g.txt" }),
					fauxToolCall("edit", { path: "f.txt", edits: [{ oldText: "b1", newText: "e1" }] }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(readFileSync(join(cwd, "f.txt"), "utf8")).toBe("e1\n");
		const [one] = turns();
		expect((await restore(one!)).failed).toEqual([]);
		expect(readFileSync(join(cwd, "f.txt"), "utf8")).toBe("o\n");
		expect(existsSync(join(cwd, "g.txt"))).toBe(false);

		// Across turns: a command, then a write; rewinding one turn at a time walks back through both.
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo b2 > f.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "f.txt", content: "w2\n" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const [last, first] = turns();
		await restore(last!);
		expect(readFileSync(join(cwd, "f.txt"), "utf8")).toBe("b2\n");
		await restore(first!);
		expect(readFileSync(join(cwd, "f.txt"), "utf8")).toBe("o\n");
	});

	it("restores a command's changes run in parallel with a write of the same turn", async () => {
		const { harness, cwd, turns, restore } = await engine({
			repo: "commit",
			setup: (dir) => {
				writeFileSync(join(dir, "a.txt"), "a0\n");
				writeFileSync(join(dir, "b.txt"), "b0\n");
			},
		});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", { command: "sleep 0.2; echo a1 > a.txt; echo b1 > b.txt" }),
					fauxToolCall("write", { path: "b.txt", content: "w\n" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		await restore(turns()[0]!);
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a0\n");
		expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("b0\n");
	});

	it("leaves the files Git ignores alone", async () => {
		const { cwd, panel, turns, restore, produced, bash } = await engine({
			repo: "commit",
			setup: (dir) => writeFileSync(join(dir, ".gitignore"), "build/\n*.log\n"),
		});
		await bash("mkdir build && echo x > build/out.js && echo l > run.log && echo k > kept.txt");
		const [turn] = turns();
		expect(
			panel()
				.preview(turn!)
				.files.map((file) => file.path),
		).toEqual([join(cwd, "kept.txt")]);
		expect(produced().map((file) => file.path)).toEqual([join(cwd, "kept.txt")]);
		await restore(turn!);
		expect(existsSync(join(cwd, "kept.txt"))).toBe(false);
		expect(readFileSync(join(cwd, "build", "out.js"), "utf8")).toBe("x\n");
		expect(readFileSync(join(cwd, "run.log"), "utf8")).toBe("l\n");
	});

	it("never writes the user's repository: objects go to a private folder, removed at the end", async () => {
		const { harness, cwd, turns, restore, bash } = await engine({
			repo: "commit",
			setup: (dir) => writeFileSync(join(dir, "a.txt"), "a0\n"),
		});
		writeFileSync(join(cwd, "draft.txt"), "draft\n");
		const before = fingerprint(join(cwd, ".git"));
		await bash("echo brand-new-content-1 > a.txt && echo brand-new-content-2 > b.txt && rm draft.txt");
		const store = join(checkpointDir(harness.sessionManager)!, "command-git", "objects");
		// The new contents never reached the user's repository; the private store is emptied once the run ends.
		const blob = git(cwd, "hash-object", "b.txt");
		expect(existsSync(join(cwd, ".git", "objects", blob.slice(0, 2), blob.slice(2)))).toBe(false);
		await vi.waitFor(() => expect(readdirSync(store)).toEqual([]));
		await restore(turns()[0]!);
		expect(readFileSync(join(cwd, "draft.txt"), "utf8")).toBe("draft\n");
		expect(fingerprint(join(cwd, ".git"))).toEqual(before);
		expect(git(cwd, "status", "--porcelain")).toBe("?? draft.txt");
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		await vi.waitFor(() => expect(existsSync(store)).toBe(false));
	});

	// Lot "sandbox": the private store holds plain copies, unlike /undo's encrypted backups (secrets.md). It is
	// the maintainer's alone, even in a repository shared with a group, removed at the session's end, and /undo after a resume
	// reads only the sealed backups.
	it("keeps the private store owner-only, removes it at the end, and undoes a command after a resume without it", async () => {
		const { harness, cwd, turns, restore, bash } = await engine({
			repo: "commit",
			setup: (dir) => {
				writeFileSync(join(dir, "a.txt"), "a0\n");
				git(dir, "config", "core.sharedRepository", "all");
			},
		});
		// Untracked: its content before the command exists nowhere but in the private store and the backup.
		writeFileSync(join(cwd, "draft.txt"), "draft-canary-before\n");
		chmodSync(join(cwd, ".git", "index"), 0o644);
		await bash("echo draft-canary-after > draft.txt");
		const base = checkpointDir(harness.sessionManager)!;
		const store = join(base, "command-git");
		const modes: string[] = [];
		const walk = (at: string) => {
			const stat = lstatSync(at);
			if (stat.mode & 0o077) modes.push(`${at} ${(stat.mode & 0o777).toString(8)}`);
			if (stat.isDirectory()) for (const name of readdirSync(at)) walk(join(at, name));
		};
		// Emptied once the run ended; what stays (folders, the index) is the maintainer's alone.
		await vi.waitFor(() => expect(readdirSync(join(store, "objects"))).toEqual([]));
		walk(store);
		expect(modes).toEqual([]);
		// The backup is sealed: no plain copy of the content outside the private store.
		const backups = readdirSync(base).filter((name) => name.endsWith(".snap"));
		expect(backups.length).toBeGreaterThan(0);
		for (const name of backups) expect(readFileSync(join(base, name)).includes("draft-canary-before")).toBe(false);

		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		await vi.waitFor(() => expect(existsSync(store)).toBe(false));
		// Resumed: a new private store, without the earlier content; /undo restores it from the backup.
		await harness.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
		const result = await restore(turns()[0]!);
		expect(result).toEqual({ restored: 1, removed: 0, failed: [] });
		expect(readFileSync(join(cwd, "draft.txt"), "utf8")).toBe("draft-canary-before\n");
	});

	// Owner, 2026-12-15: between prompt runs the private store keeps no earlier content of a file.
	it("empties the private store after each run and still tracks and undoes the next run's commands", async () => {
		const { harness, cwd, turns, restore, bash } = await engine({
			repo: "commit",
			setup: (dir) => writeFileSync(join(dir, "a.txt"), "a0\n"),
		});
		const objects = join(checkpointDir(harness.sessionManager)!, "command-git", "objects");
		writeFileSync(join(cwd, "draft.txt"), "draft-1\n");
		await bash("echo draft-2 > draft.txt");
		await vi.waitFor(() => expect(readdirSync(objects)).toEqual([]));
		await bash("echo draft-3 > draft.txt && echo a1 > a.txt");
		await vi.waitFor(() => expect(readdirSync(objects)).toEqual([]));
		// The newest run first: undoing it brings back the content the first run left, read from its sealed backup.
		const all = turns();
		expect(all.length).toBe(2);
		expect(await restore(all[0]!)).toEqual({ restored: 2, removed: 0, failed: [] });
		expect(readFileSync(join(cwd, "draft.txt"), "utf8")).toBe("draft-2\n");
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a0\n");
	});

	it("works in a repository without any commit", async () => {
		const { cwd, turns, restore, bash } = await engine({
			repo: "empty",
			setup: (dir) => writeFileSync(join(dir, "a.txt"), "a0\n"),
		});
		await bash("echo a1 > a.txt && echo b > b.txt");
		await restore(turns()[0]!);
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a0\n");
		expect(existsSync(join(cwd, "b.txt"))).toBe(false);
	});

	it("outside Git, lists the changes in /files and says /undo cannot restore them", async () => {
		const { cwd, produced, bash, harness } = await engine({
			setup: (dir) => {
				writeFileSync(join(dir, "keep.txt"), "k0\n");
				writeFileSync(join(dir, "gone.txt"), "g\n");
				mkdirSync(join(dir, "node_modules"));
			},
		});
		await bash("echo k1-longer > keep.txt && rm gone.txt && echo n > new.txt && echo m > node_modules/m.js");
		const files = Object.fromEntries(
			produced()
				.filter((file) => file.source === "bash")
				.map((file) => [file.path, [file.change, file.undoable]]),
		);
		expect(files).toEqual({
			[join(cwd, "keep.txt")]: ["changed", false],
			[join(cwd, "gone.txt")]: ["deleted", false],
			[join(cwd, "new.txt")]: ["created", false],
		});
		expect(notices.some((notice) => notice.includes("/undo cannot restore them"))).toBe(true);
		// Nothing /undo could wrongly restore or delete.
		expect(checkpointPanel(harness.session.extensionRunner.createContext())!.snapshot().turns).toEqual([]);
		expect(readFileSync(join(cwd, "keep.txt"), "utf8")).toBe("k1-longer\n");
		expect(commandChangeTracker(harness.session.extensionRunner.createContext()).note()).toContain(
			"Outside a Git repository",
		);
	});

	it("tracks nothing when the setting is off", async () => {
		writeFileSync(join(home, "settings.json"), JSON.stringify({ commandChanges: false }));
		const { turns, produced, bash, ctx } = await engine({
			repo: "commit",
			setup: (dir) => writeFileSync(join(dir, "a.txt"), "a0\n"),
		});
		await bash("echo a1 > a.txt");
		expect(turns()).toEqual([]);
		expect(produced()).toEqual([]);
		expect(commandChangeTracker(ctx()).note()).toContain("setting off");
	});

	it("stops tracking for the session when snapshots are slow", async () => {
		const bin = mkdtempSync(join(tmpdir(), "prism-slow-git-"));
		try {
			const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
			const { turns, bash } = await engine({
				repo: "commit",
				setup: (dir) => writeFileSync(join(dir, "a.txt"), "a0\n"),
			});
			// A git slower than the bound, from the first command on (the warm-up at start is not counted).
			writeFileSync(join(bin, "git"), `#!/bin/sh\nsleep 0.6\nexec '${realGit}' "$@"\n`);
			chmodSync(join(bin, "git"), 0o755);
			vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
			await bash("echo a1 > a.txt", "echo a2 > a.txt");
			expect(notices.some((notice) => notice.includes("no longer tracked in this session"))).toBe(true);
			// The second command, after the notice, has no checkpoint.
			expect(turns().length).toBeLessThanOrEqual(1);
		} finally {
			rmSync(bin, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("fork: the command change tracker", () => {
	let home: string;
	let root: string;
	const stops: (() => void)[] = [];
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "prism-command-tracker-"));
		root = mkdtempSync(join(tmpdir(), "prism-command-repo-"));
		setEnv(home);
	});
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	});

	/** A tracker for a session in `cwd`, and a way to run "a command" between its two snapshots. */
	function tracker(cwd: string) {
		const id = `t-${Math.random().toString(36).slice(2)}`;
		const ctx = {
			cwd,
			sessionManager: { getSessionId: () => id, getSessionFile: () => undefined },
			ui: { notify: () => {} },
		} as unknown as ExtensionContext;
		const tracked = commandChangeTracker(ctx);
		tracked.start(ctx);
		stops.push(() => tracked.stop());
		let call = 0;
		const around = async (command: () => void): Promise<CommandChange[]> => {
			const callId = `c${++call}`;
			await tracked.before(callId, ctx);
			command();
			return (await tracked.after(callId, ctx))?.changes ?? [];
		};
		return { tracked, around };
	}
	const summary = (changes: CommandChange[]) =>
		Object.fromEntries(changes.map((change) => [change.path, [change.kind, change.unrestorable ? "no" : "yes"]]));

	it("in a project that is a subfolder of the repository, tracks that folder only", async () => {
		git(root, "init", "-q");
		mkdirSync(join(root, "app"));
		writeFileSync(join(root, "app", "a.txt"), "a0\n");
		writeFileSync(join(root, "top.txt"), "t0\n");
		git(root, "add", "-A");
		git(root, "commit", "-qm", "init");
		const cwd = join(root, "app");
		const { tracked, around } = tracker(cwd);
		const changes = await around(() => {
			writeFileSync(join(cwd, "a.txt"), "a1\n");
			writeFileSync(join(root, "top.txt"), "t1\n");
		});
		expect(summary(changes)).toEqual({ [join(cwd, "a.txt")]: ["changed", "yes"] });
		const before = changes[0]!.before!;
		expect((await tracked.read([before.oid])).get(before.oid)?.toString()).toBe("a0\n");
	});

	it("does not restore files too large to snapshot, nor links, and removes a created link itself", async () => {
		git(root, "init", "-q");
		writeFileSync(join(root, "big.bin"), Buffer.alloc(MAX_FILE_BYTES + 1, 1));
		writeFileSync(join(root, "small.txt"), "s0\n");
		symlinkSync("small.txt", join(root, "link"));
		const { around } = tracker(root);
		const changes = await around(() => {
			writeFileSync(join(root, "big.bin"), Buffer.alloc(MAX_FILE_BYTES + 2, 2));
			writeFileSync(join(root, "small.txt"), "s1\n");
			rmSync(join(root, "link"));
			symlinkSync("big.bin", join(root, "link"));
			symlinkSync("small.txt", join(root, "new-link"));
		});
		expect(summary(changes)).toEqual({
			[join(root, "big.bin")]: ["changed", "no"],
			[join(root, "small.txt")]: ["changed", "yes"],
			[join(root, "link")]: ["changed", "no"],
			[join(root, "new-link")]: ["created", "yes"],
		});
		expect(readlinkSync(join(root, "new-link"))).toBe("small.txt");
	});

	it("leaves out a nested repository's files", async () => {
		git(root, "init", "-q");
		mkdirSync(join(root, "nested"));
		git(join(root, "nested"), "init", "-q");
		writeFileSync(join(root, "nested", "x.txt"), "x0\n");
		const { around } = tracker(root);
		const changes = await around(() => {
			writeFileSync(join(root, "nested", "x.txt"), "x1\n");
			writeFileSync(join(root, "y.txt"), "y\n");
		});
		expect(summary(changes)).toEqual({ [join(root, "y.txt")]: ["created", "yes"] });
	});

	it("answers a call id given again in a later turn with that call's own changes", async () => {
		git(root, "init", "-q");
		const { tracked } = tracker(root);
		const ctx = {
			cwd: root,
			sessionManager: {},
			ui: { notify: () => {} },
		} as unknown as ExtensionContext;
		await tracked.before("call_0_0", ctx);
		writeFileSync(join(root, "one.txt"), "1\n");
		expect((await tracked.after("call_0_0", ctx))?.changes.map((change) => change.path)).toEqual([
			join(root, "one.txt"),
		]);
		tracked.endTurn();
		await tracked.before("call_0_0", ctx);
		writeFileSync(join(root, "two.txt"), "2\n");
		expect((await tracked.after("call_0_0", ctx))?.changes.map((change) => change.path)).toEqual([
			join(root, "two.txt"),
		]);
	});

	it("leaves out a submodule's files and keeps the superproject's", async () => {
		const library = mkdtempSync(join(tmpdir(), "prism-command-library-"));
		try {
			git(library, "init", "-q");
			writeFileSync(join(library, "lib.txt"), "l0\n");
			git(library, "add", "-A");
			git(library, "commit", "-qm", "lib");
			git(root, "init", "-q");
			git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib");
			git(root, "commit", "-qm", "with submodule");
			const { around } = tracker(root);
			const changes = await around(() => {
				writeFileSync(join(root, "lib", "lib.txt"), "l1\n");
				writeFileSync(join(root, "lib", "extra.txt"), "x\n");
				writeFileSync(join(root, "app.txt"), "a\n");
			});
			expect(summary(changes)).toEqual({ [join(root, "app.txt")]: ["created", "yes"] });
		} finally {
			rmSync(library, { recursive: true, force: true });
		}
	});

	it("walks a project outside Git without entering node_modules, up to a number of files", () => {
		mkdirSync(join(root, "node_modules"));
		writeFileSync(join(root, "node_modules", "m.js"), "m");
		mkdirSync(join(root, "src"));
		writeFileSync(join(root, "src", "a.ts"), "a");
		const first = walkProject(root)!;
		expect([...first.keys()]).toEqual(["src/a.ts"]);
		writeFileSync(join(root, "src", "b.ts"), "b");
		writeFileSync(join(root, "src", "a.ts"), "a2");
		expect(walkChanges(first, walkProject(root)!)).toEqual([
			{ rel: "src/a.ts", kind: "changed" },
			{ rel: "src/b.ts", kind: "created" },
		]);
		expect(walkProject(root, 1)).toBeUndefined();
	});

	it("walkProjectAsync matches walkProject output and does not block the event loop", async () => {
		mkdirSync(join(root, "node_modules"));
		writeFileSync(join(root, "node_modules", "ignored.js"), "x");
		mkdirSync(join(root, "src", "sub"), { recursive: true });
		for (let i = 0; i < 80; i++) writeFileSync(join(root, "src", "sub", `f${i}.ts`), `export const n = ${i};\n`);

		let timerFired = false;
		const timer = setTimeout(() => {
			timerFired = true;
		}, 0);
		const asyncResult = await walkProjectAsync(root);
		clearTimeout(timer);

		expect(timerFired).toBe(true);
		expect(asyncResult).toEqual(walkProject(root));
		expect(await walkProjectAsync(root, 10)).toBeUndefined();
	});

	it("prunes orphaned command-git folders of dead sessions while sparing live sessions", () => {
		const checkpointsRoot = join(home, "checkpoints");
		const deadSession = join(checkpointsRoot, "dead-session");
		const deadGit = join(deadSession, "command-git");
		mkdirSync(join(deadGit, "objects"), { recursive: true });
		writeFileSync(join(deadGit, "objects", "plain"), "secret");
		writeFileSync(join(deadSession, "command-git.lock"), JSON.stringify({ pid: 999_999_999, start: "1" }));
		writeFileSync(join(deadSession, "index.json"), "[]");

		const legacyEphemeral = join(checkpointsRoot, "command-legacy-orphan");
		mkdirSync(join(legacyEphemeral, "command-git", "objects"), { recursive: true });

		const liveSession = join(checkpointsRoot, "live-session");
		const liveGit = join(liveSession, "command-git");
		mkdirSync(join(liveGit, "objects"), { recursive: true });
		writeFileSync(join(liveGit, "objects", "keep"), "active");
		writeFileSync(join(liveSession, "command-git.lock"), JSON.stringify(processStamp() ?? { pid: process.pid }));

		pruneOrphanCommandGit(checkpointsRoot);

		expect(existsSync(deadGit)).toBe(false);
		expect(existsSync(join(deadSession, "command-git.lock"))).toBe(false);
		expect(existsSync(join(deadSession, "index.json"))).toBe(true);
		expect(existsSync(legacyEphemeral)).toBe(false);
		expect(existsSync(join(liveGit, "objects", "keep"))).toBe(true);
	});

	it("cleans up dead command-git orphans when a new session starts without touching another active session", async () => {
		git(root, "init", "-q");
		const checkpointsRoot = join(home, "checkpoints");
		const crashed = join(checkpointsRoot, "crashed-session");
		mkdirSync(join(crashed, "command-git", "objects"), { recursive: true });
		writeFileSync(join(crashed, "command-git.lock"), JSON.stringify({ pid: 999_999_999, start: "1" }));

		const activeDir = join(checkpointsRoot, "active-session");
		const activeTracker = commandChangeTracker({
			cwd: root,
			sessionManager: { getSessionId: () => "active-session" },
			ui: { notify: () => {} },
		} as unknown as ExtensionContext);
		const activeCtx = {
			cwd: root,
			sessionManager: { getSessionId: () => "active-session" },
			ui: { notify: () => {} },
		} as unknown as ExtensionContext;
		activeTracker.start(activeCtx);
		await activeTracker.before("c1", activeCtx);
		expect(existsSync(join(activeDir, "command-git"))).toBe(true);

		const secondCtx = {
			cwd: root,
			sessionManager: { getSessionId: () => "second-session" },
			ui: { notify: () => {} },
		} as unknown as ExtensionContext;
		const secondTracker = commandChangeTracker(secondCtx);
		secondTracker.start(secondCtx);
		try {
			expect(existsSync(join(crashed, "command-git"))).toBe(false);
			expect(existsSync(join(activeDir, "command-git"))).toBe(true);
		} finally {
			secondTracker.stop();
			activeTracker.stop();
		}
	});
});

describe.skipIf(!findBwrap())("fork: files changed by sandboxed commands", () => {
	let home: string;
	let agentDir: string;
	let harness: Harness;
	beforeEach(async () => {
		home = mkdtempSync(join(tmpdir(), "prism-command-sandbox-"));
		agentDir = mkdtempSync(join(tmpdir(), "prism-command-sandbox-agent-"));
		setEnv(home);
		// The sandbox hides the agent folder: not the home folder itself.
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
		writeFileSync(join(agentDir, "permissions.json"), JSON.stringify({ mode: "broad" }));
		harness = await createHarness({
			extensionFactories: [{ name: "permissions", factory: permissionsExtension }, checkpoints],
		});
		const cwd = harness.tempDir;
		git(cwd, "init", "-q", "-b", "main");
		writeFileSync(join(cwd, "a.txt"), "a0\n");
		writeFileSync(join(cwd, "b.txt"), "b0\n");
		git(cwd, "add", "-A");
		git(cwd, "commit", "-qm", "init");
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({
				select: async (_title, options) => options.find((option) => option.startsWith("Allow")),
			}),
		});
	});
	afterEach(async () => {
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		removeSessionTmpDir(harness.sessionManager.getSessionId());
		harness.cleanup();
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("restores what a sandboxed command changed, from snapshots taken on the host", async () => {
		const cwd = harness.tempDir;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo a1 > a.txt && rm b.txt && echo c > c.txt" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a1\n");
		const panel = checkpointPanel(harness.session.extensionRunner.createContext())!;
		const [entry] = panel.snapshot().turns;
		expect(entry?.files.sort()).toEqual([join(cwd, "a.txt"), join(cwd, "b.txt"), join(cwd, "c.txt")]);
		const result = await panel.restore(entry!.turn, panel.preview(entry!.turn).revision);
		expect(result.failed).toEqual([]);
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a0\n");
		expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("b0\n");
		expect(existsSync(join(cwd, "c.txt"))).toBe(false);
	});
});

describe("fork: command-git lock ownership across engines on the same session", () => {
	let home: string;
	const harnesses: Harness[] = [];

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "prism-command-lock-"));
		setEnv(home);
	});
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
		}
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	});

	it("does not let a second engine closing the same session delete the first engine's private Git folder", async () => {
		const sessionDir = join(home, "sessions");
		mkdirSync(sessionDir, { recursive: true });
		const sessionFile = join(sessionDir, "shared.jsonl");

		const a = await createHarness({
			extensionFactories: [checkpoints, fileBrowser],
			sessionManager: SessionManager.open(sessionFile, sessionDir),
		});
		harnesses.push(a);
		const cwd = a.tempDir;
		git(cwd, "init", "-q", "-b", "main");
		writeFileSync(join(cwd, "base.txt"), "base\n");
		git(cwd, "add", "-A");
		git(cwd, "commit", "-qm", "init");
		await a.session.bindExtensions({ uiContext: createTestUiContext() });

		// Command 1 in A creates the private command-git folder and acquires its lock.
		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo one > one.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		await a.session.prompt("first");
		const dirA = join(checkpointDir(a.sessionManager)!, "command-git");
		expect(existsSync(dirA)).toBe(true);

		// Engine B opens the same session file without running any tool, then closes while A runs command 2.
		const b = await createHarness({
			extensionFactories: [checkpoints, fileBrowser],
			sessionManager: SessionManager.open(sessionFile, sessionDir),
		});
		await b.session.bindExtensions({ uiContext: createTestUiContext() });

		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 0.25 && echo two > two.txt" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ok"),
		]);
		const promptTwo = a.session.prompt("second");
		await new Promise((r) => setTimeout(r, 80));
		await b.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		b.cleanup();
		await promptTwo;

		// A's private Git folder must still exist and have recorded both one.txt and two.txt.
		expect(existsSync(dirA)).toBe(true);
		const produced = producedFiles(a.sessionManager.getBranch()).map((f) => f.path);
		expect(produced).toContain(join(cwd, "one.txt"));
		expect(produced).toContain(join(cwd, "two.txt"));

		// Witness with a distinct session closing must also leave A intact.
		const distinctFile = join(sessionDir, "other.jsonl");
		const c = await createHarness({
			extensionFactories: [checkpoints, fileBrowser],
			sessionManager: SessionManager.open(distinctFile, sessionDir),
		});
		await c.session.bindExtensions({ uiContext: createTestUiContext() });
		await c.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		c.cleanup();

		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo three > three.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		await a.session.prompt("third");
		const producedAfter = producedFiles(a.sessionManager.getBranch()).map((f) => f.path);
		expect(producedAfter).toContain(join(cwd, "three.txt"));
	});

	it("attributes symlink creation and deletion to the link path while keeping write/edit on the target", async () => {
		const a = await createHarness({ extensionFactories: [checkpoints, fileBrowser] });
		harnesses.push(a);
		const cwd = a.tempDir;
		git(cwd, "init", "-q", "-b", "main");
		writeFileSync(join(cwd, "target.txt"), "hello\n");
		git(cwd, "add", "-A");
		git(cwd, "commit", "-qm", "init");
		await a.session.bindExtensions({ uiContext: createTestUiContext() });

		// Create a symlink to an existing file.
		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "ln -s target.txt link.txt" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ok"),
		]);
		await a.session.prompt("link");
		const afterLink = producedFiles(a.sessionManager.getBranch());
		expect(afterLink.find((f) => f.path === join(cwd, "target.txt"))).toBeUndefined();
		expect(afterLink.find((f) => f.path === join(cwd, "link.txt"))?.change).toBe("created");

		// Writing through the symlink still attributes the modification to the target file.
		a.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: "link.txt", content: "updated\n" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ok"),
		]);
		await a.session.prompt("write link");
		const afterWrite = producedFiles(a.sessionManager.getBranch());
		expect(afterWrite.find((f) => f.path === join(cwd, "target.txt"))?.source).toBe("write");

		// Deleting the symlink attributes the deletion to the link path.
		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "rm link.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		await a.session.prompt("unlink");
		const afterUnlink = producedFiles(a.sessionManager.getBranch());
		expect(afterUnlink.find((f) => f.path === join(cwd, "link.txt"))?.change).toBe("deleted");
	});

	it("distinguishes creation, modification and deletion for files larger than the capture ceiling", async () => {
		const a = await createHarness({ extensionFactories: [checkpoints, fileBrowser] });
		harnesses.push(a);
		const cwd = a.tempDir;
		git(cwd, "init", "-q", "-b", "main");
		writeFileSync(join(cwd, "base.txt"), "base\n");
		git(cwd, "add", "-A");
		git(cwd, "commit", "-qm", "init");
		await a.session.bindExtensions({ uiContext: createTestUiContext() });

		const bigBytes = MAX_FILE_BYTES + 1024 * 1024;
		// 1) Creating a new 9 MiB file must be recorded as created (and non-undoable).
		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: `head -c ${bigBytes} /dev/zero > big.bin` }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ok"),
		]);
		await a.session.prompt("create big");
		const created = producedFiles(a.sessionManager.getBranch()).find((f) => f.path === join(cwd, "big.bin"));
		expect(created?.change).toBe("created");
		expect(created?.undoable).toBe(false);

		// 2) Modifying that 9 MiB file must be recorded as changed (and non-undoable).
		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo x >> big.bin" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		await a.session.prompt("modify big");
		const modified = producedFiles(a.sessionManager.getBranch()).find((f) => f.path === join(cwd, "big.bin"));
		expect(modified?.change).toBe("changed");
		expect(modified?.undoable).toBe(false);

		// 3) Deleting that 9 MiB file must be recorded as deleted (and non-undoable).
		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "rm big.bin" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		await a.session.prompt("delete big");
		const deleted = producedFiles(a.sessionManager.getBranch()).find((f) => f.path === join(cwd, "big.bin"));
		expect(deleted?.change).toBe("deleted");
		expect(deleted?.undoable).toBe(false);
	});

	it("respects commandChanges: false when global settings.json starts with a UTF-8 BOM", async () => {
		writeFileSync(join(home, "settings.json"), Buffer.from(`\uFEFF{"commandChanges":false}\n`, "utf8"));
		const a = await createHarness({ extensionFactories: [checkpoints, fileBrowser] });
		harnesses.push(a);
		const cwd = a.tempDir;
		git(cwd, "init", "-q", "-b", "main");
		writeFileSync(join(cwd, "base.txt"), "base\n");
		git(cwd, "add", "-A");
		git(cwd, "commit", "-qm", "init");
		await a.session.bindExtensions({ uiContext: createTestUiContext() });

		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo ignored > nope.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		await a.session.prompt("bom off");
		expect(producedFiles(a.sessionManager.getBranch())).toEqual([]);
	});
});
