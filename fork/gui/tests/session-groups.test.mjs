// the side menu's conversations grouped by project folder.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bringForward, folderRows, groupSessions, isUnfolded, moveFolder, orderGroups, projectLabels } from "../ui/js/session-groups.js";

test("folders by most recent activity, open conversations first in theirs", () => {
	const open = [
		{ cwd: "/p/a", path: "/s/a1" },
		{ cwd: "/p/b", path: undefined },
	];
	const past = [
		{ cwd: "/p/c", path: "/s/c1", modified: "2026-12-10T10:00:00Z" },
		{ cwd: "/p/a", path: "/s/a2", modified: "2026-12-09T10:00:00Z" },
		{ cwd: "/p/c", path: "/s/c2", modified: "2026-12-01T10:00:00Z" },
	];
	const saved = { "/s/a1": "2026-12-05T10:00:00Z" };
	const now = Date.parse("2026-12-11T10:00:00Z");
	const groups = groupSessions(open, past, (path) => saved[path], now);
	// b: a new conversation, counted as now; c: saved on the 10th; a: its newest is the saved one of the 9th.
	assert.deepEqual(
		groups.map((g) => [g.cwd, g.open.map((v) => v.path), g.past.map((s) => s.path)]),
		[
			["/p/b", [undefined], []],
			["/p/c", [], ["/s/c1", "/s/c2"]],
			["/p/a", ["/s/a1"], ["/s/a2"]],
		],
	);
});

test("a folder's name is its last part, with its parent when two share it", () => {
	const labels = projectLabels(["/home/u", "/home/u/x/work", "/home/u/y/work", "/home/u/pi-fork"], "/home/u");
	assert.deepEqual([...labels.values()], ["~", "x/work", "y/work", "pi-fork"]);
});

// two headings both read "test/test2".
test("a folder's name has as many parents as it takes to tell it apart", () => {
	const labels = projectLabels(["/home/u/Music/test/test2", "/home/u/Prism/test/test2", "/x/work", "/y/x/work", ""], "/home/u");
	assert.deepEqual([...labels.values()], ["Music/test/test2", "Prism/test/test2", "/x/work", "y/x/work"]);
});

test("folders keep the order they were dragged to; a new one comes first", () => {
	const groups = ["/new", "/a", "/b", "/c"].map((cwd) => ({ cwd }));
	assert.deepEqual(orderGroups(groups, ["/c", "/a", "/b"]).map((g) => g.cwd), ["/new", "/c", "/a", "/b"]);
	assert.deepEqual(orderGroups(groups, []).map((g) => g.cwd), ["/new", "/a", "/b", "/c"]);
});

test("a dropped folder goes before the one it was dropped on, hidden ones keep theirs", () => {
	assert.deepEqual(moveFolder(["/gone"], ["/a", "/b", "/c"], "/c", "/a"), ["/c", "/a", "/b", "/gone"]);
	assert.deepEqual(moveFolder([], ["/a", "/b", "/c"], "/a", undefined), ["/b", "/c", "/a"]);
	assert.deepEqual(moveFolder([], ["/a", "/b", "/c"], "/a", "/c"), ["/b", "/a", "/c"]);
});

test("pinned conversations first in their folder, never behind the more button", () => {
	const group = {
		open: [{ path: "/o1" }, { path: undefined }],
		past: Array.from({ length: 10 }, (_, i) => ({ path: `/p${i}` })),
	};
	const { rows, more } = folderRows(group, new Set(["/p9", "/o1"]), false);
	assert.deepEqual(rows.map((r) => [r.kind, r.item.path, r.pinned]).slice(0, 4), [
		["open", "/o1", true],
		["past", "/p9", true],
		["open", undefined, false],
		["past", "/p0", false],
	]);
	assert.equal(rows.length, 3 + 8);
	assert.equal(more, 1);
	assert.equal(folderRows(group, new Set(), true).more, 0);
});

test("unfolded: the user's choice, otherwise with an open conversation or on screen", () => {
	const group = { cwd: "/p/a", open: [], past: [{}] };
	assert.equal(isUnfolded(group, {}, "/p/b"), false);
	assert.equal(isUnfolded(group, {}, "/p/a"), true);
	assert.equal(isUnfolded({ ...group, open: [{}] }, {}, "/p/b"), true);
	assert.equal(isUnfolded({ ...group, open: [{}] }, { "/p/a": false }, "/p/a"), false);
	assert.equal(isUnfolded(group, { "/p/a": true }, "/p/b"), true);
});

// fork: pinned folders first and never moved; the folder on screen comes first of the others.
test("pinned folders come first, in their order; the others follow as before", () => {
	const groups = ["/new", "/a", "/b", "/c"].map((cwd) => ({ cwd }));
	assert.deepEqual(orderGroups(groups, ["/c", "/a", "/b"], new Set(["/b"])).map((g) => g.cwd), ["/b", "/new", "/c", "/a"]);
	assert.deepEqual(orderGroups(groups, [], new Set(["/c", "/a"])).map((g) => g.cwd), ["/a", "/c", "/new", "/b"]);
});

test("the folder on screen comes first of those not pinned; a pinned one stays", () => {
	const none = new Set();
	assert.deepEqual(bringForward([], ["/a", "/b", "/c"], "/c", none), ["/c", "/a", "/b"]);
	assert.deepEqual(bringForward(["/a", "/b", "/c"], ["/a", "/b", "/c"], "/c", new Set(["/a"])), ["/a", "/c", "/b"]);
	assert.equal(bringForward(["/a", "/b"], ["/a", "/b"], "/a", none), undefined, "already first");
	assert.equal(bringForward([], ["/a", "/b"], "/a", none), undefined, "first by activity: no order kept");
	assert.equal(bringForward(["/a", "/b"], ["/a", "/b"], "/b", new Set(["/b"])), undefined, "pinned: never moved");
	assert.equal(bringForward([], [], "/new", none), undefined, "not drawn yet: an order of it alone would put it last");
	const groups = ["/new", "/a", "/b"].map((cwd) => ({ cwd }));
	const order = bringForward([], ["/new", "/a", "/b"], "/b", none);
	assert.deepEqual(orderGroups(groups, order).map((g) => g.cwd), ["/b", "/new", "/a"], "first once kept");
});
