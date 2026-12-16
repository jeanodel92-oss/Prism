/**
 * fork: Plan mode and Goal mode never run together. Plan mode forbids changes while a
 * goal asks the model not to stop at a plan, and both used to show as on in the composer.
 *
 * Turning one on while the other is on asks whether to leave the other: yes switches, no changes nothing. Every way
 * in goes through the module's own start (Alt+P, the composer switches of the terminal and the window, `/plan`,
 * `/goal`, the Goal menu, `/init`'s "plan first"), and each module asks this hook before it starts
 * (vendor/forks/pi-plan-mode/FORK.md, vendor/forks/pi-goal/FORK.md). No tool lets the model start either mode.
 *
 * Leaving Goal mode pauses a running goal (it used to clear it): `/goal resume` continues it,
 * after asking to leave Plan mode. A goal that does not run (paused, blocked, out of budget) does not stop Plan mode,
 * so no question. Leaving Plan mode is `/plan exit`: a proposed plan not kept is discarded, and the question says so.
 */
import type { ExtensionContext } from "../core/extensions/types.ts";
import { fill, t } from "./i18n/index.ts";
import { planBridge } from "./plan-bridge.ts";

/** What the goal module publishes (vendor/forks/pi-goal, FORK.md). */
export interface GoalBridge {
	/** The goal the Goal switch shows as on: set and not complete. */
	current: () => { text: string; status: string } | undefined;
	/** Clears the goal, as `/goal clear` does. */
	clear: (ctx: ExtensionContext) => void;
	/** Pauses the running goal, as `/goal pause` does. */
	pause: (ctx: ExtensionContext) => void;
	/** Starts a goal, as `/goal <objective>` does. */
	start: (objective: string, ctx: ExtensionContext) => Promise<unknown>;
}

const GOAL_BRIDGE = Symbol.for("prism.goal");
/** Where the modules find `leaveOtherMode` (vendored code cannot import Prism). */
export const LEAVE_OTHER_MODE = Symbol.for("prism.leaveOtherMode");

export function goalBridge(): GoalBridge | undefined {
	return (globalThis as Record<symbol, GoalBridge | undefined>)[GOAL_BRIDGE];
}

/** At most this much of the goal's text in the question. */
const GOAL_SHOWN = 300;

/**
 * Before `mode` turns on: true when the other mode is off, or the user chose to leave it and it was left. Asked only
 * when the session is idle; during a run the module refuses the change itself. Without an interface, refused with
 * an error that says what to do.
 */
export async function leaveOtherMode(mode: "plan" | "goal", ctx: ExtensionContext): Promise<boolean> {
	if (mode === "plan") {
		const goals = goalBridge();
		const goal = goals?.current();
		// Only an active goal runs (a waiting one included); `/goal pause` takes only that one.
		if (!goals || goal?.status !== "active" || !ctx.isIdle()) return true;
		if (!ctx.hasUI)
			throw new Error(t("Plan mode and Goal mode do not run together: pause the goal first (/goal pause)."));
		const text = goal.text.length > GOAL_SHOWN ? `${goal.text.slice(0, GOAL_SHOWN - 1)}…` : goal.text;
		const yes = await ctx.ui.confirm(
			t("Pause the goal?"),
			fill(
				"Plan mode and Goal mode do not run together.\n\nGoal: {0}\n\nPause this goal and turn Plan mode on? /goal resume continues it later.",
				text,
			),
		);
		if (!yes) return false;
		goals.pause(ctx);
		return goals.current()?.status !== "active";
	}
	const plan = planBridge();
	if (!plan?.enabled?.() || !plan.exit) return true;
	if (!ctx.hasUI)
		throw new Error(t("Plan mode and Goal mode do not run together: leave Plan mode first (/plan exit)."));
	if (!ctx.isIdle()) {
		ctx.ui.notify(t("Plan mode is on: wait for the current turn to end, then start the goal again."), "warning");
		return false;
	}
	const yes = await ctx.ui.confirm(
		t("Leave Plan mode?"),
		plan.ready?.()
			? t(
					"Plan mode and Goal mode do not run together.\n\nLeave Plan mode and continue with the goal? The proposed plan is discarded: to keep it, choose « Save for later » in /plan first.",
				)
			: t("Plan mode and Goal mode do not run together.\n\nLeave Plan mode and continue with the goal?"),
	);
	return yes && plan.exit(ctx);
}
