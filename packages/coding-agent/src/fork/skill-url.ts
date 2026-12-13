/**
 * `/skills` installs a skill from the address of its SKILL.md file. Such an address was taken
 * for a git repository and cloned, which failed. The file is downloaded into a folder of the skills folder, named
 * after the skill.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import { t } from "./i18n/index.ts";

/** The most a skill file may weigh, as text. */
const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 15_000;

/**
 * The address to download when `source` is the address of a Markdown file rather than of a repository; a GitHub page
 * of a file gives its raw file.
 */
export function skillFileUrl(source: string): string | undefined {
	let url: URL;
	try {
		url = new URL(source);
	} catch {
		return undefined;
	}
	if ((url.protocol !== "https:" && url.protocol !== "http:") || !/\.md$/i.test(url.pathname)) return undefined;
	const page = url.hostname === "github.com" ? url.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/) : null;
	return page ? `https://raw.githubusercontent.com/${page[1]}/${page[2]}/${page[3]}` : url.href;
}

/** A skill's folder name: its own name, else the folder its file sits in on the server. */
function folderName(frontmatterName: unknown, url: string): string {
	const segments = new URL(url).pathname.split("/").filter(Boolean);
	const fromPath = segments.length > 1 && /^skill\.md$/i.test(segments.at(-1)!) ? segments.at(-2)! : segments.at(-1)!;
	const raw =
		typeof frontmatterName === "string" && frontmatterName.trim() ? frontmatterName : fromPath.replace(/\.md$/i, "");
	return raw
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export interface DownloadedSkill {
	name: string;
	/** Where it goes: `<skills folder>/<name>/SKILL.md`. */
	path: string;
	text: string;
}

/** Downloads and checks the skill file at `url`; nothing is written. Throws with the reason it is not a skill. */
export async function downloadSkill(
	url: string,
	skillsDir: string,
	fetchImpl: typeof fetch = fetch,
): Promise<DownloadedSkill> {
	const response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "follow" });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const text = await response.text();
	if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(t("larger than 512 KB"));
	let frontmatter: Record<string, unknown>;
	try {
		frontmatter = parseFrontmatter(text).frontmatter;
	} catch {
		frontmatter = {};
	}
	if (typeof frontmatter.description !== "string" || !frontmatter.description.trim())
		throw new Error(t("no description in its front matter, so it is not a skill file"));
	const name = folderName(frontmatter.name, url);
	if (!name) throw new Error(t("no name in it"));
	return { name, path: join(skillsDir, name, "SKILL.md"), text };
}

/** Whether a skill of that folder already exists. */
export const skillExists = (skill: DownloadedSkill) => existsSync(skill.path);

export function writeSkill(skill: DownloadedSkill): void {
	mkdirSync(join(skill.path, ".."), { recursive: true });
	writeFileSync(skill.path, skill.text);
}
