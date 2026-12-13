import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listAllSessionsCached } from "../src/fork/session-list-cache.ts";

// the window's side menu lists every project's sessions on each focus.
describe("cached list of every session", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const session = (id: string, cwd: string, text: string) =>
		`${[
			JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-12-01T10:00:00.000Z" }),
			JSON.stringify({
				type: "message",
				id: `${id}-m`,
				parentId: null,
				timestamp: "2026-12-01T10:00:01.000Z",
				message: { role: "user", content: text, timestamp: 1 },
			}),
		].join("\n")}\n`;

	it("reads a file again only when it changed, and drops a deleted one", async () => {
		const dir = mkdtempSync(join(tmpdir(), "prism-session-cache-"));
		dirs.push(dir);
		mkdirSync(dir, { recursive: true });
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
		expect((await listAllSessionsCached(dir)).find((s) => s.path === a)?.firstMessage).toBe("first project");

		// A reply appended: read again.
		appendFileSync(
			a,
			`${JSON.stringify({ type: "session_info", id: "a1-n", parentId: "a1-m", timestamp: "2026-12-03T10:00:00.000Z", name: "Renamed" })}\n`,
		);
		expect((await listAllSessionsCached(dir)).find((s) => s.path === a)?.name).toBe("Renamed");

		rmSync(b);
		expect((await listAllSessionsCached(dir)).map((s) => s.path)).toEqual([a]);
	});
});
