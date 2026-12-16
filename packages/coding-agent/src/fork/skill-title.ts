/**
 * fork: a session started by `/skill:name args` is listed under the command typed, not the
 * skill's expanded text. session-manager.ts cannot import `parseSkillBlock` from agent-session.ts (agent-session.ts
 * imports session-manager.ts), so the block's shape is matched here; test/fork-regressions.test.ts checks that both
 * read the same blocks.
 */
const SKILL_BLOCK = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;

/** The command that produced `text` when it is an expanded skill block (`/skill:name args`), else undefined. */
export function typedSkillCommand(text: string): string | undefined {
	const match = text.match(SKILL_BLOCK);
	if (!match) return undefined;
	const args = match[2]?.trim();
	return `/skill:${match[1]}${args ? ` ${args}` : ""}`;
}
