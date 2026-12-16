// fork: Plan mode and Goal mode never on together;
// a ready plan's choices are a checklist (/init first, a goal, a copy in a file, then one action); the tools of a mode
// are declared to the model only while that mode is on.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { type Component, setKeybindings } from "@earendil-works/pi-tui";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import type { ExtensionContext, ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { builtInExtensions } from "../src/extensions/index.ts";
import { setViewsClient } from "../src/fork/interactive-client.ts";
import { goalBridge, leaveOtherMode } from "../src/fork/mode-exclusivity.ts";
import { modeToolsWhenActive, withoutTools } from "../src/fork/mode-tools.ts";
import { planBridge } from "../src/fork/plan-bridge.ts";
import { RpcViews } from "../src/fork/rpc-views.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./suite/harness.ts";

const PLAN = "# Add a greeting\n\n1. Add greet() to src/greet.ts.\n2. Test it in test/greet.test.ts.";
const PLAN_TOOLS = ["plan_mode_question", "plan_mode_complete"];
const GOAL_TOOLS = ["goal_complete", "goal_blocked", "goal_wait"];
const DOWN = "\x1b[B";
const INIT = Symbol.for("prism.init");

type Context = { messages: Array<{ role: string }> };
type KitFactory = (
	tui: unknown,
	theme: unknown,
	keybindings: KeybindingsManager,
	done: (result: unknown) => void,
) => Component | Promise<Component>;

function entry(name: string) {
	const found = builtInExtensions.find((extension) => typeof extension !== "function" && extension.name === name);
	if (!found || typeof found === "function") throw new Error(`no built-in extension ${name}`);
	return found;
}

const declared = (context: Context) => getCurrentTools(context.messages).map((tool) => tool.name);

function userTexts(context: { messages: unknown[] }): string {
	return context.messages
		.filter((message) => (message as AgentMessage).role === "user")
		.map((message) => getMessageText(message))
		.join("\n");
}

const completePlan = (plan = PLAN) =>
	fauxAssistantMessage(fauxToolCall("plan_mode_complete", { plan }), { stopReason: "toolUse" });

/** The goal run's answer: `tool` with the goal_id of the goal's prompt. */
function goalTool(tool: "goal_complete" | "goal_wait", seen: Array<{ tools: string[]; goal?: string }>) {
	return (context: Context) => {
		const id = /<goal_id>\n(.+?)\n<\/goal_id>/.exec(userTexts(context))?.[1] ?? "";
		seen.push({ tools: declared(context), goal: goalBridge()?.current()?.text });
		const input: Record<string, string> =
			tool === "goal_complete"
				? { goal_id: id, summary: "Implemented and verified by the test." }
				: { goal_id: id, reason: "Waiting for the test." };
		return fauxAssistantMessage(fauxToolCall(tool, input), { stopReason: "toolUse" });
	};
}

/** Each pi-tui-kit screen the plug-ins open in the terminal: drawn, then answered with the next keys (Escape when none). */
function terminalMenus(width = 80) {
	const screens: string[][] = [];
	const keys: string[][] = [];
	const custom = ((factory: KitFactory) =>
		new Promise((resolve) => {
			void Promise.resolve(
				factory({ terminal: { rows: 40 }, requestRender() {} }, theme, new KeybindingsManager({}), resolve),
			).then((component) => {
				screens.push(component.render(width).map((line) => stripAnsi(line)));
				for (const key of keys.shift() ?? ["\x1b"]) component.handleInput?.(key);
			});
		})) as unknown as ExtensionUIContext["custom"];
	return { screens, keys, custom };
}

describe("fork: Plan and Goal modes", () => {
	let agentDir: string;
	const savedAgentDir = process.env[ENV_AGENT_DIR];
	const harnesses: Harness[] = [];

	beforeAll(() => {
		initTheme("prism");
		setKeybindings(new KeybindingsManager({}));
	});
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "prism-plan-goal-"));
		process.env[ENV_AGENT_DIR] = agentDir;
	});
	afterEach(() => {
		setViewsClient();
		delete (globalThis as Record<symbol, unknown>)[INIT];
		for (const harness of harnesses.splice(0)) harness.cleanup();
		if (savedAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = savedAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	});
	afterAll(() => {
		delete (globalThis as Record<symbol, unknown>)[Symbol.for("prism.goal")];
		delete (globalThis as Record<symbol, unknown>)[Symbol.for("prism.plan-mode")];
	});

	async function start(ui: Partial<ExtensionUIContext> = {}, mode: "tui" | "rpc" = "tui") {
		const notes: string[] = [];
		const questions: string[] = [];
		const statuses = new Map<string, string | undefined>();
		const answers: boolean[] = [];
		const harness = await createHarness({
			extensionFactories: [
				{ name: "pi-plan-mode", factory: entry("pi-plan-mode").factory },
				{ name: "pi-goal", factory: entry("pi-goal").factory },
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({
				notify: (message) => void notes.push(message),
				setStatus: (key, value) => void statuses.set(key, value as string | undefined),
				confirm: async (title) => {
					questions.push(title);
					return answers.shift() ?? false;
				},
				...ui,
			}),
			mode,
		});
		const ctx = harness.session.extensionRunner.createContext() as ExtensionContext;
		const plan = planBridge();
		if (!plan) throw new Error("the plan module did not publish its bridge");
		const sent = () =>
			harness.session.messages.flatMap((message) => (message.role === "user" ? [getMessageText(message)] : []));
		return { harness, ctx, plan, notes, questions, statuses, answers, sent };
	}

	it("drops only the named declarations, and an emptied later system message", () => {
		const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
		const messages = [
			{ role: "system", content: "prompt", toolsAdded: [tool("read"), tool("plan_mode_complete")], timestamp: 0 },
			{ role: "user", content: "hi", timestamp: 1 },
			{ role: "system", content: "", toolsAdded: [tool("plan_mode_question")], timestamp: 2 },
			{ role: "system", content: "", toolsAdded: [tool("web")], timestamp: 3 },
		] as AgentMessage[];
		const out = withoutTools(messages, PLAN_TOOLS);
		expect(out?.map((message) => message.role)).toEqual(["system", "user", "system"]);
		expect(getCurrentTools(out ?? []).map((entry) => entry.name)).toEqual(["read", "web"]);
		expect(withoutTools(messages, ["nothing"])).toBeUndefined();
	});

	it("declares a mode's tools only while that mode is on, unless the setting says always", async () => {
		const { harness, plan, ctx } = await start();
		const requests: string[][] = [];
		const record = (context: Context) => {
			requests.push(declared(context));
			return fauxAssistantMessage("ok");
		};
		harness.setResponses([record]);
		await harness.session.prompt("hi");
		expect(requests[0]).toContain("read");
		for (const name of [...PLAN_TOOLS, ...GOAL_TOOLS]) expect(requests[0]).not.toContain(name);

		await plan.toggle(ctx);
		expect(plan.enabled?.()).toBe(true);
		harness.setResponses([record]);
		await harness.session.prompt("plan something");
		for (const name of PLAN_TOOLS) expect(requests[1]).toContain(name);
		for (const name of GOAL_TOOLS) expect(requests[1]).not.toContain(name);
		// Still registered and active: the plug-ins' own checks pass.
		expect(harness.session.getActiveToolNames()).toEqual(expect.arrayContaining([...PLAN_TOOLS, ...GOAL_TOOLS]));

		await plan.toggle(ctx);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ modeToolsWhenActive: false }));
		harness.setResponses([record]);
		await harness.session.prompt("again");
		expect(requests[2]).toEqual(expect.arrayContaining([...PLAN_TOOLS, ...GOAL_TOOLS]));
	});

	it("tells the user and the model what Plan mode does to the tools, as the setting has it", async () => {
		const widgets: string[] = [];
		const { harness, plan, ctx } = await start({
			setWidget: (_key, widget) => {
				if (typeof widget !== "function") return;
				const component = widget({} as Parameters<typeof widget>[0], theme);
				widgets.push(component.render(400).map(stripAnsi).join("\n"));
			},
		});
		const contracts: string[] = [];
		const record = (context: Context) => {
			contracts.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("ok");
		};
		await plan.toggle(ctx);
		harness.setResponses([record]);
		await harness.session.prompt("plan something");
		expect(widgets.at(-1)).toContain("The model also gets Plan mode's own tools; its other tools stay as they are.");
		expect(widgets.at(-1)).not.toContain("Model-visible tools stay unchanged");
		expect(contracts[0]).toContain("Plan Mode adds its own tools (plan_mode_question, plan_mode_complete)");
		expect(contracts[0]).not.toContain("keeps the session's model-visible tool schemas unchanged");

		await plan.toggle(ctx);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ modeToolsWhenActive: false }));
		await plan.toggle(ctx);
		harness.setResponses([record]);
		await harness.session.prompt("plan again");
		expect(widgets.at(-1)).toContain("Model-visible tools stay unchanged.");
		expect(contracts[1]).toContain("Plan Mode keeps the session's model-visible tool schemas unchanged and enforces");
	});

	it("asks to leave Plan mode before a goal starts; no changes nothing, yes switches", async () => {
		const { harness, plan, ctx, questions, answers, sent } = await start();
		await plan.toggle(ctx);
		await harness.session.prompt("/goal Write the docs");
		expect(questions).toEqual(["Leave Plan mode?"]);
		expect(plan.enabled?.()).toBe(true);
		expect(goalBridge()?.current()).toBeUndefined();
		expect(sent()).toEqual([]);

		const seen: Array<{ tools: string[]; goal?: string }> = [];
		harness.setResponses([goalTool("goal_complete", seen)]);
		answers.push(true);
		await harness.session.prompt("/goal Write the docs");
		await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
		await harness.session.waitForIdle();
		expect(questions).toEqual(["Leave Plan mode?", "Leave Plan mode?"]);
		expect(plan.enabled?.()).toBe(false);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.goal).toBe("Write the docs");
		for (const name of GOAL_TOOLS) expect(seen[0]?.tools).toContain(name);
		for (const name of PLAN_TOOLS) expect(seen[0]?.tools).not.toContain(name);
	});

	// turning Plan mode on cleared the goal; it now pauses it, and /goal resume continues it.
	it("pauses a running goal before Plan mode turns on, and /goal resume continues it after leaving Plan mode", async () => {
		const { harness, plan, ctx, questions, answers } = await start();
		const seen: Array<{ tools: string[]; goal?: string }> = [];
		// The goal's first turn waits for the user: the goal stays active while the session is idle.
		harness.setResponses([goalTool("goal_wait", seen), fauxAssistantMessage("Waiting for the test.")]);
		await harness.session.prompt("/goal Write the docs");
		await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
		await harness.session.waitForIdle();
		expect(goalBridge()?.current()?.status).toBe("active");

		// No changes nothing.
		await plan.toggle(ctx);
		expect(questions).toEqual(["Pause the goal?"]);
		expect(plan.enabled?.()).toBe(false);
		expect(goalBridge()?.current()).toEqual({ text: "Write the docs", status: "active" });

		// Yes pauses the goal, never clears it.
		answers.push(true);
		await plan.toggle(ctx);
		expect(questions).toEqual(["Pause the goal?", "Pause the goal?"]);
		expect(plan.enabled?.()).toBe(true);
		expect(goalBridge()?.current()).toEqual({ text: "Write the docs", status: "paused" });

		// A goal that does not run does not stop Plan mode: no question.
		await plan.toggle(ctx);
		expect(plan.enabled?.()).toBe(false);
		await plan.toggle(ctx);
		expect(plan.enabled?.()).toBe(true);
		expect(questions).toHaveLength(2);
		expect(goalBridge()?.current()?.status).toBe("paused");

		// The reverse: resuming asks to leave Plan mode, then the same goal runs again.
		harness.setResponses([goalTool("goal_complete", seen)]);
		answers.push(true);
		await harness.session.prompt("/goal resume");
		await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 5_000 });
		await harness.session.waitForIdle();
		expect(questions).toEqual(["Pause the goal?", "Pause the goal?", "Leave Plan mode?"]);
		expect(plan.enabled?.()).toBe(false);
		expect(seen[1]?.goal).toBe("Write the docs");
		for (const name of GOAL_TOOLS) expect(seen[1]?.tools).toContain(name);
	});

	it("refuses with what to do when nobody can answer, and lets a paused goal be", async () => {
		const goal = { text: "Ship it", status: "active" };
		const goals = { current: () => goal, clear: () => {}, pause: () => {}, start: async () => {} };
		(globalThis as Record<symbol, unknown>)[Symbol.for("prism.goal")] = goals;
		const ctx = { hasUI: false, isIdle: () => true } as unknown as ExtensionContext;
		await expect(leaveOtherMode("plan", ctx)).rejects.toThrow("pause the goal first (/goal pause)");
		goal.status = "paused";
		await expect(leaveOtherMode("plan", ctx)).resolves.toBe(true);
		delete (globalThis as Record<symbol, unknown>)[Symbol.for("prism.goal")];
	});

	it("checklist in the terminal: a goal ticked runs the plan as a goal and leaves Plan mode", async () => {
		const menus = terminalMenus();
		const { harness, plan, ctx, statuses } = await start({ custom: menus.custom });
		await plan.toggle(ctx);
		const seen: Array<{ tools: string[]; goal?: string }> = [];
		harness.setResponses([completePlan(), goalTool("goal_complete", seen)]);
		// Tick the goal (first row), then go down past the file to "Implement here".
		menus.keys.push([" "], [DOWN, DOWN, "\r"]);
		await harness.session.prompt("plan a greeting");
		await harness.session.waitForIdle();

		const [first, second] = menus.screens.map((screen) => screen.join("\n"));
		expect(first).toContain("Proposed plan ready. What next?");
		expect(first).toContain("[ ] Carry it out as a goal");
		expect(first).toContain("[ ] Also save the plan to a file");
		expect(first).not.toContain("Initialise the project first");
		expect(first).toMatch(/Revise the plan/);
		expect(first).not.toMatch(/\[-\] Revise the plan/);
		expect(second).toContain("[x] Carry it out as a goal");
		expect(second).toContain("[-] Revise the plan");
		expect(second).toContain("[-] Leave Plan mode");

		expect(plan.enabled?.()).toBe(false);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.goal).toBe(`Carry out this approved plan until every step is done and verified:\n\n${PLAN}`);
		for (const name of GOAL_TOOLS) expect(seen[0]?.tools).toContain(name);
		for (const name of PLAN_TOOLS) expect(seen[0]?.tools).not.toContain(name);
		// The goal carries the plan: no plan is left saved.
		expect(statuses.get("plan-mode")).toBeUndefined();
	});

	it("checklist in the terminal: a copy in a free file, then Leave Plan mode", async () => {
		const menus = terminalMenus();
		const { harness, plan, ctx, notes } = await start({ custom: menus.custom });
		writeFileSync(join(harness.tempDir, "PLAN.md"), "older plan\n");
		await plan.toggle(ctx);
		harness.setResponses([completePlan()]);
		// Rows: goal, file, Implement here, Start fresh, Revise, Save for later, Leave Plan mode.
		menus.keys.push([DOWN, " "], [DOWN, DOWN, DOWN, DOWN, DOWN, "\r"]);
		await harness.session.prompt("plan a greeting");
		await harness.session.waitForIdle();

		expect(menus.screens[1]?.join("\n")).toContain("Writes PLAN-2.md; an existing file is never replaced.");
		expect(plan.enabled?.()).toBe(false);
		expect(readFileSync(join(harness.tempDir, "PLAN.md"), "utf8")).toBe("older plan\n");
		expect(readFileSync(join(harness.tempDir, "PLAN-2.md"), "utf8")).toBe(`${PLAN}\n`);
		expect(notes).toContain("Plan mode disabled. Proposed plan discarded.");
	});

	it("checklist: /init first, then the implementation once the project is set up", async () => {
		const menus = terminalMenus();
		const { harness, plan, ctx, notes, sent } = await start({ custom: menus.custom });
		let initialised = false;
		const inits: string[] = [];
		(globalThis as Record<symbol, unknown>)[INIT] = {
			status: () => (initialised ? "initialised" : "new"),
			fromPlan: (text: string) => {
				inits.push(text);
				void harness.session.sendUserMessage(`/init\n\n${text}`);
				return true;
			},
		};
		await plan.toggle(ctx);
		harness.setResponses([
			completePlan(),
			() => {
				initialised = true;
				return fauxAssistantMessage("Continuity documents written.");
			},
			fauxAssistantMessage("Implemented."),
		]);
		// Rows: init, goal, file, Implement here…
		menus.keys.push([" "], [DOWN, DOWN, DOWN, "\r"]);
		await harness.session.prompt("plan a greeting");
		await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0), { timeout: 5_000 });
		await harness.session.waitForIdle();

		expect(menus.screens[0]?.join("\n")).toContain("[ ] Initialise the project first (/init)");
		expect(inits).toEqual([PLAN]);
		expect(notes).toContain("/init runs first: the implementation starts once the project is set up.");
		const texts = sent();
		expect(texts.at(-2)).toBe(`/init\n\n${PLAN}`);
		expect(texts.at(-1)).toContain("Implement the plan");
		expect(texts.at(-1)).toContain(PLAN);
		expect(plan.enabled?.()).toBe(false);
	});

	it("checklist: when /init does not set the project up, the plan stays saved", async () => {
		const menus = terminalMenus();
		const { harness, plan, ctx, notes, sent, statuses } = await start({ custom: menus.custom });
		(globalThis as Record<symbol, unknown>)[INIT] = {
			status: () => "new",
			fromPlan: (text: string) => {
				void harness.session.sendUserMessage(`/init\n\n${text}`);
				return true;
			},
		};
		await plan.toggle(ctx);
		harness.setResponses([completePlan(), fauxAssistantMessage("Which name should the project use?")]);
		menus.keys.push([" "], [DOWN, DOWN, DOWN, "\r"]);
		await harness.session.prompt("plan a greeting");
		await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0), { timeout: 5_000 });
		await harness.session.waitForIdle();
		await vi.waitFor(() =>
			expect(notes).toContain(
				"The implementation did not start: /init did not finish. The plan is saved: open /plan to implement it.",
			),
		);
		expect(sent().at(-1)).toBe(`/init\n\n${PLAN}`);
		expect(statuses.get("plan-mode")).toBe("plan saved");
		expect(plan.enabled?.()).toBe(false);
	});

	it("checklist in the window: ticks and actions as native controls, unavailable actions say why", async () => {
		const records: Array<{ type: string; id?: string; menu?: Record<string, unknown> }> = [];
		const views = new RpcViews((record) => records.push(record as (typeof records)[number]));
		views.handleCommand({ type: "set_views", columns: 100, rows: 30, nativeMenus: true });
		const { harness, plan, ctx } = await start({ custom: (factory, opts) => views.custom(factory, opts) }, "rpc");
		type Item = { id: string; label: string; selected?: boolean; disabled?: boolean; disabledReason?: string };
		const menu = () =>
			records.filter((record) => record.type === "view_frame").at(-1)?.menu as
				| { kind: string; title: string; items: Item[]; actions: Item[] }
				| undefined;
		const act = (action: object) =>
			views.handleCommand({
				type: "view_action",
				viewId: records.filter((record) => record.type === "view_open").at(-1)?.id ?? "",
				action,
			});
		await plan.toggle(ctx);
		harness.setResponses([completePlan()]);
		const done = harness.session.prompt("plan a greeting");
		await vi.waitFor(() => expect(menu()?.kind).toBe("multiSelect"), { timeout: 5_000 });
		expect(menu()?.title).toBe("Proposed plan ready. What next?");
		expect(menu()?.items.map((item) => item.id)).toEqual(["goal", "file"]);

		act({ kind: "multiSelect", itemId: "goal", selected: true });
		await vi.waitFor(() => expect(menu()?.items.find((item) => item.id === "goal")?.selected).toBe(true));
		const save = menu()?.actions.find((item) => item.id === "save");
		expect(save).toMatchObject({ disabled: true, disabledReason: "Untick /init and the goal to choose this." });

		act({ kind: "multiSelect", itemId: "goal", selected: false });
		await vi.waitFor(() => expect(menu()?.items.find((item) => item.id === "goal")?.selected).toBe(false));
		act({ kind: "multiSelect", itemId: "file", selected: true });
		await vi.waitFor(() => expect(menu()?.items.find((item) => item.id === "file")?.selected).toBe(true));
		act({ kind: "activate", itemId: "save" });
		await done;
		await harness.session.waitForIdle();
		await vi.waitFor(() => expect(existsSync(join(harness.tempDir, "PLAN.md"))).toBe(true));
		expect(plan.enabled?.()).toBe(false);
	});

	it("modeToolsWhenActive caches settings.json and invalidates when settings.json changes", () => {
		const dir = mkdtempSync(join(tmpdir(), "prism-mode-tools-cache-"));
		try {
			expect(modeToolsWhenActive(dir)).toBe(true);
			writeFileSync(join(dir, "settings.json"), JSON.stringify({ modeToolsWhenActive: false }));
			expect(modeToolsWhenActive(dir)).toBe(false);
			expect(modeToolsWhenActive(dir)).toBe(false);
			writeFileSync(join(dir, "settings.json"), JSON.stringify({ modeToolsWhenActive: true }));
			expect(modeToolsWhenActive(dir)).toBe(true);
			rmSync(join(dir, "settings.json"));
			expect(modeToolsWhenActive(dir)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
