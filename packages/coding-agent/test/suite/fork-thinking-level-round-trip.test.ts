// fork: switching to a model without reasoning and back keeps the thinking level that was asked
// for. The switch to the plain model clamped the level to "off", and the way back started from that "off".
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

describe("fork: thinking level across a model without reasoning", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup() {
		const harness = await createHarness({
			models: [
				{ id: "thinker", name: "Thinker", reasoning: true },
				{ id: "plain", name: "Plain", reasoning: false },
			],
		});
		harnesses.push(harness);
		expect(harness.session.model?.id).toBe("thinker");
		return harness;
	}

	it("restores the level chosen before the round trip", async () => {
		const harness = await setup();
		harness.session.setThinkingLevel("high");
		await harness.session.setModel(harness.getModel("plain")!);
		expect(harness.session.thinkingLevel).toBe("off");
		await harness.session.setModel(harness.getModel("thinker")!);
		expect(harness.session.thinkingLevel).toBe("high");
	});

	it("keeps the starting level when nothing was chosen", async () => {
		const harness = await setup();
		// The level a session starts with is set on the agent directly (sdk.ts), not through setThinkingLevel.
		harness.session.agent.state.thinkingLevel = "medium";
		await harness.session.setModel(harness.getModel("plain")!);
		await harness.session.setModel(harness.getModel("thinker")!);
		expect(harness.session.thinkingLevel).toBe("medium");
	});

	it("still lets a global default decide when there is one", async () => {
		const harness = await setup();
		harness.settingsManager.setDefaultThinkingLevel("low");
		harness.session.setThinkingLevel("high");
		await harness.session.setModel(harness.getModel("plain")!);
		await harness.session.setModel(harness.getModel("thinker")!);
		expect(harness.session.thinkingLevel).toBe("low");
	});
});
