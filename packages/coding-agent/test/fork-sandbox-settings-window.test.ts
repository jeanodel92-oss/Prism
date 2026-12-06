// fork: the Prism window draws /settings › Permissions & sandbox from the
// same rows (settings-native.ts). The simple interface's Sandbox switch is a two-value choice there and saves
// sandbox.modes.<this mode> in settings.json, as the window's /perm box does; the advanced interface opens one page
// with a switch per mode and /sandbox's lines.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { setViewsClient } from "../src/fork/interactive-client.ts";
import permissionsExtension from "../src/fork/permissions.ts";
import { handleBuiltinCommand } from "../src/fork/rpc-builtins.ts";
import { RpcViews } from "../src/fork/rpc-views.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, type Harness } from "./suite/harness.ts";

interface Item {
	id: string;
	label: string;
	currentValue?: string;
	values?: string[];
	disabled?: boolean;
}
interface Menu {
	screenId: string;
	title: string;
	lines?: string[];
	items: Item[];
}
type Record_ = { type: string; id?: string; menu?: Menu };

describe("fork: the Sandbox row in the Prism window's settings", () => {
	let dir: string;
	let harness: Harness | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "prism-sandbox-window-"));
		vi.stubEnv(ENV_AGENT_DIR, dir);
		// The sandbox off in every mode: no bubblewrap is started when the session begins.
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({ sandbox: { modes: { safe: false, ask: false, broad: false } } }),
		);
		initTheme("dark");
	});
	afterEach(async () => {
		await harness?.session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		harness?.cleanup();
		harness = undefined;
		setViewsClient();
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	async function engine(mode: "simple" | "advanced") {
		const records: Record_[] = [];
		const views = new RpcViews((record) => records.push(record as Record_));
		views.handleCommand({ type: "set_views", columns: 100, rows: 30, nativeMenus: true });
		harness = await createHarness({ extensionFactories: [{ name: "permissions", factory: permissionsExtension }] });
		harness.session.settingsManager.setInterfaceMode(mode);
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ custom: (factory, opts) => views.custom(factory, opts) }),
			mode: "rpc",
		});
		const session = harness.session;
		const done = handleBuiltinCommand(
			{ type: "settings", id: "s", domain: "permissions" },
			session,
			{} as never,
			views,
			async () => {},
		);
		const menu = () => records.filter((record) => record.type === "view_frame").at(-1)?.menu as Menu;
		const viewId = () => records.filter((record) => record.type === "view_open").at(-1)?.id ?? "";
		const act = (action: object) => views.handleCommand({ type: "view_action", viewId: viewId(), action });
		const row = (label: string) => menu().items.find((item) => item.label === label);
		// A save in progress refuses actions until it ends, as the window's busy screen does.
		const back = () => vi.waitFor(() => expect(act({ kind: "back" })).toMatchObject({ success: true }));
		await vi.waitFor(() => expect(menu()?.screenId).toBe("settings:permissions"));
		// Back to the domains, then closed.
		const close = async () => {
			await back();
			await vi.waitFor(() => expect(menu().screenId).toBe("settings:domains"));
			await back();
			await done;
		};
		return { menu, act, row, back, close };
	}

	const saved = () => JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).sandbox.modes;

	it("switches the sandbox for the session's mode in the simple interface", async () => {
		const e = await engine("simple");
		// No mode configured: the session starts in broad.
		expect(e.row("Sandbox")).toMatchObject({
			currentValue: "off in this mode",
			values: ["on in this mode", "off in this mode"],
		});
		expect(e.row("In modes")).toBeUndefined();
		expect(e.act({ kind: "setting", itemId: e.row("Sandbox")!.id, value: "on in this mode" })).toMatchObject({
			success: true,
		});
		expect(saved()).toEqual({ safe: false, ask: false, broad: true });
		// The row is drawn again once the sandbox started; without bubblewrap it says the sandbox does not work.
		await vi.waitFor(() => expect(e.row("Sandbox")?.currentValue).toMatch(/^(on in this mode|not working)$/), {
			timeout: 10_000,
		});
		if (e.row("Sandbox")?.currentValue === "on in this mode") {
			expect(e.act({ kind: "setting", itemId: e.row("Sandbox")!.id, value: "off in this mode" })).toMatchObject({
				success: true,
			});
			expect(saved()).toEqual({ safe: false, ask: false, broad: false });
			await vi.waitFor(() => expect(e.row("Sandbox")?.currentValue).toBe("off in this mode"), { timeout: 10_000 });
		}
		await e.close();
	});

	it("opens one page with a switch per mode and /sandbox's lines in the advanced interface", async () => {
		const e = await engine("advanced");
		expect(e.row("In modes")).toBeUndefined();
		expect(e.row("Sandbox")).toMatchObject({ currentValue: "off in this mode" });
		e.act({ kind: "setting", itemId: e.row("Sandbox")!.id });
		await vi.waitFor(() => expect(e.menu().screenId).toBe("settings-page:Sandbox"));
		expect(e.menu().lines?.[0]).toBe("Shell commands of the modes switched on below run in the sandbox.");
		expect(e.menu().lines).toContain("Sandbox: off in broad mode");
		expect(e.menu().lines?.some((line) => line.startsWith("Allowed hosts:"))).toBe(true);
		expect(e.menu().items.map((item) => [item.label, item.currentValue])).toEqual([
			["safe", "off"],
			["ask", "off"],
			["broad", "off"],
			["unrestricted", "off"],
		]);
		expect(e.act({ kind: "setting", itemId: e.row("safe")!.id, value: "on" })).toMatchObject({ success: true });
		expect(saved()).toMatchObject({ safe: true, broad: false });
		await vi.waitFor(() => expect(e.row("safe")?.currentValue).toBe("on"));
		await e.back();
		await vi.waitFor(() => expect(e.menu().screenId).toBe("settings:permissions"));
		await e.close();
	});
});
