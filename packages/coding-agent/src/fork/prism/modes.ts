/**
 * fork: when the composer's Plan switch is on, for the terminal's composer and the window's (get_keys). The plan
 * module words its status in the interface language, and a status set before a language change keeps its
 * words, so the words of both languages count.
 */
import { FR } from "../i18n/fr.ts";

export const PLAN_ON_STATUSES: readonly string[] = ["plan active", "plan ready"].flatMap((status) => [
	status,
	FR[status] ?? status,
]);

export const planOn = (status: string | undefined): boolean =>
	status !== undefined && PLAN_ON_STATUSES.includes(status);

/** fork: the Goal status of a finished goal, which the goal module words in the interface language too. */
export const GOAL_DONE_STATUSES: readonly string[] = ["complete", FR.complete ?? "complete"];

/**
 * fork: the start of every status of a paused goal, in both languages. Plan mode pauses a running
 * goal, and the two switches must not both look on; `/goal resume` turns Goal on again.
 */
export const GOAL_PAUSED_PREFIXES: readonly string[] = ["paused · ", FR["paused · {automatic}"]?.split("{")[0] ?? ""]
	.filter((prefix) => prefix !== "")
	.filter((prefix, index, all) => all.indexOf(prefix) === index);

/** Whether the composer's Goal switch is on: a goal is set, not finished and not paused. */
export const goalOn = (status: string | undefined): boolean =>
	status !== undefined &&
	!GOAL_DONE_STATUSES.includes(status) &&
	!GOAL_PAUSED_PREFIXES.some((prefix) => status.startsWith(prefix));
