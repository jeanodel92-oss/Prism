/**
 * fork: a message the user sends that holds something shaped like an API key, which
 * Prism does not know (`knownSecrets` masks only the keys it knows), is sent only after a question. A revoked key typed
 * into a message reached the model and the session in clear.
 *
 * - Hidden until the conversation closes: Prism keeps the key in memory for this conversation (env.ts), never on disk.
 * - Hidden and kept in the keyring: stored as a credential named `pasted-…`, as the other keys (auth.json without a
 *   keyring); it stays known in every conversation and can be removed with the other credentials.
 * - Sent as typed.
 *
 * Hidden, the key is known: its label replaces it in the message, the model is told it can write the label in a
 * command or a file, where Prism puts the key in after asking the user (reveal.ts), and it is masked everywhere else.
 * Closing the question sends nothing and puts the draft back. The shapes are those of common providers, long enough
 * that ordinary words do not match.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { AuthStorage } from "../../core/auth-storage.ts";
import type { ExtensionAPI, ExtensionContext, InputEventResult } from "../../core/extensions/types.ts";
import { fill, t } from "../i18n/index.ts";
import { forgetConversationSecrets, knownSecrets, rememberConversationSecret } from "./env.ts";
import { keyringEnabled } from "./keyring.ts";
import { secretLabel } from "./mask.ts";

const KEY_SHAPES =
	/(?<![A-Za-z0-9_-])(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{20,}|AIza[A-Za-z0-9_-]{35}|AKIA[A-Z0-9]{16}|hf_[A-Za-z0-9]{30,}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})(?![A-Za-z0-9_-])/g;

/** The key-shaped values of `text` Prism does not already know, each once. */
export function pastedKeys(text: string, known: ReadonlyMap<string, string> = knownSecrets()): string[] {
	return [...new Set(text.match(KEY_SHAPES) ?? [])].filter((value) => !known.has(value));
}

/** What the key is for, from its shape, for the name of its stored credential. */
function service(key: string): string {
	if (key.startsWith("sk-ant-")) return "anthropic";
	if (/^(gh[pousr]_|github_pat_)/.test(key)) return "github";
	if (key.startsWith("glpat-")) return "gitlab";
	if (key.startsWith("xox")) return "slack";
	if (key.startsWith("AIza")) return "google";
	if (key.startsWith("AKIA")) return "aws";
	if (key.startsWith("hf_")) return "huggingface";
	if (key.startsWith("eyJ")) return "token";
	return "key";
}

/** A key shown in the question: its first and last characters only. */
const preview = (key: string) => `${key.slice(0, 6)}…${key.slice(-4)}`;

/** Names of the keys this conversation hid, to tell the model it can use their labels. */
const hidden = new Set<string>();
let counter = 0;

/** Keeps `key` for this conversation; its name. */
function keepForConversation(key: string): string {
	const name = `pasted key ${++counter}`;
	rememberConversationSecret(key, name);
	return name;
}

/** Stores `key` as a credential `pasted-<service>[-n]`; the name masking gives it. Throws when nothing was stored. */
async function keepStored(key: string, authPath?: string): Promise<string> {
	const storage = AuthStorage.create(authPath);
	const base = `pasted-${service(key)}`;
	let provider = base;
	// Each existing name read itself: a listing leaves out the names of no known provider, and one taken here would
	// be overwritten.
	for (let n = 2; (await storage.read(provider)) !== undefined; n++) provider = `${base}-${n}`;
	// Written only if the name is still free when the file is locked.
	const written = await storage.modify(provider, async (current) => (current ? undefined : { type: "api_key", key }));
	if (written?.type !== "api_key" || written.key !== key) throw new Error(t("the key was not saved"));
	const name = knownSecrets().get(key);
	if (!name) throw new Error(t("the key was not saved"));
	return name;
}

/** The message with each key replaced by its label. */
function hide(text: string, names: ReadonlyMap<string, string>): string {
	let masked = text;
	for (const [key, name] of names) masked = masked.split(key).join(secretLabel(name));
	return masked;
}

export async function askAboutPastedKeys(
	text: string,
	ctx: ExtensionContext,
	options: { authPath?: string } = {},
): Promise<InputEventResult | undefined> {
	const keys = pastedKeys(text);
	if (keys.length === 0 || !ctx.hasUI) return undefined;
	const forConversation = t("Hide it until this conversation closes");
	const stored = keyringEnabled() ? t("Hide it and keep it in the keyring") : t("Hide it and keep it in auth.json");
	const asTyped = t("Send it as typed");
	const choice = await ctx.ui.select(
		fill(
			"API key detected in the message ({0}). Hidden, the model can still use it without reading it.",
			keys.map(preview).join(", "),
		),
		[forConversation, stored, asTyped],
	);
	if (choice === asTyped) return undefined;
	if (choice !== forConversation && choice !== stored) {
		// The question dismissed: nothing is sent, the draft comes back to be edited.
		ctx.ui.setEditorText(text);
		return { action: "handled" };
	}
	const names = new Map<string, string>();
	for (const key of keys) {
		let name: string | undefined;
		if (choice === stored) {
			try {
				name = await keepStored(key, options.authPath);
			} catch (error) {
				ctx.ui.notify(
					fill(
						"The key could not be saved ({0}); it is hidden until this conversation closes.",
						error instanceof Error ? error.message : String(error),
					),
					"warning",
				);
			}
		}
		name ??= keepForConversation(key);
		names.set(key, name);
		hidden.add(name);
	}
	return { action: "transform", text: hide(text, names) };
}

/** The model's copy of the messages, each hidden key's label explained once, where it first appears. */
function explainLabels(
	messages: AgentMessage[],
	labelHint: (names: readonly string[]) => string,
): AgentMessage[] | undefined {
	if (hidden.size === 0) return undefined;
	const left = new Set(hidden);
	let changed = false;
	const result = messages.map((message) => {
		if (message.role !== "user" || left.size === 0) return message;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		const names = [...left].filter((name) => text.includes(secretLabel(name)));
		if (names.length === 0) return message;
		for (const name of names) left.delete(name);
		changed = true;
		const note = { type: "text" as const, text: labelHint(names) };
		return {
			...message,
			content:
				typeof message.content === "string"
					? [{ type: "text" as const, text: message.content }, note]
					: [...message.content, note],
		};
	});
	return changed ? result : undefined;
}

export function registerPastedKeyQuestion(pi: ExtensionAPI, labelHint: (names: readonly string[]) => string): void {
	pi.on("input", (event, ctx) => (event.source === "extension" ? undefined : askAboutPastedKeys(event.text, ctx)));
	pi.on("context", (event) => {
		const messages = explainLabels(event.messages, labelHint);
		return messages ? { messages } : undefined;
	});
	// A new or resumed conversation is another one: the keys hidden for the last one are forgotten. A fork keeps them,
	// as its messages hold their labels.
	pi.on("session_start", (event) => {
		if (event.reason !== "new" && event.reason !== "resume") return;
		forgetConversationSecrets();
		hidden.clear();
	});
}
