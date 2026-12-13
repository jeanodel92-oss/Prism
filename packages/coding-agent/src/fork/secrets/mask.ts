/**
 * fork: the one masking of the secret values Prism knows (`knownSecrets`, env.ts), for each
 * copy that leaves Prism: the request to the model, the session, the files Prism writes, the exports and shares.
 *
 * It works on the decoded value, never on its serialized text. A key `ab"cd` is `ab\"cd` inside JSON, which a search
 * for `ab"cd` in `JSON.stringify(...)` misses: the caller masks the structure, then serializes the copy. A
 * text that was never a structure (a command's output) is searched for each secret and for its JSON-escaped form, in
 * case it prints JSON. Nothing here reads a file, a setting or the keyring.
 */

import { Transform } from "node:stream";

/** Secret value to what it is (a variable's name, `auth.json <provider>`). */
export type Secrets = ReadonlyMap<string, string>;

export const secretLabel = (name: string): string => `[secret hidden: ${name}]`;

/** Counts the replacements, for an export that says how many it made. */
export interface MaskCount {
	replaced: number;
}

interface Form {
	value: string;
	label: string;
}

interface CompiledForms {
	list: Form[];
	minLength: number;
}

const formsCache = new WeakMap<Secrets, CompiledForms>();

/** Each secret and, when it differs, its form inside a JSON string; longest first, so a key that holds another goes whole. */
function compiledForms(secrets: Secrets): CompiledForms {
	let entry = formsCache.get(secrets);
	if (!entry) {
		const list: Form[] = [];
		for (const [value, name] of secrets) {
			const label = secretLabel(name);
			list.push({ value, label });
			const escaped = JSON.stringify(value).slice(1, -1);
			if (escaped !== value) list.push({ value: escaped, label });
		}
		list.sort((a, b) => b.value.length - a.value.length);
		const minLength = list.length > 0 ? list[list.length - 1]!.value.length : Number.POSITIVE_INFINITY;
		entry = { list, minLength };
		formsCache.set(secrets, entry);
	}
	return entry;
}

function forms(secrets: Secrets): Form[] {
	return compiledForms(secrets).list;
}

function replaceForms(text: string, list: readonly Form[], count?: MaskCount, minLength = 0): string {
	if (text.length < minLength) return text;
	let masked = text;
	for (const { value, label } of list) {
		if (!masked.includes(value)) continue;
		const parts = masked.split(value);
		if (count) count.replaced += parts.length - 1;
		masked = parts.join(label);
	}
	return masked;
}

/** `text` with each known secret, raw or JSON-escaped, replaced by its label. */
export function maskText(text: string, secrets: Secrets, count?: MaskCount): string {
	if (!secrets.size) return text;
	const compiled = compiledForms(secrets);
	return replaceForms(text, compiled.list, count, compiled.minLength);
}

/** Field names a secret is kept under: `apiKey`, `sessionToken`, `client_secret`, `X_PASSWORD`, `Authorization`… */
const SECRET_NAME = /(?:^|[-_])(?:api[-_]?key|secret|token|password|passwd|credential|authorization|cookie)(?:$|[-_])/i;

/**
 * Whether a field or a URL parameter holds a secret by its name, whatever its value: `authToken`, `xPassword`,
 * `access_token`. Plural counts such as `maxTokens` stay readable. The one list of such names.
 */
export function secretName(key: string): boolean {
	return SECRET_NAME.test(key.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
}

/** Identifiers and signatures, which must reach the provider or the session exactly: never searched. */
const KEPT_FIELDS = new Set(["id", "parentId", "toolCallId", "textSignature", "thinkingSignature", "thoughtSignature"]);
/** A provider checks these against the content they sign: a block the mask changes loses them. */
const SIGNATURES = ["thinkingSignature", "thoughtSignature"];

export interface MaskOptions {
	count?: MaskCount;
	/** Also replace the value of each field whose name holds a secret ({@link secretName}) by this text. */
	byName?: string;
	/** Applied to each string after the known secrets are masked (patterns of keys Prism does not know). */
	text?: (text: string) => string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/**
 * A copy of a decoded value with each known secret masked in every string and every property name. Two names
 * that become the same are told apart by `#2`, `#3`. The value itself is returned when nothing changes, so the caller
 * can tell. Images' data and the fields of {@link KEPT_FIELDS} are left as they are; an object that is not plain data
 * (a class instance, a buffer) too.
 */
export function maskValue<T>(value: T, secrets: Secrets, options: MaskOptions = {}): T {
	const compiled = compiledForms(secrets);
	const { list, minLength } = compiled;
	if (list.length === 0 && options.byName === undefined && !options.text) return value;
	// An object met twice gets the same copy; one met inside itself (a cycle) is left as it is.
	const copies = new WeakMap<object, unknown>();
	const text = (input: string) => {
		const masked = list.length ? replaceForms(input, list, options.count, minLength) : input;
		return options.text ? options.text(masked) : masked;
	};
	const visit = (input: unknown): unknown => {
		if (typeof input === "string") return text(input);
		if (typeof input !== "object" || input === null) return input;
		if (copies.has(input)) return copies.get(input);
		copies.set(input, input);
		const copy = visitObject(input);
		copies.set(input, copy);
		return copy;
	};
	const visitObject = (input: object): unknown => {
		if (Array.isArray(input)) {
			let changed = false;
			const copy = input.map((entry) => {
				const masked = visit(entry);
				if (masked !== entry) changed = true;
				return masked;
			});
			return changed ? copy : input;
		}
		if (!isPlainObject(input)) return input;
		const image = input.type === "image";
		let changed = false;
		const entries: [string, unknown][] = [];
		const names = new Set<string>();
		for (const [key, entry] of Object.entries(input)) {
			let name = text(key);
			if (name !== key) {
				changed = true;
				for (let n = 2; names.has(name) || (name !== key && Object.hasOwn(input, name)); n++)
					name = `${text(key)}#${n}`;
			}
			names.add(name);
			let masked: unknown = entry;
			if (KEPT_FIELDS.has(key) || (image && key === "data")) masked = entry;
			else if (options.byName !== undefined && entry !== null && entry !== undefined && secretName(key))
				masked = options.byName;
			else masked = visit(entry);
			if (masked !== entry) changed = true;
			entries.push([name, masked]);
		}
		if (!changed) return input;
		const copy: Record<string, unknown> = Object.getPrototypeOf(input) === null ? Object.create(null) : {};
		for (const [name, entry] of entries) {
			if (SIGNATURES.includes(name)) continue;
			// `__proto__` from outside data stays a plain field.
			Object.defineProperty(copy, name, { value: entry, enumerable: true, writable: true, configurable: true });
		}
		return copy;
	};
	return visit(value) as T;
}

const SNAP_ARR = Symbol("arr");
const SNAP_OBJ = Symbol("obj");
const SNAP_RAW = Symbol("raw");

interface CleanMessageMemo {
	/** Deeply frozen: JS prevents any in-place mutation, so no re-verification is needed. */
	frozen: boolean;
	/** Flat structural + string-reference snapshot for mutable objects: catches any in-place mutation. */
	tokens?: readonly unknown[];
}

const cleanContextMessages = new WeakMap<Secrets, WeakMap<object, CleanMessageMemo>>();

function captureCleanMemo(root: object): CleanMessageMemo | undefined {
	const seen = new Set<object>();
	const tokens: unknown[] = [];
	let allFrozen = true;
	const walk = (input: unknown): boolean => {
		if (typeof input !== "object" || input === null) {
			tokens.push(input);
			return true;
		}
		if (seen.has(input)) return false; // cyclic: never memoize
		seen.add(input);
		if (Array.isArray(input)) {
			if (!Object.isFrozen(input)) allFrozen = false;
			tokens.push(SNAP_ARR, input.length);
			for (let i = 0; i < input.length; i++) {
				if (!walk(input[i])) return false;
			}
			return true;
		}
		if (!isPlainObject(input)) {
			tokens.push(SNAP_RAW, input);
			return true;
		}
		if (!Object.isFrozen(input)) allFrozen = false;
		const keys = Object.keys(input);
		tokens.push(SNAP_OBJ, keys.length);
		for (const key of keys) {
			const desc = Object.getOwnPropertyDescriptor(input, key);
			if (!desc || typeof desc.get === "function") return false; // accessor: never memoize
			tokens.push(key);
			if (!walk(desc.value)) return false;
		}
		return true;
	};
	if (!walk(root)) return undefined;
	return allFrozen ? { frozen: true } : { frozen: false, tokens };
}

function matchesCleanTokens(root: object, tokens: readonly unknown[]): boolean {
	let cursor = 0;
	const check = (input: unknown): boolean => {
		if (typeof input !== "object" || input === null) {
			return cursor < tokens.length && Object.is(tokens[cursor++], input);
		}
		if (Array.isArray(input)) {
			if (tokens[cursor++] !== SNAP_ARR || tokens[cursor++] !== input.length) return false;
			for (let i = 0; i < input.length; i++) {
				if (!check(input[i])) return false;
			}
			return true;
		}
		if (!isPlainObject(input)) {
			return tokens[cursor++] === SNAP_RAW && tokens[cursor++] === input;
		}
		const keys = Object.keys(input);
		if (tokens[cursor++] !== SNAP_OBJ || tokens[cursor++] !== keys.length) return false;
		for (const key of keys) {
			if (tokens[cursor++] !== key) return false;
			const desc = Object.getOwnPropertyDescriptor(input, key);
			if (!desc || typeof desc.get === "function") return false;
			if (!check(desc.value)) return false;
		}
		return true;
	};
	return check(root) && cursor === tokens.length;
}

/**
 * The request to the model with the known secrets masked in its system prompt, its tools and every message but the
 * model's own. Those came from the model, so masking them protects nothing; and a reasoning block changed under its
 * signature makes the provider refuse every later request.
 */
export function maskModelContext<
	C extends { systemPrompt?: string; messages: readonly { role: string }[]; tools?: readonly unknown[] },
>(context: C, secrets: Secrets): C {
	if (secrets.size === 0) return context;
	let messageCache = cleanContextMessages.get(secrets);
	if (!messageCache) {
		messageCache = new WeakMap();
		cleanContextMessages.set(secrets, messageCache);
	}
	const messages = context.messages.map((message) => {
		if (message.role === "assistant") return message;
		const memo = messageCache.get(message);
		if (memo && (memo.frozen || (memo.tokens && matchesCleanTokens(message, memo.tokens)))) return message;
		const masked = maskValue(message, secrets);
		if (masked === message) {
			const next = captureCleanMemo(message);
			if (next) messageCache.set(message, next);
		}
		return masked;
	});
	return {
		...context,
		...(context.systemPrompt === undefined ? {} : { systemPrompt: maskText(context.systemPrompt, secrets) }),
		messages,
		...(context.tools === undefined ? {} : { tools: maskValue(context.tools, secrets) }),
	};
}

/**
 * A byte stream with each known secret replaced by its label, for output written or shown while a command runs. The
 * end that may still become a secret is held back until the next chunk or `end()`. Held on the raw bytes, so that a
 * short secret is only replaced once no longer secret can still extend it: `tok_ABC` then `_PRIVATE` is the
 * longer `tok_ABC_PRIVATE`, never `[secret hidden: SHORT]_PRIVATE`.
 */
export function maskingStream(
	secrets: Secrets,
	emit: (data: Buffer) => void,
): { write: (data: Buffer) => void; end: () => void } {
	// Bytes as latin1 text, one character per byte: a secret split inside a UTF-8 character is still found.
	const latin1 = (text: string) => Buffer.from(text).toString("latin1");
	const list = forms(secrets).map(({ value, label }) => ({ value: latin1(value), label: latin1(label) }));
	const keep = Math.max(0, ...list.map(({ value }) => value.length - 1));
	// Where the bytes that are certainly not part of a secret end.
	const safeEnd = (raw: string) => {
		let cut = raw.length;
		// The longest end, at most `keep` bytes, that a secret begins with.
		for (let start = Math.max(0, raw.length - keep); start < raw.length; start++) {
			const end = raw.slice(start);
			if (list.some(({ value }) => value.startsWith(end))) {
				cut = start;
				break;
			}
		}
		// A whole secret that starts before the cut and ends after it is held whole.
		for (let moved = true; moved; ) {
			moved = false;
			for (const { value } of list) {
				const at = raw.indexOf(value, Math.max(0, cut - value.length + 1));
				if (at !== -1 && at < cut && at + value.length > cut) {
					cut = at;
					moved = true;
				}
			}
		}
		return cut;
	};
	let held = "";
	const flush = (text: string) => {
		if (text) emit(Buffer.from(replaceForms(text, list), "latin1"));
	};
	return {
		write: (data) => {
			const raw = held + data.toString("latin1");
			const cut = safeEnd(raw);
			held = raw.slice(cut);
			flush(raw.slice(0, cut));
		},
		end: () => {
			flush(held);
			held = "";
		},
	};
}

/** {@link maskingStream} as a stream transform, for output piped to a file. */
export function maskingTransform(secrets: Secrets): Transform {
	let stream: ReturnType<typeof maskingStream> | undefined;
	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			stream ??= maskingStream(secrets, (data) => this.push(data));
			stream.write(chunk);
			callback();
		},
		flush(callback) {
			stream?.end();
			callback();
		},
	});
}
