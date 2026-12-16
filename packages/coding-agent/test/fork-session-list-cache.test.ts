import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { forgetSessionListMemory, listAllSessionsCached } from "../src/fork/session-list-cache.ts";

// the window's side menu lists every project's sessions on each focus.
// what was read is shared by every engine, and a file that grew is read from
// where the last reading stopped.
describe("cached list of every session", () => {
	const dirs: string[] = [];
	let agentDir: string;
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "prism-session-cache-agent-"));
		dirs.push(agentDir);
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		forgetSessionListMemory();
	});
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const line = (entry: object) => `${JSON.stringify(entry)}\n`;
	const header = (id: string, cwd: string) =>
		line({ type: "session", version: 3, id, cwd, timestamp: "2026-12-01T10:00:00.000Z" });
	const message = (id: string, role: string, text: string, timestamp: number) =>
		line({
			type: "message",
			id,
			parentId: null,
			timestamp: "2026-12-01T10:00:01.000Z",
			message: { role, content: role === "user" ? text : [{ type: "text", text }], timestamp },
		});
	const session = (id: string, cwd: string, text: string) => header(id, cwd) + message(`${id}-m`, "user", text, 1);
	const storage = () => {
		const dir = mkdtempSync(join(tmpdir(), "prism-session-cache-"));
		dirs.push(dir);
		mkdirSync(dir, { recursive: true });
		return dir;
	};
	const find = async (dir: string, path: string) => (await listAllSessionsCached(dir)).find((s) => s.path === path);

	it("reads a file again only when it changed, and drops a deleted one", async () => {
		const dir = storage();
		const a = join(dir, "a.jsonl");
		const b = join(dir, "b.jsonl");
		writeFileSync(a, session("a1", "/p/one", "first project"));
		writeFileSync(b, session("b1", "/p/two", "second project"));

		const first = await listAllSessionsCached(dir);
		expect(first.map((s) => [s.cwd, s.firstMessage]).sort()).toEqual([
			["/p/one", "first project"],
			["/p/two", "second project"],
		]);

		// Same size and time: the cached reading is kept even though the content differs.
		const stamp = new Date("2026-12-02T10:00:00.000Z");
		utimesSync(a, stamp, stamp);
		await listAllSessionsCached(dir);
		writeFileSync(a, session("a1", "/p/one", "FIRST PROJECT"));
		utimesSync(a, stamp, stamp);
		expect((await find(dir, a))?.firstMessage).toBe("first project");

		// A reply appended: read again.
		appendFileSync(
			a,
			line({
				type: "session_info",
				id: "a1-n",
				parentId: "a1-m",
				timestamp: "2026-12-03T10:00:00.000Z",
				name: "Renamed",
			}),
		);
		expect((await find(dir, a))?.name).toBe("Renamed");

		rmSync(b);
		expect((await listAllSessionsCached(dir)).map((s) => s.path)).toEqual([a]);
	});

	it("shares what it read with an engine started later", async () => {
		const dir = storage();
		const a = join(dir, "a.jsonl");
		const stamp = new Date("2026-12-02T10:00:00.000Z");
		writeFileSync(a, session("a1", "/p/one", "first project"));
		utimesSync(a, stamp, stamp);
		await listAllSessionsCached(dir);
		// Different bytes, same size and time: only the saved reading can still say "first project".
		writeFileSync(a, session("a1", "/p/one", "FIRST PROJECT"));
		utimesSync(a, stamp, stamp);
		forgetSessionListMemory();
		expect((await find(dir, a))?.firstMessage).toBe("first project");
		expect(statSync(join(agentDir, "session-list-cache.json")).isFile()).toBe(true);
	});

	it("reads only what was appended to a file, and all of a file rewritten", async () => {
		const dir = storage();
		const a = join(dir, "a.jsonl");
		const answer = message(
			"a1-r",
			"assistant",
			"a reply long enough to hold the bytes compared before appending",
			2000,
		);
		writeFileSync(a, session("a1", "/p/one", "first project") + answer);
		expect((await find(dir, a))?.messageCount).toBe(2);
		// The first message changed in place (same length) and a reply appended: the beginning is not read again.
		writeFileSync(a, session("a1", "/p/one", "FIRST PROJECT") + answer + message("a1-s", "user", "next", 5000));
		let listed = await find(dir, a);
		expect([listed?.firstMessage, listed?.messageCount, listed?.modified.getTime()]).toEqual([
			"first project",
			3,
			5000,
		]);
		// Rewritten: the bytes before the place the last reading stopped differ, so the whole file is read.
		writeFileSync(a, `${session("a1", "/p/one", "another start")}${message("a1-r", "assistant", "reply", 6000)}`);
		listed = await find(dir, a);
		expect([listed?.firstMessage, listed?.messageCount]).toEqual(["another start", 2]);
	});

	it("counts a line being written once, when it is finished", async () => {
		const dir = storage();
		const a = join(dir, "a.jsonl");
		writeFileSync(a, session("a1", "/p/one", "first project"));
		const reply = message("a1-r", "assistant", "reply", 5000);
		appendFileSync(a, reply.slice(0, -1));
		expect((await find(dir, a))?.messageCount).toBe(2);
		appendFileSync(a, `\n${message("a1-s", "user", "again", 6000)}`);
		expect((await find(dir, a))?.messageCount).toBe(3);
		forgetSessionListMemory();
		expect((await find(dir, a))?.messageCount).toBe(3);
	});

	it("lists what SessionManager lists", async () => {
		const dir = storage();
		writeFileSync(
			join(dir, "plain.jsonl"),
			session("p1", "/p/one", "hello") + message("p1-r", "assistant", "hi", 9000),
		);
		writeFileSync(
			join(dir, "named.jsonl"),
			`\n{broken\n${header("n1", "/p/two")}${line({ type: "session_info", id: "n1-i", parentId: null, timestamp: "2026-12-01T10:00:00.000Z", name: "  Kept  " })}${message("n1-a", "assistant", "first reply", 3000)}${message("n1-u", "user", '/skill:review the parser\n\n<skill name="review">body</skill>', 4000)}`,
		);
		writeFileSync(join(dir, "empty.jsonl"), header("e1", "/p/three"));
		writeFileSync(join(dir, "not-a-session.jsonl"), message("x", "user", "orphan", 1));
		const fields = (s: {
			path: string;
			id: string;
			cwd: string;
			name?: string;
			messageCount: number;
			firstMessage: string;
			modified: Date;
			created: Date;
		}) => [s.path, s.id, s.cwd, s.name, s.messageCount, s.firstMessage, s.modified.getTime(), s.created.getTime()];
		const expected = (await SessionManager.listAll(dir)).map(fields).sort();
		expect(expected).toHaveLength(3);
		expect((await listAllSessionsCached(dir)).map(fields).sort()).toEqual(expected);
	});
});
