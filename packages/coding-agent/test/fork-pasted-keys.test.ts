// fork: a key Prism does not know, typed into a message, reached the model and the
// session in clear (a revoked DeepSeek key in a real session). The message is now sent only after a question: hide the
// key until the conversation closes, hide it and keep it stored, or send it as typed. Hidden, the key stays usable by
// its label, as the stored keys are (reveal.ts).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import permissionsExtension from "../src/fork/permissions.ts";
import { forgetConversationSecrets, knownSecrets, rememberConversationSecret } from "../src/fork/secrets/env.ts";
import secretsExtension from "../src/fork/secrets/extension.ts";
import { pastedKeys } from "../src/fork/secrets/pasted-keys.ts";
import { toJsonEvent } from "../src/modes/json-event.ts";
import { createHarness, createTestUiContext, getToolResult, getUserTexts, type Harness } from "./suite/harness.ts";

const DEEPSEEK = "sk-0123456789abcdef0123456789abcdef";
const STORED = "sk-prism-canary-stored-0123456789abcdef";
const CONVERSATION = "Hide it until this conversation closes";
const KEEP = "Hide it and keep it in auth.json";
const AS_TYPED = "Send it as typed";

describe("fork: a key typed into a message", () => {
	it("finds key-shaped values and leaves ordinary words and the keys Prism already knows", () => {
		const github = `ghp_${"a1B2".repeat(9)}`;
		const google = `AIza${"x".repeat(35)}`;
		expect(pastedKeys(`key ${DEEPSEEK}, again ${DEEPSEEK}; ${github} and ${google}`, new Map())).toEqual([
			DEEPSEEK,
			github,
			google,
		]);
		expect(pastedKeys("sk-learn, task-runner, sk-short, ask-0123456789abcdef0123456789", new Map())).toEqual([]);
		expect(pastedKeys(`stored ${STORED}`, new Map([[STORED, "auth.json canary"]]))).toEqual([]);
	});

	describe("in a session", () => {
		const saved = { agentDir: process.env[ENV_AGENT_DIR], keyring: process.env.PRISM_SECRET_SERVICE };
		const harnesses: Harness[] = [];
		let agentDir: string;
		let asked: Array<{ title: string; options: string[] }>;
		let answers: Array<string | undefined>;
		let editor: string[];

		beforeEach(() => {
			agentDir = mkdtempSync(join(tmpdir(), "prism-pasted-keys-"));
			process.env[ENV_AGENT_DIR] = agentDir;
			// No keyring in tests: the stored key goes to auth.json, as without a Secret Service.
			process.env.PRISM_SECRET_SERVICE = "off";
			writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ canary: { type: "api_key", key: STORED } }));
			writeFileSync(join(agentDir, "permissions.json"), JSON.stringify({ mode: "broad" }));
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sandbox: { modes: { broad: false } } }));
			asked = [];
			answers = [];
			editor = [];
			forgetConversationSecrets();
		});
		afterEach(async () => {
			// Shut down as Prism does: each session stops listening to the keyring's warnings.
			for (const harness of harnesses.splice(0)) {
				await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				harness.cleanup();
			}
			forgetConversationSecrets();
			for (const [key, value] of [
				[ENV_AGENT_DIR, saved.agentDir],
				["PRISM_SECRET_SERVICE", saved.keyring],
			] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(agentDir, { recursive: true, force: true });
		});

		/** A session answering each question with the next of `answers` (undefined: dismissed). */
		async function start(withUi = true) {
			const harness = await createHarness({
				extensionFactories: [
					{ name: "permissions", factory: permissionsExtension },
					{ name: "secrets", factory: secretsExtension },
				],
			});
			harnesses.push(harness);
			await harness.session.bindExtensions(
				withUi
					? {
							uiContext: createTestUiContext({
								select: async (title, options) => {
									asked.push({ title, options });
									return answers.shift();
								},
								setEditorText: (text) => void editor.push(text),
							}),
						}
					: {},
			);
			const received: string[] = [];
			const reply =
				(message = fauxAssistantMessage("ok")) =>
				(context: { messages: unknown[] }) => {
					received.push(JSON.stringify(context.messages));
					return message;
				};
			harness.setResponses([reply()]);
			const file = () => {
				const path = harness.sessionManager.getSessionFile();
				return path && existsSync(path) ? readFileSync(path, "utf8") : JSON.stringify(harness.session.messages);
			};
			return { harness, received, reply, file };
		}

		it("hides the key until the conversation closes, and the model can still use it by its label", async () => {
			answers = [CONVERSATION];
			const { harness, received, reply, file } = await start();
			await harness.session.prompt(`voici ma clé : ${DEEPSEEK}`);
			expect(asked).toHaveLength(1);
			expect(asked[0]!.title).toBe(
				"API key detected in the message (sk-012…cdef). Hidden, the model can still use it without reading it.",
			);
			expect(asked[0]!.options).toEqual([CONVERSATION, KEEP, AS_TYPED]);
			const label = "[secret hidden: pasted key 1]";
			expect(getUserTexts(harness)).toEqual([`voici ma clé : ${label}`]);
			// The model is told what the label is for, and never sees the key.
			expect(received[0]).toContain(`${label} is a key hidden from you`);
			expect(received.join("")).not.toContain(DEEPSEEK);
			expect(file()).not.toContain(DEEPSEEK);
			expect(knownSecrets().get(DEEPSEEK)).toBe("pasted key 1");
			expect(
				existsSync(join(agentDir, "auth.json")) && readFileSync(join(agentDir, "auth.json"), "utf8"),
			).not.toContain(DEEPSEEK);

			// The model writes the label in a command: after a yes, the key goes in, the output stays masked.
			answers = ["Yes, this time"];
			const command = `printf %s "${label}" > out.txt; cat out.txt`;
			harness.setResponses([
				reply(fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" })),
				reply(),
			]);
			await harness.session.prompt("configure-la");
			expect(readFileSync(join(harness.tempDir, "out.txt"), "utf8")).toBe(DEEPSEEK);
			expect(getToolResult(harness, "bash").content.map((part) => (part.type === "text" ? part.text : ""))).toEqual([
				label,
			]);
			expect(received.join("")).not.toContain(DEEPSEEK);
			expect(file()).not.toContain(DEEPSEEK);
		});

		it("forgets the conversation's keys, never written, when another conversation starts", () => {
			rememberConversationSecret(DEEPSEEK, "pasted key 1");
			expect(knownSecrets().get(DEEPSEEK)).toBe("pasted key 1");
			forgetConversationSecrets();
			expect(knownSecrets().has(DEEPSEEK)).toBe(false);
		});

		it("hides the key and keeps it stored, known in later conversations", async () => {
			answers = [KEEP];
			const { harness, received } = await start();
			await harness.session.prompt(`voici ma clé : ${DEEPSEEK}`);
			const stored = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"));
			expect(stored["pasted-key"]).toEqual({ type: "api_key", key: DEEPSEEK });
			expect(stored.canary).toEqual({ type: "api_key", key: STORED });
			expect(getUserTexts(harness)).toEqual(["voici ma clé : [secret hidden: auth.json pasted-key]"]);
			expect(received.join("")).not.toContain(DEEPSEEK);
			forgetConversationSecrets();
			expect(knownSecrets().get(DEEPSEEK)).toBe("auth.json pasted-key");

			// A second key of the same kind gets its own name.
			answers = [KEEP];
			const other = "sk-fedcba9876543210fedcba9876543210";
			harness.setResponses([fauxAssistantMessage("ok")]);
			await harness.session.prompt(`et ${other}`);
			expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"))["pasted-key-2"]).toEqual({
				type: "api_key",
				key: other,
			});
		});

		it("sends the message as typed when the user says so", async () => {
			answers = [AS_TYPED];
			const { harness, received } = await start();
			await harness.session.prompt(`voici ma clé : ${DEEPSEEK}`);
			expect(getUserTexts(harness)).toEqual([`voici ma clé : ${DEEPSEEK}`]);
			expect(received.join("")).toContain(DEEPSEEK);
			expect(knownSecrets().has(DEEPSEEK)).toBe(false);
		});

		it("sends nothing and gives the draft back when the question is dismissed", async () => {
			const { harness, received } = await start();
			await harness.session.prompt(`voici ma clé : ${DEEPSEEK}`);
			expect(getUserTexts(harness)).toEqual([]);
			expect(received).toEqual([]);
			expect(editor).toEqual([`voici ma clé : ${DEEPSEEK}`]);
		});

		it("asks nothing for a message without a key, or with a key Prism already knows", async () => {
			const { harness } = await start();
			await harness.session.prompt("salut, sk-learn est une bibliothèque");
			harness.setResponses([fauxAssistantMessage("ok")]);
			await harness.session.prompt(`la clé stockée : ${STORED}`);
			expect(asked).toEqual([]);
			expect(getUserTexts(harness)).toHaveLength(2);
			// A known key bypasses the question. The RPC client receives events before the session is saved.
			for (const type of ["message_start", "message_end", "agent_end"] as const) {
				const wire = harness.eventsOfType(type).map((event) => toJsonEvent(event));
				expect(JSON.stringify(wire)).toContain("[secret hidden: auth.json canary]");
				expect(JSON.stringify(wire)).not.toContain(STORED);
			}
			const queued = toJsonEvent({ type: "queue_update", steering: [STORED], followUp: [STORED] });
			expect(JSON.stringify(queued)).not.toContain(STORED);
		});

		it("masks a known key assembled inside a script in nested events and the parent result", async () => {
			const harness = await createHarness({
				initialActiveToolNames: ["codemode", "read"],
				extensionFactories: [createCodemodeExtension({ models: false }), secretsExtension],
			});
			harnesses.push(harness);
			const code = `await tools.read({ path: "${STORED.slice(0, 12)}" + "${STORED.slice(12)}" });`;
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
				fauxAssistantMessage("ok"),
			]);
			await harness.session.prompt("read the missing file");
			const label = "[secret hidden: auth.json canary]";
			const start = harness.eventsOfType("tool_execution_start").find((event) => event.toolName === "read");
			expect(start?.args).toEqual({ path: label });
			expect(getToolResult(harness, "codemode").nestedCalls?.calls[0]?.arguments).toEqual({ path: label });
			expect(JSON.stringify(harness.events.map((event) => toJsonEvent(event)))).not.toContain(STORED);
		});

		it("sends the message unchanged without a UI to ask in (print mode)", async () => {
			const { harness } = await start(false);
			await harness.session.prompt(`voici ma clé : ${DEEPSEEK}`);
			expect(asked).toEqual([]);
			expect(getUserTexts(harness)).toEqual([`voici ma clé : ${DEEPSEEK}`]);
		});
	});
});
