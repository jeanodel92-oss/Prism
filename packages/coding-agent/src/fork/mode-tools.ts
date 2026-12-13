/**
 * fork: the tools of Plan mode (`plan_mode_*`) and of Goal
 * mode (`goal_*`) are declared to the model only while that mode is active. Outside it they cost about 5,000
 * characters per request for tools the model cannot use: each module refuses its own tools when its mode is off.
 *
 * The tools stay registered and active, so the modules' own checks ("are my tools available?") still pass; only the
 * declarations sent with a request leave them out. Each module calls the hook below from its `context_with_system`
 * handler, which sees the request's system messages, where the tool declarations are
 * (vendor/forks/pi-plan-mode/FORK.md, vendor/forks/pi-goal/FORK.md).
 *
 * Prompt cache: the tool list is part of the start of a request. A model that takes system messages mid-conversation
 * would get the change in place; for the others, the request after a mode turns on or off differs from its first
 * tool on, so that one request is not served from the provider's prompt cache. The following ones are.
 *
 * `modeToolsWhenActive: false` in the global settings.json declares them always, as before (to compare both).
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getAgentDir } from "../config.ts";
import { readGlobalSetting } from "./global-settings.ts";

export const MODE_TOOLS_SETTING = "modeToolsWhenActive";
/** Where the modules find the hook (vendored code cannot import Prism). */
export const HIDE_MODE_TOOLS = Symbol.for("prism.hideModeTools");
/** Where the modules read the setting, to say truthfully what the model sees (the Plan widget and contract). */
export const MODE_TOOLS_WHEN_ACTIVE = Symbol.for("prism.modeToolsWhenActive");

let settingCache: { path: string; stamp: string; value: boolean } | undefined;

function settingsStamp(path: string): string {
	try {
		const stat = statSync(path, { bigint: true });
		return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	} catch {
		return "missing";
	}
}

/** Whether mode tools are declared only while their mode is active (default: yes), cached by settings.json mtime. */
export function modeToolsWhenActive(agentDir?: string): boolean {
	const dir = agentDir ?? getAgentDir();
	const path = join(dir, "settings.json");
	const stamp = settingsStamp(path);
	if (settingCache?.path === path && settingCache.stamp === stamp) return settingCache.value;
	const value = readGlobalSetting(MODE_TOOLS_SETTING, dir) !== false;
	settingCache = { path, stamp, value };
	return value;
}

/**
 * `messages` with the tools named `names` taken out of every system message's declarations, or undefined when none
 * declares them. A later system message left with nothing to say is dropped; the leading one stays.
 */
export function withoutTools(messages: AgentMessage[], names: readonly string[]): AgentMessage[] | undefined {
	const hidden = new Set(names);
	let changed = false;
	const out: AgentMessage[] = [];
	for (const [index, message] of messages.entries()) {
		if (message.role !== "system") {
			out.push(message);
			continue;
		}
		const added = message.toolsAdded?.filter((tool) => !hidden.has(tool.name));
		const removed = message.toolsRemoved?.filter((tool) => !hidden.has(tool.name));
		if (added?.length === message.toolsAdded?.length && removed?.length === message.toolsRemoved?.length) {
			out.push(message);
			continue;
		}
		changed = true;
		const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
		const kept = {
			...rest,
			...(added?.length ? { toolsAdded: added } : {}),
			...(removed?.length ? { toolsRemoved: removed } : {}),
		};
		const content = typeof kept.content === "string" ? kept.content : kept.content.length;
		const empty = !content && !kept.sections && !kept.toolsAdded && !kept.toolsRemoved;
		if (index === 0 || !empty) out.push(kept);
	}
	return changed ? out : undefined;
}

/** The hook the modules call: `withoutTools`, unless the setting declares mode tools always. */
export function hideModeTools(messages: AgentMessage[], names: readonly string[]): AgentMessage[] | undefined {
	return modeToolsWhenActive() ? withoutTools(messages, names) : undefined;
}
