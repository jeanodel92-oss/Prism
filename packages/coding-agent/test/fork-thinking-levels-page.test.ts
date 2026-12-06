// fork: the thinking levels of a model's page, one row per level (offered or hidden,
// value sent), written as the model's thinkingLevelMap correction in models.json.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { SettingItem } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { t } from "../src/fork/i18n/index.ts";
import { readModelCorrection, writeThinkingLevelMap } from "../src/fork/model-settings.ts";
import { pageOf, type SettingsPage } from "../src/fork/settings-pages.ts";
import { thinkingLevelsPage } from "../src/fork/settings-thinking-levels-page.ts";

const MODEL = "qwen";
/** What vLLM detection wrote for the maintainer's Qwen 4 (fork-vllm.test.ts). */
const DETECTED: ThinkingLevelMap = {
	off: "none",
	minimal: null,
	low: "low",
	medium: null,
	high: "high",
	xhigh: "xhigh",
	max: null,
};

type Rows = Extract<SettingsPage, { kind: "rows" }>;

describe("fork: thinking levels page", () => {
	let tempDir = "";
	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		tempDir = "";
	});

	async function setup() {
		tempDir = mkdtempSync(join(tmpdir(), "prism-levels-"));
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					box: {
						baseUrl: "http://127.0.0.1:9/v1",
						api: "openai-completions",
						apiKey: "none",
						models: [{ id: MODEL, reasoning: true, thinkingLevelMap: DETECTED }],
					},
				},
			}),
		);
		const load = async (): Promise<Model<Api>> => {
			const runtime = await ModelRuntime.create({
				authPath: join(tempDir, "auth.json"),
				modelsPath,
				allowModelNetwork: false,
			});
			return runtime.getModel("box", MODEL)!;
		};
		let model = await load();
		const correction = () => readModelCorrection(modelsPath, "box", MODEL).thinkingLevelMap as ThinkingLevelMap;
		let closed = false;
		const page = thinkingLevelsPage(
			{
				model: () => model,
				correction,
				server: () => "off=none low high xhigh",
				write: async (map) => {
					await writeThinkingLevelMap(modelsPath, model, map);
					model = await load();
				},
				requestRender: () => {},
			},
			() => {
				closed = true;
			},
		) as Rows;
		const row = (id: string) => page.items.find((item) => item.id === id)!;
		const open = (item: SettingItem, close: () => void = () => {}) =>
			pageOf(item)!(item.currentValue, close) as SettingsPage;
		return { page, row, open, correction, model: () => model, closed: () => closed };
	}

	it("shows each level offered with its value, or hidden", async () => {
		const { page, row } = await setup();
		expect(page.items.map((item) => item.id)).toEqual([
			"off",
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
			"original",
		]);
		expect(row("off").currentValue).toBe("offered · sends none");
		expect(row("minimal").currentValue).toBe(t("not offered"));
		expect(row("xhigh").currentValue).toBe("offered · sends xhigh");
		expect(row("original").currentValue).toBe(t("in use"));
		expect(page.description).toContain("off=none low high xhigh");
	});

	it("offers a hidden level with its own name, hides one, sets and clears a value", async () => {
		const { row, open, correction, model } = await setup();
		const medium = open(row("medium")) as Rows;
		medium.onChange("offered", t("yes"));
		await vi.waitFor(() => expect(row("medium").currentValue).toBe("offered · sends medium"));
		expect(correction()).toEqual({ medium: "medium" });
		expect(medium.items.find((item) => item.id === "offered")!.currentValue).toBe(t("yes"));

		medium.onChange("offered", t("no"));
		await vi.waitFor(() => expect(row("medium").currentValue).toBe(t("not offered")));
		expect(correction()).toEqual({ medium: null });
		expect(model().thinkingLevelMap?.medium).toBeNull();

		const high = open(row("high")) as Rows;
		const value = open(high.items.find((item) => item.id === "value")!);
		if (value.kind !== "input") throw new Error("expected an input page");
		expect(value.input.current).toBe('"high"');
		expect(value.input.parse("bad value")).toBeInstanceOf(Error);
		await value.input.save("max");
		expect(correction()).toEqual({ medium: null, high: "max" });
		expect(row("high").currentValue).toBe("offered · sends max");
		// Quoted, so the settings list does not translate it.
		expect(high.items.find((item) => item.id === "value")!.currentValue).toBe('"max"');
		// Empty goes back to the detected value: the correction no longer names the level.
		await value.input.save(undefined);
		expect(correction()).toEqual({ medium: null });
		expect(model().thinkingLevelMap?.high).toBe("high");
	});

	it("off back on takes its detected value again; the last offered level stays", async () => {
		const { page, row, open, correction, model } = await setup();
		const off = open(row("off")) as Rows;
		off.onChange("offered", t("no"));
		await vi.waitFor(() => expect(row("off").currentValue).toBe(t("not offered")));
		expect(correction()).toEqual({ off: null });
		// Back on: the correction drops off, and detection's "none" applies again.
		off.onChange("offered", t("yes"));
		await vi.waitFor(() => expect(row("off").currentValue).toBe("offered · sends none"));
		expect(correction()).toBeUndefined();
		expect(model().thinkingLevelMap?.off).toBe("none");

		for (const level of ["off", "low", "high"]) {
			const levelPage = open(row(level)) as Rows;
			levelPage.onChange("offered", t("no"));
			await vi.waitFor(() => expect(row(level).currentValue).toBe(t("not offered")));
		}
		const xhigh = open(row("xhigh")) as Rows;
		xhigh.onChange("offered", t("no"));
		await vi.waitFor(() => expect(xhigh.description).toContain(t("Keep at least one level offered.")));
		expect(row("xhigh").currentValue).toBe("offered · sends xhigh");

		// "Original levels" removes the correction.
		expect(row("original").currentValue).toBe(t("restore"));
		page.onChange("original", t("restore"));
		await vi.waitFor(() => expect(row("off").currentValue).toBe("offered · sends none"));
		expect(correction()).toBeUndefined();
	});

	it("Esc on a level returns to the list, Esc on the list closes the page", async () => {
		const { page, row, open, closed } = await setup();
		let levelClosed = false;
		const low = open(row("low"), () => {
			levelClosed = true;
		}) as Rows;
		low.onClose();
		expect(levelClosed).toBe(true);
		expect(closed()).toBe(false);
		page.onClose();
		expect(closed()).toBe(true);
	});
});
