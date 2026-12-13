// fork: vLLM servers added through /login: context from max_model_len, and the thinking levels the
// model really tells apart, read by rendering one conversation per reasoning_effort through /tokenize.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { describeCapabilities, detectCapabilities, thinkingLevelNames } from "../src/fork/capabilities.ts";
import { syncCompatibleServer, writeCompatibleServer } from "../src/fork/compatible-server.ts";
import {
	clearModelCorrection,
	parseSettingValue,
	readModelCorrection,
	readServer,
	type SettingValue,
	saveSetting,
	settingRows,
} from "../src/fork/model-settings.ts";

const MODEL = "qwen4-35b-a3b";
const ACCEPTED = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * What the maintainer's vLLM rendered on 2026-12-05 (`/tokenize` then `/detokenize`): minimal and low render as low,
 * medium and high as high, xhigh and max as xhigh, none as off with an empty think block.
 */
function ownerRendering(effort: string): string {
	const applied =
		effort === "none"
			? "off"
			: effort === "minimal" || effort === "low"
				? "low"
				: effort === "max" || effort === "xhigh"
					? "xhigh"
					: "high";
	const think = effort === "none" ? "<think></think>" : "<think>";
	return `<|im_start|>system\nReasoning effort is set to ${applied}.<|im_end|>\n<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n${think}`;
}

interface FakeVllm {
	/** Rendering for one reasoning_effort; undefined answers /tokenize with a 404. */
	render?: (effort: string) => string;
	/** Bodies of the chat completion requests. */
	bodies: Record<string, unknown>[];
	requests: string[];
}

describe("fork: vLLM servers", () => {
	let server: Server | undefined;
	let tempDir = "";

	afterEach(async () => {
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		server = undefined;
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		tempDir = "";
	});

	/** A vLLM server: /v1/models, /tokenize and /detokenize (tokens are the characters' codes), chat completions. */
	async function serveVllm(fake: FakeVllm): Promise<string> {
		server = createServer(async (request, response) => {
			let raw = "";
			for await (const chunk of request) raw += chunk;
			const key = `${request.method} ${request.url}`;
			fake.requests.push(key);
			const json = (status: number, body: unknown) =>
				response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
			const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
			if (key === "GET /v1/models") {
				json(200, {
					object: "list",
					data: [{ id: MODEL, object: "model", owned_by: "vllm", root: "/models/model", max_model_len: 262144 }],
				});
			} else if (key === "GET /version") {
				json(200, { version: "0.35.0" });
			} else if (key === "POST /tokenize" && fake.render) {
				const effort = String(body.reasoning_effort);
				if (!ACCEPTED.has(effort)) json(400, { error: { message: "literal_error", code: 400 } });
				else {
					const tokens = [...fake.render(effort)].map((char) => char.codePointAt(0)!);
					json(200, { count: tokens.length, max_model_len: 262144, tokens, token_strs: null });
				}
			} else if (key === "POST /detokenize" && fake.render) {
				json(200, { prompt: String.fromCodePoint(...(body.tokens as number[])) });
			} else if (key === "POST /v1/chat/completions") {
				if (body.reasoning_effort !== undefined && !ACCEPTED.has(String(body.reasoning_effort))) {
					json(400, { error: { message: "literal_error", code: 400 } });
					return;
				}
				fake.bodies.push(body);
				const chunks = [
					{ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "ok" } }] },
					{ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
				];
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
			} else response.writeHead(404).end();
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
		return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`;
	}

	it("recognises vLLM, reads max_model_len and keeps one level per distinct rendering", async () => {
		const fake: FakeVllm = { render: ownerRendering, bodies: [], requests: [] };
		const baseUrl = await serveVllm(fake);
		const detected = await detectCapabilities(baseUrl, [MODEL]);
		expect(detected.kind).toBe("vLLM");
		const [model] = detected.models;
		expect(model).toMatchObject({ id: MODEL, contextWindow: 262144, reasoning: "yes", vision: "unknown" });
		expect(model?.thinking).toEqual({
			levels: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null },
		});
		expect(thinkingLevelNames(model!.thinking!)).toEqual(["off", "low", "high", "xhigh"]);
		expect(describeCapabilities(detected)[0]).toBe("vLLM");
		// Only reads: the prompt is rendered, the model never runs.
		for (const request of fake.requests) expect(request).toMatch(/^(GET |POST \/tokenize$|POST \/detokenize$)/);
		expect(fake.requests.filter((request) => request === "POST /tokenize")).toHaveLength(7);
	});

	it("without the effort's name in the rendering, the most standard level of each group is kept", async () => {
		const groups: Record<string, string> = {
			none: "A",
			minimal: "B",
			low: "B",
			medium: "C",
			high: "C",
			xhigh: "D",
			max: "D",
		};
		const fake: FakeVllm = { render: (effort) => `prompt ${groups[effort]}`, bodies: [], requests: [] };
		const [model] = (await detectCapabilities(await serveVllm(fake), [MODEL])).models;
		expect(model?.thinking?.levels).toEqual({
			off: "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: null,
			xhigh: "xhigh",
			max: null,
		});
	});

	it("a level rendering like none is hidden; a template that ignores the effort gets no levels", async () => {
		const fake: FakeVllm = {
			render: (effort) => (effort === "none" || effort === "minimal" ? "off" : "on"),
			bodies: [],
			requests: [],
		};
		const [model] = (await detectCapabilities(await serveVllm(fake), [MODEL])).models;
		expect(model?.thinking?.levels).toMatchObject({ off: "none", minimal: null, medium: "medium" });
		expect(thinkingLevelNames(model!.thinking!)).toEqual(["off", "medium"]);

		await new Promise<void>((resolve) => server!.close(() => resolve()));
		const same: FakeVllm = { render: () => "same", bodies: [], requests: [] };
		const [plain] = (await detectCapabilities(await serveVllm(same), [MODEL])).models;
		expect(plain).toMatchObject({ contextWindow: 262144, reasoning: "unknown" });
		expect(plain?.thinking).toBeUndefined();
	});

	it("without /tokenize, off still sends none and the other levels stay as before", async () => {
		const fake: FakeVllm = { bodies: [], requests: [] };
		const detected = await detectCapabilities(await serveVllm(fake), [MODEL]);
		expect(detected.kind).toBe("vLLM");
		expect(detected.models[0]).toMatchObject({ contextWindow: 262144, reasoning: "unknown" });
		expect(detected.models[0]?.thinking).toEqual({ levels: { off: "none" } });
		expect(thinkingLevelNames(detected.models[0]!.thinking!)).toEqual(["off", "minimal", "low", "medium", "high"]);
	});

	it("requests: off sends reasoning_effort none, a hidden level the next one up, and the output cap follows the context", async () => {
		const fake: FakeVllm = { render: ownerRendering, bodies: [], requests: [] };
		const baseUrl = await serveVllm(fake);
		tempDir = mkdtempSync(join(tmpdir(), "prism-vllm-"));
		const modelsPath = join(tempDir, "models.json");
		const detected = await detectCapabilities(baseUrl, [MODEL]);
		await writeCompatibleServer(
			modelsPath,
			{ providerId: "box", baseUrl, models: [MODEL], detected },
			"openai-completions",
			false,
		);
		expect(JSON.parse(readFileSync(modelsPath, "utf-8")).providers.box.models).toEqual([
			{
				id: MODEL,
				contextWindow: 262144,
				maxTokens: 262144,
				input: ["text", "image"],
				reasoning: true,
				thinkingLevelMap: {
					off: "none",
					minimal: null,
					low: "low",
					medium: null,
					high: "high",
					xhigh: "xhigh",
					max: null,
				},
			},
		]);

		const runtime = await ModelRuntime.create({
			authPath: join(tempDir, "auth.json"),
			modelsPath,
			allowModelNetwork: false,
		});
		const model = runtime.getModel("box", MODEL)!;
		const cwd = join(tempDir, "ws");
		mkdirSync(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: tempDir,
			modelRuntime: runtime,
			model,
			thinkingLevel: "off",
			sessionManager: SessionManager.create(cwd, join(tempDir, "sessions")),
			settingsManager: SettingsManager.inMemory(),
		});
		expect(session.getAvailableThinkingLevels()).toEqual(["off", "low", "high", "xhigh"]);
		await session.prompt("hi");
		session.setThinkingLevel("medium");
		await session.prompt("again");
		session.setThinkingLevel("xhigh");
		await session.prompt("more");
		expect(fake.bodies.map((body) => body.reasoning_effort)).toEqual(["none", "high", "xhigh"]);
		// Not pi's 16384: the context, less the input and a safety margin.
		const cap = fake.bodies[0]?.max_completion_tokens as number;
		expect(cap).toBeGreaterThan(200000);
		expect(cap).toBeLessThan(262144);
		session.dispose();
	});

	it("updating the server's model list reads it again and keeps the user's corrections", async () => {
		const fake: FakeVllm = { render: ownerRendering, bodies: [], requests: [] };
		const baseUrl = await serveVllm(fake);
		tempDir = mkdtempSync(join(tmpdir(), "prism-vllm-"));
		const modelsPath = join(tempDir, "models.json");
		// As /login wrote it before vLLM was recognised: nothing but the defaults.
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					box: {
						baseUrl,
						api: "openai-completions",
						apiKey: "none",
						models: [{ id: MODEL, input: ["text", "image"], reasoning: true }],
						modelOverrides: { [MODEL]: { name: "My Qwen", maxTokens: 32768 } },
					},
				},
			}),
		);
		const sync = await syncCompatibleServer(modelsPath, "box", undefined);
		expect(sync).toEqual({ added: [], removed: [], updated: [MODEL] });
		const provider = JSON.parse(readFileSync(modelsPath, "utf-8")).providers.box;
		expect(provider.models[0]).toMatchObject({
			contextWindow: 262144,
			thinkingLevelMap: { off: "none", low: "low", medium: null, high: "high", xhigh: "xhigh" },
		});
		expect(provider.models[0].compat).toBeUndefined();
		expect(provider.modelOverrides).toEqual({ [MODEL]: { name: "My Qwen", maxTokens: 32768 } });
		// Read again with nothing changed: nothing to update.
		expect(await syncCompatibleServer(modelsPath, "box", undefined)).toEqual({ added: [], removed: [], updated: [] });

		// Opening the model's page does not probe again: the update's detection says the levels.
		const runtime = await ModelRuntime.create({
			authPath: join(tempDir, "auth.json"),
			modelsPath,
			allowModelNetwork: false,
		});
		fake.requests.length = 0;
		const shown = await readServer(new ModelRegistry(runtime), modelsPath, runtime.getModel("box", MODEL)!);
		expect(fake.requests).not.toContain("POST /tokenize");
		expect(fake.requests).not.toContain("POST /detokenize");
		expect(shown?.kind).toBe("vLLM");
		expect(shown?.model).toMatchObject({ contextWindow: 262144, reasoning: "yes" });
		expect(thinkingLevelNames(shown!.model!.thinking!)).toEqual(["off", "low", "high", "xhigh"]);
	});

	it("thinking levels typed by the user win over detection, survive an update and can be removed", async () => {
		const fake: FakeVllm = { render: ownerRendering, bodies: [], requests: [] };
		const baseUrl = await serveVllm(fake);
		tempDir = mkdtempSync(join(tmpdir(), "prism-vllm-"));
		const modelsPath = join(tempDir, "models.json");
		const paths = { modelsPath, capabilitiesFile: join(tempDir, "capabilities.json") };
		const detected = await detectCapabilities(baseUrl, [MODEL]);
		await writeCompatibleServer(
			modelsPath,
			{ providerId: "box", baseUrl, models: [MODEL], detected },
			"openai-completions",
			false,
		);
		const load = async () => {
			const runtime = await ModelRuntime.create({
				authPath: join(tempDir, "auth.json"),
				modelsPath,
				allowModelNetwork: false,
			});
			return { runtime, model: runtime.getModel("box", MODEL)! };
		};
		const typed = (text: string): SettingValue => {
			const value = parseSettingValue("thinkingLevels", text);
			if (value instanceof Error) throw value;
			return value;
		};
		const row = (model: Awaited<ReturnType<typeof load>>["model"]) =>
			settingRows(model, readModelCorrection(modelsPath, "box", MODEL), detected.models[0]).find(
				(candidate) => candidate.key === "thinkingLevels",
			)!;

		let { runtime, model } = await load();
		expect(row(model)).toMatchObject({
			server: "off=none low high xhigh",
			prism: "off=none low high xhigh",
			corrected: false,
		});

		// medium back with its own value, xhigh hidden.
		await saveSetting(paths, model, "thinkingLevels", typed("off=none, low medium=medium high"), "vLLM");
		expect(readModelCorrection(modelsPath, "box", MODEL).thinkingLevelMap).toEqual({
			off: "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		});
		({ runtime, model } = await load());
		expect(row(model)).toMatchObject({ prism: "off=none low medium high", corrected: true });

		const cwd = join(tempDir, "ws");
		mkdirSync(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: tempDir,
			modelRuntime: runtime,
			model,
			thinkingLevel: "medium",
			sessionManager: SessionManager.create(cwd, join(tempDir, "sessions")),
			settingsManager: SettingsManager.inMemory(),
		});
		expect(session.getAvailableThinkingLevels()).toEqual(["off", "low", "medium", "high"]);
		await session.prompt("hi");
		expect(fake.bodies.at(-1)?.reasoning_effort).toBe("medium");
		session.dispose();

		// Reading the server again rewrites the detected levels, not the user's.
		await syncCompatibleServer(modelsPath, "box", undefined);
		({ model } = await load());
		expect(row(model).prism).toBe("off=none low medium high");

		// "Remove my changes": back to the detected levels.
		await clearModelCorrection(modelsPath, "box", MODEL);
		({ model } = await load());
		expect(row(model)).toMatchObject({ prism: "off=none low high xhigh", corrected: false });
	});

	it("preserves endpoint priority deterministically when lower-priority endpoints answer faster", async () => {
		server = createServer((request, response) => {
			const json = (status: number, body: unknown) =>
				response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
			if (request.url === "/props") {
				setTimeout(() => json(200, { default_generation_settings: { n_ctx: 32768 }, total_slots: 1 }), 40);
			} else if (request.url === "/api/version") {
				json(200, { version: "0.9.0" });
			} else if (request.url === "/v1/models") {
				json(200, { data: [{ id: MODEL, owned_by: "vllm", max_model_len: 16384 }] });
			} else if (request.url === "/slots") {
				json(200, [{ id: 0, n_ctx: 32768 }]);
			} else {
				response.writeHead(404).end();
			}
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
		const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
		const detected = await detectCapabilities(baseUrl, [MODEL]);
		expect(detected.kind).toBe("llama.cpp");
		expect(detected.models[0]?.contextWindow).toBe(32768);
	});

	it("probes vLLM /tokenize and /detokenize with bounded concurrency (<= 2) and deterministic output", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		server = createServer(async (request, response) => {
			let raw = "";
			for await (const chunk of request) raw += chunk;
			const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
			const json = (status: number, payload: unknown) =>
				response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
			if (request.url === "/v1/models") {
				json(200, { data: [{ id: MODEL, owned_by: "vllm", max_model_len: 262144 }] });
				return;
			}
			if (request.url === "/tokenize" || request.url === "/detokenize") {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 15));
				inFlight--;
				if (request.url === "/tokenize") {
					const tokens = [...ownerRendering(String(body.reasoning_effort))].map((char) => char.codePointAt(0)!);
					json(200, { count: tokens.length, max_model_len: 262144, tokens });
				} else {
					json(200, { prompt: String.fromCodePoint(...(body.tokens as number[])) });
				}
				return;
			}
			response.writeHead(404).end();
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
		const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
		const detected = await detectCapabilities(baseUrl, [MODEL]);
		expect(detected.kind).toBe("vLLM");
		expect(maxInFlight).toBeGreaterThanOrEqual(2);
		expect(maxInFlight).toBeLessThanOrEqual(2);
		expect(detected.models[0]?.thinking).toEqual({
			levels: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null },
		});
	});
});
