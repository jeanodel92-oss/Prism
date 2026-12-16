// fork: the saved model list (`enabledModels`, /scoped-models)
// and the default model follow what disappears: /logout, a model or server removed, a server that swapped models.
// Entries matching nothing at start are named once in the interface, never removed without a yes.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import type { ModelRuntime } from "../src/core/model-runtime.ts";
import { setLanguage } from "../src/fork/i18n/index.ts";
import { logoutProvider } from "../src/fork/login-operations.ts";
import modelSettings, { staleOffer } from "../src/fork/model-settings.ts";
import {
	entriesForNewModels,
	followServerChange,
	offerStaleEntries,
	pruneEntries,
	type SavedModelsAccess,
	savedModelsAccess,
	unmatchedEntries,
} from "../src/fork/saved-models.ts";

const model = (provider: string, id: string) =>
	({ provider, id, name: id, contextWindow: 32000, maxTokens: 4096, input: ["text"], reasoning: false }) as Model<Api>;

/** A saved list and default in memory, as `ctx.savedModels` gives them. */
function savedFake(patterns?: string[], defaultModel?: { provider: string; id: string }) {
	const state = { patterns, default: defaultModel };
	const access: SavedModelsAccess = {
		enabledModels: () => state.patterns,
		setEnabledModels: (next) => {
			state.patterns = next && next.length > 0 ? [...next] : undefined;
		},
		defaultModel: () => state.default,
		setDefaultModel: (provider, id) => {
			state.default = { provider, id };
		},
	};
	return { state, access };
}

afterEach(() => setLanguage("en"));

describe("fork: which entries of the saved list designate only what is gone", () => {
	const left = [model("anthropic", "claude-sonnet-5"), model("localai", "hy4-flash")];

	it("a removed model takes its exact entries (any case, with a thinking level), not the server's glob", () => {
		const patterns = [
			"localai/qwen3.8-27b-fp8",
			"LocalAI/Qwen3.8-27B-FP8:high",
			"localai/*",
			"localai/hy4-flash",
			"*sonnet*",
			"qwen3.8-27b-fp8",
		];
		expect(pruneEntries(patterns, { provider: "localai", ids: ["qwen3.8-27b-fp8"] }, left)).toEqual({
			kept: ["localai/*", "localai/hy4-flash", "*sonnet*", "qwen3.8-27b-fp8"],
			removed: ["localai/qwen3.8-27b-fp8", "LocalAI/Qwen3.8-27B-FP8:high"],
		});
	});

	it("a whole provider takes its exact entries and its globs, never a glob over providers or a bare id", () => {
		const patterns = [
			"openai/gpt-6-astra",
			"openai/*",
			"openai/**:low",
			"*sonnet*",
			"*/gpt-*",
			"gpt-6-astra",
			"llm.example.com-443/*",
		];
		expect(pruneEntries(patterns, { provider: "openai" }, left).removed).toEqual([
			"openai/gpt-6-astra",
			"openai/*",
			"openai/**:low",
		]);
		expect(pruneEntries(patterns, { provider: "llm.example.com-443" }, left).removed).toEqual([
			"llm.example.com-443/*",
		]);
	});

	it("keeps an entry that still matches a model (a provider still reachable by an environment variable)", () => {
		const still = [...left, model("openai", "gpt-6-astra")];
		expect(pruneEntries(["openai/gpt-6-astra", "openai/*"], { provider: "openai" }, still).removed).toEqual([]);
	});

	it("names the entries that match nothing", () => {
		expect(unmatchedEntries(["localai/hy4-flash", "openai/gpt-6-astra", "*sonnet*", "*nothing*"], left)).toEqual([
			"openai/gpt-6-astra",
			"*nothing*",
		]);
	});

	it("adds a server's new models only where the server had a place, and not when a glob covers them", () => {
		const fresh = [model("localai", "hy4-flash")];
		expect(entriesForNewModels(["localai/qwen-old"], [], "localai", fresh)).toEqual(["localai/hy4-flash"]);
		expect(entriesForNewModels(["localai/**"], ["localai/**"], "localai", fresh)).toEqual([]);
		expect(entriesForNewModels(["*sonnet*"], ["*sonnet*"], "localai", fresh)).toEqual([]);
		expect(
			entriesForNewModels(["anthropic/claude-sonnet-5"], ["anthropic/claude-sonnet-5"], "localai", fresh),
		).toEqual([]);
	});
});

describe("fork: a server that swapped models (followServerChange)", () => {
	const old = model("localai", "qwen-old");
	const input = (models: Model<Api>[], saved: SavedModelsAccess, current?: Model<Api>) => ({
		providerId: "localai",
		removed: ["qwen-old"],
		added: models.filter((m) => m.provider === "localai").map((m) => m.id),
		saved,
		models,
		available: models,
		current,
	});

	it("one model left: it replaces the default and the conversation's model; the list follows", () => {
		const saved = savedFake(["localai/qwen-old", "anthropic/claude"], { provider: "localai", id: "qwen-old" });
		const models = [model("localai", "hy4-flash"), model("anthropic", "claude")];
		const follow = followServerChange(input(models, saved.access, old));
		expect(saved.state.patterns).toEqual(["anthropic/claude", "localai/hy4-flash"]);
		expect(follow.replacement).toMatchObject({ gone: "qwen-old", asDefault: true, asCurrent: true });
		expect(follow.replacement?.model.id).toBe("hy4-flash");
		expect(follow.pending).toBeUndefined();
		expect(follow.inUse).toEqual({});
	});

	it("several models left: the choice is pending; a caller without an interface leaves both and says so", () => {
		const saved = savedFake(undefined, { provider: "localai", id: "qwen-old" });
		const models = [model("localai", "hy4-flash"), model("localai", "coder")];
		const follow = followServerChange(input(models, saved.access, model("anthropic", "claude")));
		expect(follow.replacement).toBeUndefined();
		expect(follow.pending).toMatchObject({ gone: "qwen-old", asDefault: true, asCurrent: false });
		expect(follow.pending?.choices.map((m) => m.id)).toEqual(["hy4-flash", "coder"]);
		// What the notice names (describeServerChange): the default is left as it is.
		expect(follow.inUse).toEqual({ current: undefined, default: "qwen-old" });
		expect(saved.state.default).toEqual({ provider: "localai", id: "qwen-old" });
		expect(saved.state.patterns).toBeUndefined();
	});

	it("nothing in use was removed: nothing to replace", () => {
		const saved = savedFake(undefined, { provider: "anthropic", id: "claude" });
		const follow = followServerChange(input([model("localai", "hy4-flash")], saved.access));
		expect(follow).toEqual({ inUse: {} });
	});
});

describe("fork: the session's scope follows the saved list", () => {
	it("drops models no longer available and takes in what new entries name, only when narrowed", () => {
		const a = model("localai", "a");
		const b = model("localai", "b");
		let available = [a, b];
		let scoped = [{ model: a }];
		const settings = {
			list: ["localai/a"] as string[] | undefined,
			getEnabledModels: () => settings.list,
			setEnabledModels: (patterns: string[] | undefined) => {
				settings.list = patterns;
			},
			getDefaultProvider: () => undefined,
			getDefaultModel: () => undefined,
			setDefaultModelAndProvider: vi.fn(),
		};
		const access = savedModelsAccess({
			settings,
			scopedModels: () => scoped,
			setScopedModels: (next) => {
				scoped = next;
			},
			available: () => available,
		});
		available = [b];
		access.setEnabledModels(["localai/b"]);
		expect(settings.list).toEqual(["localai/b"]);
		expect(scoped.map((entry) => entry.model.id)).toEqual(["b"]);
		access.setEnabledModels([]);
		expect(settings.list).toBeUndefined();
		expect(scoped).toEqual([]);
		// Unnarrowed, it stays so.
		access.setEnabledModels(["localai/b"]);
		expect(scoped).toEqual([]);
	});
});

describe("fork: /logout takes the provider's entries out of the saved list", () => {
	it("keeps the others and says which left", async () => {
		const available = [model("anthropic", "claude")];
		const runtime = {
			logout: vi.fn(async () => {}),
			getAvailableSnapshot: () => available,
		} as unknown as ModelRuntime;
		const saved = savedFake(["openai/gpt-6-astra", "openai/*", "anthropic/claude", "*sonnet*"]);
		const result = await logoutProvider(
			runtime,
			{ id: "openai", name: "OpenAI", authType: "api_key" } as never,
			saved.access,
		);
		expect(result).toEqual({
			message:
				"Removed stored API key for OpenAI. Environment variables and models.json config are unchanged. Removed from your model list: openai/gpt-6-astra, openai/*.",
		});
		expect(saved.state.patterns).toEqual(["anthropic/claude", "*sonnet*"]);
		setLanguage("fr");
		const again = savedFake(["openai/x"]);
		const fr = await logoutProvider(
			runtime,
			{ id: "openai", name: "OpenAI", authType: "oauth" } as never,
			again.access,
		);
		expect(fr).toEqual({ message: "Déconnecté de OpenAI Retirés de votre liste de modèles : openai/x." });
	});
});

describe("fork: the start names the entries that match nothing", () => {
	const available = [model("localai", "hy4-flash")];

	it("asks once, removes on yes, keeps on no", async () => {
		const ui = { select: vi.fn(async () => "Remove them"), notify: vi.fn() };
		const saved = savedFake(["localai/hy4-flash", "openai/gpt-6-astra", "localai/qwen-old"]);
		expect(await offerStaleEntries(saved.access, available, ui as never)).toEqual([
			"openai/gpt-6-astra",
			"localai/qwen-old",
		]);
		// the non-destructive answer comes first, the one the terminal and the window preselect.
		expect(ui.select).toHaveBeenCalledWith(
			"Remove entries from your model list?\nThese entries of your model list (/scoped-models) match no available model: openai/gpt-6-astra, localai/qwen-old. Remove them? Keep them if a server is only switched off.",
			["Keep them", "Remove them"],
		);
		expect(saved.state.patterns).toEqual(["localai/hy4-flash"]);
		expect(ui.notify).toHaveBeenCalledWith(
			"Removed from your model list: openai/gpt-6-astra, localai/qwen-old.",
			"info",
		);

		for (const answer of ["Keep them", undefined]) {
			const no = { select: vi.fn(async () => answer), notify: vi.fn() };
			const kept = savedFake(["localai/hy4-flash", "localai/qwen-old"]);
			expect(await offerStaleEntries(kept.access, available, no as never)).toEqual([]);
			expect(kept.state.patterns).toEqual(["localai/hy4-flash", "localai/qwen-old"]);
			expect(no.notify).not.toHaveBeenCalled();
		}

		const none = { select: vi.fn(), notify: vi.fn() };
		await offerStaleEntries(savedFake(["localai/hy4-flash"]).access, available, none as never);
		await offerStaleEntries(savedFake(undefined).access, available, none as never);
		expect(none.select).not.toHaveBeenCalled();
	});

	it("in French, keeping comes first and the French answer removes", async () => {
		setLanguage("fr");
		const ui = { select: vi.fn(async (_title: string, options: string[]) => options[1]), notify: vi.fn() };
		const saved = savedFake(["localai/hy4-flash", "localai/qwen-old"]);
		expect(await offerStaleEntries(saved.access, available, ui as never)).toEqual(["localai/qwen-old"]);
		expect(ui.select.mock.calls[0]?.[1]).toEqual(["Les garder", "Les retirer"]);
		expect(saved.state.patterns).toEqual(["localai/hy4-flash"]);
	});

	it("the extension asks at the first start of the process only, and never without an interface", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "prism-saved-models-"));
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		staleOffer.done = false;
		try {
			// /new loads the extensions again: each session gets a fresh instance, the question is still asked once.
			const load = () => {
				const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
				modelSettings({
					on: (event: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(event, handler),
					registerCommand: () => {},
				} as unknown as ExtensionAPI);
				return handlers;
			};
			const handlers = load();
			const select = vi.fn(async () => undefined);
			const ctx = (hasUI: boolean) =>
				({
					hasUI,
					model: undefined,
					modelRegistry: { getAvailable: () => available },
					savedModels: savedFake(["openai/gpt-6-astra"]).access,
					ui: { select, notify: vi.fn() },
				}) as unknown as ExtensionContext;
			handlers.get("session_start")!({ reason: "startup" }, ctx(false));
			expect(select).not.toHaveBeenCalled();
			handlers.get("session_start")!({ reason: "startup" }, ctx(true));
			handlers.get("session_shutdown")!({}, ctx(true));
			const next = load();
			next.get("session_start")!({ reason: "new" }, ctx(true));
			expect(select).toHaveBeenCalledTimes(1);
			next.get("session_shutdown")!({}, ctx(true));
		} finally {
			vi.unstubAllEnvs();
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});

// The engine as the window runs it: no stderr warning, the question reaches the client as a choice whose first
// (preselected) answer keeps the entries, and "Remove them" rewrites settings.json.
describe("fork: the start notice in the window's engine", () => {
	const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const resolverUrl = pathToFileURL(join(packageDir, "src/experimental/source-resolver.ts")).href;
	const cli = join(packageDir, "src/cli.ts");
	const children: ChildProcessWithoutNullStreams[] = [];
	const roots: string[] = [];
	afterEach(() => {
		for (const child of children.splice(0)) child.kill("SIGKILL");
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it("asks once in the interface and removes the entries on yes", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "prism-saved-models-rpc-")));
		roots.push(root);
		const dirs = { cwd: join(root, "work"), agentDir: join(root, "agent"), home: join(root, "home") };
		for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
		writeFileSync(join(dirs.agentDir, "permissions.json"), JSON.stringify({ mode: "ask" }));
		writeFileSync(
			join(dirs.agentDir, "models.json"),
			JSON.stringify({
				providers: {
					local: {
						baseUrl: "http://127.0.0.1:1/v1",
						api: "openai-completions",
						apiKey: "none",
						models: [{ id: "kept" }],
					},
				},
			}),
		);
		const settingsPath = join(dirs.agentDir, "settings.json");
		writeFileSync(
			settingsPath,
			JSON.stringify({
				defaultProvider: "local",
				defaultModel: "kept",
				enabledModels: ["local/kept", "openai/gpt-6-astra", "gone-server/*"],
			}),
		);
		const child = spawn(process.execPath, ["--import", resolverUrl, cli, "--mode", "rpc"], {
			cwd: dirs.cwd,
			env: {
				...process.env,
				HOME: dirs.home,
				PI_CODING_AGENT_DIR: dirs.agentDir,
				PRISM_CODING_AGENT_DIR: dirs.agentDir,
				[ENV_AGENT_DIR]: dirs.agentDir,
				PI_OFFLINE: "1",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		children.push(child);
		let err = "";
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			err += chunk;
		});
		let out = "";
		const notices: string[] = [];
		const asked = await new Promise<{ id: string; title: string; options: string[] }>((resolveAsk, reject) => {
			const timer = setTimeout(() => reject(new Error(`no select; stdout: ${out.slice(-2000)}\n${err}`)), 30_000);
			child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
				out += chunk;
				const lines = out.split("\n");
				out = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.startsWith("{")) continue;
					let record: {
						type?: string;
						method?: string;
						id?: string;
						message?: string;
						title?: string;
						options?: string[];
					};
					try {
						record = JSON.parse(line);
					} catch {
						continue;
					}
					if (record.type !== "extension_ui_request") continue;
					if (record.method === "notify" && record.message) notices.push(record.message);
					if (record.method === "select" && record.id && record.title && record.options) {
						clearTimeout(timer);
						resolveAsk({ id: record.id, title: record.title, options: record.options });
					}
				}
			});
		});
		expect(asked.title).toBe(
			"Remove entries from your model list?\nThese entries of your model list (/scoped-models) match no available model: openai/gpt-6-astra, gone-server/*. Remove them? Keep them if a server is only switched off.",
		);
		expect(asked.options).toEqual(["Keep them", "Remove them"]);
		child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: asked.id, value: "Remove them" })}\n`);
		await vi.waitFor(
			() => expect(JSON.parse(readFileSync(settingsPath, "utf8")).enabledModels).toEqual(["local/kept"]),
			{ timeout: 15_000 },
		);
		await vi.waitFor(() =>
			expect(notices).toContain("Removed from your model list: openai/gpt-6-astra, gone-server/*."),
		);
		expect(err).not.toContain("No models match pattern");
	}, 60_000);
});
