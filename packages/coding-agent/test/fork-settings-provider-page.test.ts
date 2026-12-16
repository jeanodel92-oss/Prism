// fork: one row per provider in /settings › Models, before the models,
// opening a page with what applies to the whole provider: a server's model list and removal, the logout of a built-in
// provider. A model's page keeps only "Remove my changes" and "Remove this model from Prism".
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../src/fork/i18n/index.ts";
import { serverModelIds } from "../src/fork/remove-server-model.ts";
import { type ModelPageDeps, modelPagesSection, type ServerSyncOutcome } from "../src/fork/settings-model-page.ts";
import { pageOf, type SettingsPage } from "../src/fork/settings-pages.ts";
import type { SectionContext } from "../src/fork/settings-sections.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const ENTER = "\r";
const DOWN = "\x1b[B";
const ESC = "\x1b";

const model = (provider: string, id: string) =>
	({ provider, id, name: id, contextWindow: 32000, maxTokens: 4096, input: ["text"], reasoning: false }) as Model<Api>;

describe("fork: each provider's page in /settings › Models", () => {
	let dir: string;
	let deps: ModelPageDeps;
	let available: Model<Api>[];
	let outcome: ServerSyncOutcome;
	const context: SectionContext = { advanced: () => false, requestRender: () => {} };

	beforeAll(() => initTheme("dark"));
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "prism-provider-pages-"));
		const modelsPath = join(dir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					localai: {
						baseUrl: "http://127.0.0.1:1/v1",
						api: "openai-completions",
						apiKey: "none",
						models: [{ id: "hy4-flash" }, { id: "coder" }],
					},
				},
			}),
		);
		available = [
			model("localai", "hy4-flash"),
			model("localai", "coder"),
			model("anthropic", "claude-opus-5"),
			model("deepseek", "deepseek-v4"),
		];
		outcome = { message: "Removed: qwen-old." };
		deps = {
			modelsPath,
			capabilitiesFile: join(dir, "capabilities.json"),
			models: () => available,
			current: () => undefined,
			readServer: async () => undefined,
			reload: async (m) => m,
			serverModels: (m) => serverModelIds(modelsPath, m.provider),
			remove: vi.fn(async (m: Model<Api>) => {
				available = available.filter((other) => other.provider !== m.provider);
				return `Removed the server ${m.provider} and its models.`;
			}),
			syncServer: vi.fn(async () => outcome),
			// Signed in to Anthropic with /login; DeepSeek's key comes from an environment variable.
			loggedIn: (provider) => provider === "anthropic",
			logout: vi.fn(async (provider: string) => `Logged out of ${provider}`),
		};
	});
	afterEach(() => {
		setLanguage("en");
		rmSync(dir, { recursive: true, force: true });
	});

	const rowsPage = (page: SettingsPage | undefined) => {
		if (page?.kind !== "rows") throw new Error(`expected rows, got ${page?.kind}`);
		return page;
	};
	const item = (id: string) => {
		const found = modelPagesSection(deps)
			.items(context)
			.find((row) => row.id === id);
		if (!found) throw new Error(`no row ${id}`);
		return found;
	};

	it("lists the providers with something to do first, then the models; a model's page keeps its own actions", () => {
		const items = modelPagesSection(deps).items(context);
		expect(items.map((row) => [row.id, row.currentValue])).toEqual([
			["provider:localai", "server · 2 models"],
			["provider:anthropic", "signed in · 1 model"],
			["model:localai/hy4-flash", ""],
			["model:localai/coder", ""],
			["model:anthropic/claude-opus-5", ""],
			["model:deepseek/deepseek-v4", ""],
		]);
		const modelPage = rowsPage(pageOf(item("model:localai/hy4-flash"))!("", () => {}));
		expect(modelPage.items.map((row) => row.id)).toContain("remove-model");
		expect(modelPage.items.map((row) => row.id)).not.toContain("sync-server");
		expect(modelPage.items.map((row) => row.id)).not.toContain("remove-server");
		setLanguage("fr");
		expect(
			modelPagesSection(deps)
				.items(context)
				.slice(0, 2)
				.map((row) => row.currentValue),
		).toEqual(["serveur · 2 modèles", "connecté · 1 modèle"]);
	});

	// "1 modèle(s)". One key per number, in English and French.
	it("words a server's model count in the singular or the plural", () => {
		deps.serverModels = () => ["hy4-flash"];
		const page = (language: "en" | "fr") => {
			setLanguage(language);
			const row = item("provider:localai");
			const text = stripAnsi(
				row.submenu!("", () => {})
					.render(400)
					.join(" "),
			).replace(/\s+/g, " ");
			return { value: row.currentValue, text };
		};
		const en = page("en");
		expect(en.value).toBe("server · 1 model");
		expect(en.text).toContain("Remove the server localai and its model");
		expect(en.text).toContain("Prism lists the one model it read from it.");
		const fr = page("fr");
		expect(fr.value).toBe("serveur · 1 modèle");
		expect(fr.text).toContain("Retirer le serveur localai et son modèle");
		expect(fr.text).toContain("Prism liste le seul modèle qu’il y a lu.");
		expect(fr.text).not.toContain("(s)");

		deps.serverModels = () => ["hy4-flash", "coder"];
		const plural = page("fr");
		expect(plural.value).toBe("serveur · 2 modèles");
		expect(plural.text).toContain("Retirer le serveur localai et ses 2 modèles");
		expect(plural.text).toContain("Prism liste les 2 modèles qu’il y a lus.");
		expect(plural.text).not.toContain("(s)");
	});

	it("in the terminal: a server's page updates its list and asks which model replaces a removed one", async () => {
		const apply = vi.fn(
			async (chosen: Model<Api>) => `qwen-old is no longer on the server: ${chosen.id} replaces it.`,
		);
		outcome = {
			message: "Added: hy4-flash, coder. Removed: qwen-old.",
			choice: { gone: "qwen-old", asDefault: true, asCurrent: false, choices: available.slice(0, 2), apply },
		};
		let closedWith: string | undefined;
		const page = item("provider:localai").submenu!("", (value) => {
			closedWith = value;
		});
		const screen = () => stripAnsi(page.render(64).join(" ")).replace(/\s+/g, " ");
		expect(screen()).toContain("→ Update the model list of the server localai");
		expect(screen()).toContain("Remove the server localai and its 2 models");
		for (const line of page.render(40)) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		page.handleInput!(ENTER);
		await vi.waitFor(() =>
			expect(screen()).toContain("qwen-old is no longer on the server. Which model replaces it as the default?"),
		);
		page.handleInput!(DOWN);
		page.handleInput!(ENTER);
		await vi.waitFor(() => expect(apply).toHaveBeenCalledWith(expect.objectContaining({ id: "coder" })));
		await vi.waitFor(() => expect(screen()).toContain("coder replaces it."));
		page.handleInput!(ESC);
		expect(closedWith).toBe(
			"Added: hy4-flash, coder. Removed: qwen-old. qwen-old is no longer on the server: coder replaces it.",
		);
	});

	it("in the terminal: Esc on the choice leaves it and says to choose with /model", async () => {
		outcome = {
			message: "Removed: qwen-old.",
			choice: {
				gone: "qwen-old",
				asDefault: false,
				asCurrent: true,
				choices: available.slice(0, 2),
				apply: vi.fn(),
			},
		};
		const page = item("provider:localai").submenu!("", () => {});
		page.handleInput!(ENTER);
		const screen = () => stripAnsi(page.render(64).join(" ")).replace(/\s+/g, " ");
		await vi.waitFor(() => expect(screen()).toContain("in this conversation?"));
		page.handleInput!(ESC);
		expect(screen()).toContain("Choose another with /model.");
		expect(outcome.choice!.apply).not.toHaveBeenCalled();
	});

	it("in the terminal: removing the server asks first; logging out asks first", async () => {
		let closedWith: string | undefined;
		const server = item("provider:localai").submenu!("", (value) => {
			closedWith = value;
		});
		server.handleInput!(DOWN);
		server.handleInput!(ENTER);
		expect(stripAnsi(server.render(64).join("\n"))).toContain(
			"Enter again removes the server and its models, Esc keeps them",
		);
		server.handleInput!(ENTER);
		await vi.waitFor(() => expect(closedWith).toBe("Removed the server localai and its models."));

		let loggedOut: string | undefined;
		const anthropic = item("provider:anthropic").submenu!("", (value) => {
			loggedOut = value;
		});
		expect(stripAnsi(anthropic.render(64).join("\n"))).toContain("→ Log out of anthropic");
		anthropic.handleInput!(ENTER);
		anthropic.handleInput!(ESC);
		expect(deps.logout).not.toHaveBeenCalled();
		anthropic.handleInput!(ENTER);
		anthropic.handleInput!(ENTER);
		await vi.waitFor(() => expect(loggedOut).toBe("Logged out of anthropic"));
		expect(deps.logout).toHaveBeenCalledWith("anthropic");
	});

	it("in the window: the same actions as rows, the replacement as a row of its own", async () => {
		const apply = vi.fn(
			async (chosen: Model<Api>) => `qwen-old is no longer on the server: ${chosen.id} replaces it.`,
		);
		outcome = {
			message: "Removed: qwen-old.",
			choice: { gone: "qwen-old", asDefault: false, asCurrent: true, choices: available.slice(0, 2), apply },
		};
		let closedWith: string | undefined;
		const page = rowsPage(
			pageOf(item("provider:localai"))!("", (value) => {
				closedWith = value;
			}),
		);
		expect(page.items.map((row) => [row.id, row.label])).toEqual([
			["sync-server", "Update the model list of the server localai"],
			["remove-server", "Remove the server localai and its 2 models"],
		]);
		await page.onChange("sync-server", "update");
		await vi.waitFor(() => expect(page.description).toContain("Removed: qwen-old."));
		const choose = page.items.find((row) => row.id === "choose-replacement")!;
		expect(choose.label).toBe("qwen-old is no longer on the server. Which model replaces it in this conversation?");
		const select = pageOf(choose)!("", () => {});
		if (select.kind !== "select") throw new Error("expected select");
		expect(select.options.map((option) => option.value)).toEqual(["localai/hy4-flash", "localai/coder"]);
		await select.onSelect("localai/hy4-flash");
		expect(apply).toHaveBeenCalledWith(expect.objectContaining({ id: "hy4-flash" }));
		expect(page.items.map((row) => row.id)).toEqual(["sync-server", "remove-server"]);
		page.onClose();
		expect(closedWith).toBe("Removed: qwen-old. qwen-old is no longer on the server: hy4-flash replaces it.");

		const anthropic = rowsPage(pageOf(item("provider:anthropic"))!("", () => {}));
		expect(anthropic.items.map((row) => row.id)).toEqual(["logout"]);
		const confirm = pageOf(anthropic.items[0]!)!("", () => {});
		if (confirm.kind !== "select") throw new Error("expected select");
		expect(confirm.options.map((option) => option.label)).toEqual(["Log out", "Cancel"]);
		await confirm.onSelect("yes");
		expect(deps.logout).toHaveBeenCalledWith("anthropic");
		expect(anthropic.description).toBe("Logged out of anthropic");
		expect(anthropic.items).toEqual([]);
	});
});
