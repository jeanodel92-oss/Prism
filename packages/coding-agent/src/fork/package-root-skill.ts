/**
 * fork: a package without a manifest or a skills folder whose root holds a SKILL.md is that
 * one skill. It is the layout of a repository that is a single skill, which Prism used to install and then report as
 * bringing no skill.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

/** The package root's SKILL.md when it stands for the package's skills, else undefined. */
export function rootSkill(packageRoot: string, resourceType: string): string | undefined {
	if (resourceType !== "skills" || existsSync(join(packageRoot, "skills"))) return undefined;
	const file = join(packageRoot, "SKILL.md");
	return existsSync(file) ? file : undefined;
}
