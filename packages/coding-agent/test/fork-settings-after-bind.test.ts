// fork: the terminal is drawn before the session's extensions are bound (renderBeforeBind). A
// /settings opened in that time was built without the items that depend on extension commands (Tools: 160 settings
// instead of 163) and never updated. It now waits for the binding.
import { describe, expect, it } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

type SettingsContext = { extensionsBinding: Promise<void> | undefined; settingsOpened: number };
type InteractiveModePrototype = { showSettingsSelector(this: SettingsContext): Promise<void> };

const prototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

describe("fork: /settings waits for the extensions", () => {
	it("builds the menu only once the extensions are bound", async () => {
		let bound = () => {};
		const context: SettingsContext = {
			extensionsBinding: new Promise<void>((resolve) => {
				bound = resolve;
			}),
			settingsOpened: 0,
		};
		// The context has no session: past the wait, building the menu fails, which is enough to see it started.
		const opening = prototype.showSettingsSelector.call(context).catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(context.settingsOpened).toBe(0);
		bound();
		await opening;
		expect(context.settingsOpened).toBe(1);
	});

	it("still opens when the binding failed", async () => {
		const context: SettingsContext = { extensionsBinding: Promise.reject(new Error("bind")), settingsOpened: 0 };
		await prototype.showSettingsSelector.call(context).catch(() => {});
		expect(context.settingsOpened).toBe(1);
	});
});
