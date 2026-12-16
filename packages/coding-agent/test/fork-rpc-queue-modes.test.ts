// fork: `set_steering_mode` and `set_follow_up_mode` accepted any mode ("bogus"), saved it in the
// settings and answered success; the agent then behaved as "one-at-a-time". Only "all" and "one-at-a-time" pass now.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const resolverUrl = pathToFileURL(join(packageDir, "src/experimental/source-resolver.ts")).href;
const cli = join(packageDir, "src/cli.ts");
const fakeProvider = resolve(packageDir, "../../fork/tools/fake-provider.ts");

const tempDirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
	for (const child of children.splice(0))
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Response = { id?: string; type: string; command?: string; success?: boolean; error?: string; data?: unknown };

/** An RPC engine with a throwaway HOME and agent dir, and a way to send a command and get its response. */
function startEngine() {
	const home = mkdtempSync(join(tmpdir(), "prism-rpc-queue-modes-"));
	tempDirs.push(home);
	const project = join(home, "project");
	const agentDir = join(home, "agent");
	mkdirSync(project);
	mkdirSync(agentDir);
	const child = spawn(
		process.execPath,
		["--import", resolverUrl, cli, "-e", fakeProvider, "--model", "fake/scripted", "--no-session", "--mode", "rpc"],
		{
			cwd: project,
			env: {
				HOME: home,
				PATH: process.env.PATH,
				LANG: "C.UTF-8",
				TMPDIR: home,
				PI_OFFLINE: "1",
				PI_CODING_AGENT_DIR: agentDir,
				PRISM_CODING_AGENT_DIR: agentDir,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	children.push(child);
	child.stderr?.resume();
	const responses = new Map<string, Response>();
	const waiters = new Map<string, (response: Response) => void>();
	let buffer = "";
	child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
		buffer += chunk;
		let end = buffer.indexOf("\n");
		while (end >= 0) {
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 1);
			end = buffer.indexOf("\n");
			const record = JSON.parse(line) as Response;
			if (record.type !== "response" || !record.id) continue;
			responses.set(record.id, record);
			waiters.get(record.id)?.(record);
		}
	});
	let next = 0;
	const send = (command: Record<string, unknown>): Promise<Response> => {
		const id = `q${next++}`;
		const answer = new Promise<Response>((done, fail) => {
			const timer = setTimeout(() => fail(new Error(`no response to ${JSON.stringify(command)}`)), 30_000);
			waiters.set(id, (response) => {
				clearTimeout(timer);
				done(response);
			});
		});
		child.stdin?.write(`${JSON.stringify({ ...command, id })}\n`);
		return answer;
	};
	const settings = (): Record<string, unknown> => {
		const path = join(agentDir, "settings.json");
		return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
	};
	return { send, settings };
}

async function until(check: () => boolean, what: string): Promise<void> {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > 30_000) throw new Error(`timed out waiting for ${what}`);
		await new Promise((done) => setTimeout(done, 20));
	}
}

describe("fork: RPC steering and follow-up modes", () => {
	// The other command, with a valid mode, is the witness: settings writes are queued in order, so once its value is
	// in settings.json, a refused mode would have been written too.
	it.each([
		["set_steering_mode", "steeringMode", "all", "set_follow_up_mode", "followUpMode"],
		["set_follow_up_mode", "followUpMode", "one-at-a-time", "set_steering_mode", "steeringMode"],
	] as const)(
		"%s refuses a mode other than all and one-at-a-time and saves nothing",
		async (type, key, initial, witness, witnessKey) => {
			const engine = startEngine();
			for (const mode of ["bogus", "", null, 1, "ALL"]) {
				const response = await engine.send({ type, mode });
				expect(response).toMatchObject({ type: "response", command: type, success: false });
				expect(response.error).toContain('expected "all" or "one-at-a-time"');
			}
			expect(((await engine.send({ type: "get_state" })).data as Record<string, unknown>)[key]).toBe(initial);
			expect(await engine.send({ type: witness, mode: "all" })).toMatchObject({ command: witness, success: true });
			await until(() => engine.settings()[witnessKey] === "all", `${witnessKey} in settings.json`);
			expect(engine.settings()[key]).toBeUndefined();

			// The two known modes still pass and are saved.
			const other = initial === "all" ? "one-at-a-time" : "all";
			expect(await engine.send({ type, mode: other })).toMatchObject({ command: type, success: true });
			expect(((await engine.send({ type: "get_state" })).data as Record<string, unknown>)[key]).toBe(other);
			await until(() => engine.settings()[key] === other, `${key} in settings.json`);
		},
		60_000,
	);
});

// À corriger list, 2026-12-15: `set_thinking_level` did not check its level either.
describe("fork: RPC thinking level", () => {
	it("refuses an unknown level and leaves the current one", async () => {
		const engine = startEngine();
		const before = ((await engine.send({ type: "get_state" })).data as Record<string, unknown>).thinkingLevel;
		for (const level of ["bogus", "", null, 1, "HIGH"]) {
			const response = await engine.send({ type: "set_thinking_level", level });
			expect(response, JSON.stringify(level)).toMatchObject({ command: "set_thinking_level", success: false });
		}
		const state = (await engine.send({ type: "get_state" })).data as Record<string, unknown>;
		expect(state.thinkingLevel).toBe(before);
		expect(engine.settings().defaultThinkingLevel).toBeUndefined();
		// A known level still passes.
		expect(await engine.send({ type: "set_thinking_level", level: "off" })).toMatchObject({
			command: "set_thinking_level",
			success: true,
		});
	}, 60_000);
});
