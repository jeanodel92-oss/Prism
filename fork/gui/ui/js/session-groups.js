// The side menu's conversations grouped by project folder: one heading per
// folder that folds, its open conversations first, then its saved ones, newest first. Folders with the most recent
// activity come first.

/** How many saved conversations a folder shows before its "more" button. */
export const PAST_SHOWN = 8;

/**
 * `open`: the open conversations, in their order ({ cwd, path }); `past`: every saved one not open ({ cwd, modified }),
 * newest first; `modifiedOf(path)`: when an open one was last saved (undefined for a new one, counted as now).
 * Returns [{ cwd, open, past, recent }], the most recent folder first.
 */
export function groupSessions(open, past, modifiedOf = () => undefined, now = Date.now()) {
	const groups = new Map();
	const group = (cwd) => {
		let found = groups.get(cwd);
		if (!found) groups.set(cwd, (found = { cwd, open: [], past: [], recent: Number.NEGATIVE_INFINITY }));
		return found;
	};
	for (const view of open) {
		const entry = group(view.cwd ?? "");
		entry.open.push(view);
		const saved = view.path ? modifiedOf(view.path) : undefined;
		entry.recent = Math.max(entry.recent, saved ? new Date(saved).getTime() : now);
	}
	for (const session of past) {
		const entry = group(session.cwd ?? "");
		entry.past.push(session);
		entry.recent = Math.max(entry.recent, new Date(session.modified).getTime() || Number.NEGATIVE_INFINITY);
	}
	return [...groups.values()].sort((a, b) => b.recent - a.recent || a.cwd.localeCompare(b.cwd));
}

/**
 * The name shown for each folder: its last part, with as many parents as it takes to tell it from another folder that
 * ends the same way (`~/Music/test/test2` and `~/Prism/test/test2` were both "test/test2");
 * "~" for the home folder.
 */
export function projectLabels(cwds, home) {
	const parts = (cwd) => cwd.replace(/\/+$/, "").split("/");
	const tail = (cwd, n) => parts(cwd).slice(-n).join("/") || cwd;
	const others = cwds.filter((cwd) => cwd && cwd !== home);
	const labels = new Map();
	for (const cwd of cwds) {
		if (!cwd) continue;
		if (home && cwd === home) {
			labels.set(cwd, "~");
			continue;
		}
		let n = 1;
		while (n < parts(cwd).length && others.some((other) => other !== cwd && tail(other, n) === tail(cwd, n))) n++;
		labels.set(cwd, tail(cwd, n));
	}
	return labels;
}

/**
 * The folders in the order the user dragged them to
 * . A folder that is not in it (new since, or never moved) comes first, by activity. The pinned folders
 * come before all the others, in the same order.
 */
export function orderGroups(groups, order, pinnedFolders = new Set()) {
	const rank = new Map(order.map((cwd, index) => [cwd, index]));
	const sorted = (list) => [
		...list.filter((group) => !rank.has(group.cwd)),
		...list.filter((group) => rank.has(group.cwd)).sort((a, b) => rank.get(a.cwd) - rank.get(b.cwd)),
	];
	return [
		...sorted(groups.filter((group) => pinnedFolders.has(group.cwd))),
		...sorted(groups.filter((group) => !pinnedFolders.has(group.cwd))),
	];
}

/**
 * The order kept once a conversation of `cwd` is on screen: the folder comes first of those not
 * pinned; a pinned one never moves on its own. `shown`: the folders on screen in their order. Undefined when nothing
 * changes: the folder is already first, or not drawn yet (a new folder comes first anyway, by its activity). Keeping an
 * order then would put it after every folder not in that order (orderGroups).
 */
export function bringForward(order, shown, cwd, pinnedFolders) {
	if (!cwd || pinnedFolders.has(cwd) || !shown.includes(cwd)) return undefined;
	const first = shown.find((other) => !pinnedFolders.has(other));
	if (first === cwd) return undefined;
	return moveFolder(order, shown, cwd, first);
}

/**
 * The order kept after `cwd` was dropped before `before` (undefined: after the last): `shown` are the folders on screen
 * in their order; a folder of `order` not on screen now (its conversations archived) keeps its place after them.
 */
export function moveFolder(order, shown, cwd, before) {
	const moved = shown.filter((other) => other !== cwd);
	const at = before === undefined ? -1 : moved.indexOf(before);
	moved.splice(at < 0 ? moved.length : at, 0, cwd);
	return [...moved, ...order.filter((other) => !moved.includes(other))];
}

/**
 * A folder's rows: its pinned conversations first (open, then saved), then its other open ones, then its other saved
 * ones, eight unless `all`; `more`: how many saved ones are left behind the "more" button.
 */
export function folderRows(group, pinned, all) {
	const row = (kind) => (item) => ({ kind, item, pinned: Boolean(item.path) && pinned.has(item.path) });
	const open = group.open.map(row("open"));
	const past = group.past.map(row("past"));
	const rest = past.filter((entry) => !entry.pinned);
	const shown = all ? rest : rest.slice(0, PAST_SHOWN);
	return {
		rows: [...open, ...past].filter((entry) => entry.pinned).concat(open.filter((entry) => !entry.pinned), shown),
		more: rest.length - shown.length,
	};
}

/**
 * Whether a folder's list is unfolded: the user's last choice for it, otherwise unfolded when it holds an open
 * conversation or is the folder on screen.
 */
export function isUnfolded(group, choices, activeCwd) {
	return choices[group.cwd] ?? (group.open.length > 0 || group.cwd === activeCwd);
}
