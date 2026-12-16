// fork: in RPC mode SIGINT stops the engine as SIGTERM does. A Ctrl-C reaching the
// engine's process group during a command ended the process at once (Node's default, then the sandbox's own SIGINT
// hook sending the signal again), so the cut turn was never saved: no "Command aborted" result, no aborted reply.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const resolverUrl = pathToFileURL(join(packageDir, "src/experimental/source-resolver.ts")).href;
const cli = join(packageDir, "src/cli.ts");
const fakeProvider = resolve(packageDir, "../../fork/tools/fake-provider.ts");
const COMMAND = "touch running; while [ ! -e never ]; do sleep 0.02; done";
const PROMPT = `call bash ${JSON.stringify({ command: COMMAND })}`;

const tempDirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null && child.signalCode === null && child.pid) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {}
		}
	}
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function until(check: () => boolean, what: string, ms = 30_000): Promise<void> {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
		await new Promise((done) => setTimeout(done, 20));
	}
}

type Entry = { type: string; customType?: string; message?: { role?: string; stopReason?: string; content?: unknown } };

/**
 * Starts an RPC engine or a `-p` run in its own process group, cuts a running bash call with `signal`, returns its
 * session file.
 */
async function cutTurn(
	signal: NodeJS.Signals,
	mode: "rpc" | "print",
): Promise<{ code: number | null; entries: Entry[] }> {
	// A throwaway HOME for the whole engine: nothing of the real profile is read.
	const home = mkdtempSync(join(tmpdir(), "prism-rpc-sigint-"));
	tempDirs.push(home);
	const project = join(home, "project");
	const agentDir = join(home, "agent");
	const sessions = join(home, "sessions");
	mkdirSync(project);
	mkdirSync(agentDir);
	const child = spawn(
		process.execPath,
		[
			"--import",
			resolverUrl,
			cli,
			"-e",
			fakeProvider,
			"--model",
			"fake/scripted",
			"--session-dir",
			sessions,
			...(mode === "rpc" ? ["--mode", "rpc"] : ["-p", PROMPT]),
		],
		{
			cwd: project,
			env: {
				HOME: home,
				PATH: process.env.PATH,
				LANG: "C.UTF-8",
				TMPDIR: home,
				PI_OFFLINE: "1",
				FAKE_PLAIN: "1",
				PI_CODING_AGENT_DIR: agentDir,
				PRISM_CODING_AGENT_DIR: agentDir,
			},
			detached: true,
			stdio: [mode === "rpc" ? "pipe" : "ignore", "pipe", "pipe"],
		},
	);
	children.push(child);
	child.stdout?.resume();
	let stderr = "";
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
	if (mode === "rpc") child.stdin?.write(`${JSON.stringify({ type: "prompt", message: PROMPT })}\n`);
	await until(() => existsSync(join(project, "running")), `the command to run (stderr: ${stderr})`);
	// As a terminal's Ctrl-C: the whole group, the engine and the command it runs.
	process.kill(-child.pid!, signal);
	const code = await exited;
	const files = readdirSync(sessions).filter((name) => name.endsWith(".jsonl"));
	expect(files).toHaveLength(1);
	const entries = readFileSync(join(sessions, files[0]!), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Entry);
	return { code, entries };
}

// À corriger list, 2026-12-15: `-p` mode saved no cut turn on any signal either; it now settles the turn as RPC does.
describe.skipIf(process.platform === "win32")("fork: RPC engine or -p run stopped by a signal during a command", () => {
	it.each([
		["SIGINT", 130, "rpc"],
		["SIGTERM", 143, "rpc"],
		["SIGHUP", 129, "rpc"],
		["SIGINT", 130, "print"],
		["SIGTERM", 143, "print"],
		["SIGHUP", 129, "print"],
	] as const)(
		"%s saves the cut turn (%s exit, %s mode): the command's aborted result, then the aborted reply",
		async (signal, exit, mode) => {
			const { code, entries } = await cutTurn(signal, mode);
			expect(code).toBe(exit);
			const messages = entries.filter((entry) => entry.type === "message").map((entry) => entry.message!);
			expect(messages.map((message) => [message.role, message.stopReason])).toEqual([
				["system", undefined],
				["user", undefined],
				["assistant", "toolUse"],
				["toolResult", undefined],
				["assistant", "aborted"],
			]);
			expect(messages[3]!.content).toEqual([{ type: "text", text: "Command aborted" }]);
		},
		60_000,
	);
});
