/**
 * fork: `enabledModels`, the list `/scoped-models` edits, and the saved default
 * model follow what disappears.
 *
 * After `/logout` of OpenAI, every start printed « No models match pattern » for `openai/gpt-6-astra`, for a local
 * server's old model and for a removed server's `provider/*`, until `/scoped-models` saved the list again. Nothing that
 * removes models (a logout, a model or server removed in /settings, a server's list read again) took its entries out.
 * Now each of them removes the entries that designated only what is gone: an exact `provider/id`, or, when the whole
 * provider is gone, the entries of that provider (`provider/*`). An entry that still matches a model is kept, so a
 * glob that also covers other providers (`*sonnet*`) is never touched. What matches nothing at start is not removed
 * silently (a local server that is merely down keeps its place): the start names those entries and offers to remove
 * them (`offerStaleEntries`).
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { isValidThinkingLevel } from "../cli/args.ts";
import type { ExtensionUIContext } from "../core/extensions/types.ts";
import { resolveModelScopeFromModels, type ScopedModel } from "../core/model-resolver.ts";
import { fill, t } from "./i18n/index.ts";

/** The saved model list and default model of the session's settings (`ExtensionContext.savedModels`). */
export interface SavedModelsAccess {
	/** `enabledModels`; undefined when every model is offered. */
	enabledModels(): string[] | undefined;
	/** Saves `enabledModels` (an empty list offers every model) and lets the session's scope follow it. */
	setEnabledModels(patterns: string[] | undefined): void;
	/** The saved default model. */
	defaultModel(): { provider: string; id: string } | undefined;
	setDefaultModel(provider: string, id: string): void;
}

/** What the access reads and changes: the session's settings, its scope and the models available. */
interface SavedModelsHost {
	settings: {
		getEnabledModels(): string[] | undefined;
		setEnabledModels(patterns: string[] | undefined): void;
		getDefaultProvider(): string | undefined;
		getDefaultModel(): string | undefined;
		setDefaultModelAndProvider(provider: string, modelId: string): void;
	};
	scopedModels(): readonly ScopedModel[];
	setScopedModels(models: ScopedModel[]): void;
	available(): readonly Model<Api>[];
}

const sameModel = (a: Model<Api>, b: Model<Api>) => a.provider === b.provider && a.id === b.id;

/**
 * The access an extension gets (agent-session.ts). The session's scope follows a change of the list: models no longer
 * available leave it, and models the new entries name join a scope that is narrowed; an unnarrowed scope stays so.
 */
export function savedModelsAccess(host: SavedModelsHost): SavedModelsAccess {
	return {
		enabledModels: () => host.settings.getEnabledModels(),
		setEnabledModels: (patterns) => {
			const before = host.settings.getEnabledModels() ?? [];
			const next = patterns && patterns.length > 0 ? [...patterns] : undefined;
			host.settings.setEnabledModels(next);
			const scoped = host.scopedModels();
			if (scoped.length === 0) return;
			if (!next) {
				host.setScopedModels([]);
				return;
			}
			const available = host.available();
			const kept = scoped.filter((entry) => available.some((model) => sameModel(model, entry.model)));
			const fresh = next.filter((pattern) => !before.includes(pattern));
			for (const entry of resolveModelScopeFromModels(fresh, available).scopedModels) {
				if (!kept.some((other) => sameModel(other.model, entry.model))) kept.push(entry);
			}
			host.setScopedModels(kept);
		},
		defaultModel: () => {
			const provider = host.settings.getDefaultProvider();
			const id = host.settings.getDefaultModel();
			return provider && id ? { provider, id } : undefined;
		},
		setDefaultModel: (provider, id) => host.settings.setDefaultModelAndProvider(provider, id),
	};
}

/** The access for a session the caller holds (the terminal's and the window's /logout). */
export function sessionSavedModels(session: {
	settingsManager: SavedModelsHost["settings"];
	readonly scopedModels: readonly ScopedModel[];
	setScopedModels(models: ScopedModel[]): void;
	modelRuntime: { getAvailableSnapshot(): readonly Model<Api>[] };
}): SavedModelsAccess {
	return savedModelsAccess({
		settings: session.settingsManager,
		scopedModels: () => session.scopedModels,
		setScopedModels: (models) => session.setScopedModels(models),
		available: () => session.modelRuntime.getAvailableSnapshot(),
	});
}

const GLOB = /[*?[]/;

/** The entry without a thinking level suffix (`provider/id:high`); model ids may hold ":" (Ollama tags). */
function withoutLevel(entry: string): string {
	const colon = entry.lastIndexOf(":");
	return colon !== -1 && isValidThinkingLevel(entry.slice(colon + 1)) ? entry.slice(0, colon) : entry;
}

/** The provider part of an entry (before the first "/"), or undefined for a bare model id or a glob over providers. */
function entryProvider(entry: string): string | undefined {
	const bare = withoutLevel(entry);
	const slash = bare.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = bare.slice(0, slash);
	return GLOB.test(provider) ? undefined : provider.toLowerCase();
}

/** What is gone: some models of a provider, or (without `ids`) the whole provider. */
export interface GoneModels {
	provider: string;
	ids?: readonly string[];
}

/** Whether the entry names only what is gone, before checking that it matches nothing left. */
function namesOnly(entry: string, gone: GoneModels): boolean {
	if (entryProvider(entry) !== gone.provider.toLowerCase()) return false;
	if (!gone.ids) return true;
	const rest = withoutLevel(entry).slice(gone.provider.length + 1);
	return !GLOB.test(rest) && gone.ids.some((id) => id.toLowerCase() === rest.toLowerCase());
}

/**
 * The entries of `patterns` to remove once `gone` is gone: those that name only it and match none of the models
 * `available` now. Everything else is kept as it is, in its order.
 */
export function pruneEntries(
	patterns: readonly string[],
	gone: GoneModels,
	available: readonly Model<Api>[],
): { kept: string[]; removed: string[] } {
	const removed = patterns.filter(
		(pattern) =>
			namesOnly(pattern, gone) && resolveModelScopeFromModels([pattern], available).scopedModels.length === 0,
	);
	return { kept: patterns.filter((pattern) => !removed.includes(pattern)), removed };
}

/** Removes from the saved list what `gone` alone designated; the entries removed. */
export function forgetModels(
	saved: SavedModelsAccess | undefined,
	gone: GoneModels,
	available: readonly Model<Api>[],
): string[] {
	const patterns = saved?.enabledModels();
	if (!saved || !patterns?.length) return [];
	const { kept, removed } = pruneEntries(patterns, gone, available);
	if (removed.length > 0) saved.setEnabledModels(kept);
	return removed;
}

/** What to add to a message once entries left the saved list; "" when none did. */
export function forgottenNote(removed: readonly string[]): string {
	return removed.length > 0 ? ` ${fill("Removed from your model list: {0}.", removed.join(", "))}` : "";
}

/** The entries that match no available model. */
export function unmatchedEntries(patterns: readonly string[], available: readonly Model<Api>[]): string[] {
	return resolveModelScopeFromModels([...patterns], available)
		.diagnostics.filter((diagnostic) => diagnostic.code === "no-match")
		.map((diagnostic) => diagnostic.pattern);
}

/**
 * The entries to add for a server's new models: only when the server had a place in the list (an entry of its own,
 * before the removed ones left), and only for models no entry covers already (`provider/**` covers them all).
 */
export function entriesForNewModels(
	before: readonly string[],
	kept: readonly string[],
	providerId: string,
	added: readonly Model<Api>[],
): string[] {
	if (!before.some((pattern) => entryProvider(pattern) === providerId.toLowerCase())) return [];
	return added
		.filter((model) => resolveModelScopeFromModels([...kept], [model]).scopedModels.length === 0)
		.map((model) => `${model.provider}/${model.id}`);
}

/** What a server's model list read again changed for the user's choices. */
export interface ServerFollowInput {
	providerId: string;
	/** Models the server no longer serves, and new ones. */
	removed: readonly string[];
	added: readonly string[];
	saved: SavedModelsAccess | undefined;
	/** Every model Prism lists now (the registry, reloaded). */
	models: readonly Model<Api>[];
	/** The models available now, to check that an entry matches nothing left. */
	available: readonly Model<Api>[];
	/** The conversation's model. */
	current: Model<Api> | undefined;
}

/** A replacement for a removed default or conversation model, when the server serves several: the user picks one. */
export interface PendingReplacement {
	/** The removed model, and what it was (the default, the conversation's model, or both). */
	gone: string;
	asDefault: boolean;
	asCurrent: boolean;
	/** The server's models to choose from. */
	choices: Model<Api>[];
}

export interface ServerFollow {
	/** The default and conversation models removed and not replaced (for describeServerChange's notes). */
	inUse: { current?: string; default?: string };
	/** The model that replaces the removed one when the server serves exactly one. */
	replacement?: { model: Model<Api>; gone: string; asDefault: boolean; asCurrent: boolean };
	/** The choice to ask for when it serves several. */
	pending?: PendingReplacement;
}

/**
 * fork: after a server's list was read again, `enabledModels` loses the removed
 * models and gains the new ones (when the server had a place there). A removed default or conversation model is
 * replaced by the server's only model; with several, `pending` holds the choice. Returns what the caller tells and
 * does (`applyReplacement`): the saved list is already written.
 */
export function followServerChange(input: ServerFollowInput): ServerFollow {
	const { providerId, removed, saved } = input;
	const before = saved?.enabledModels();
	if (saved && before?.length) {
		const { kept } = pruneEntries(before, { provider: providerId, ids: removed }, input.available);
		const added = input.models.filter((model) => model.provider === providerId && input.added.includes(model.id));
		const next = [...kept, ...entriesForNewModels(before, kept, providerId, added)];
		if (next.length !== before.length || next.some((pattern, i) => pattern !== before[i]))
			saved.setEnabledModels(next);
	}
	const current =
		input.current?.provider === providerId && removed.includes(input.current.id) ? input.current.id : undefined;
	const savedDefault = saved?.defaultModel();
	const fallback =
		savedDefault?.provider === providerId && removed.includes(savedDefault.id) ? savedDefault.id : undefined;
	if (current === undefined && fallback === undefined) return { inUse: {} };
	const left = input.models.filter((model) => model.provider === providerId);
	const which = {
		gone: [...new Set([current, fallback].filter((id) => id !== undefined))].join(", "),
		asDefault: fallback !== undefined,
		asCurrent: current !== undefined,
	};
	if (left.length === 1) return { inUse: {}, replacement: { model: left[0]!, ...which } };
	if (left.length > 1) return { inUse: { current, default: fallback }, pending: { ...which, choices: left } };
	return { inUse: { current, default: fallback } };
}

/** Makes `model` the default and/or the conversation's model in place of the removed one; what to tell. */
export async function applyReplacement(
	replacement: { model: Model<Api>; gone: string; asDefault: boolean; asCurrent: boolean },
	saved: SavedModelsAccess | undefined,
	setCurrent: (model: Model<Api>) => Promise<unknown>,
): Promise<string> {
	const { model, gone } = replacement;
	if (replacement.asDefault) saved?.setDefaultModel(model.provider, model.id);
	if (replacement.asCurrent) await setCurrent(model);
	const name = `${model.provider}/${model.id}`;
	return replacement.asDefault && replacement.asCurrent
		? fill(
				"{0} is no longer on the server: {1} replaces it as the default model and in this conversation.",
				gone,
				name,
			)
		: replacement.asDefault
			? fill("{0} is no longer on the server: {1} replaces it as the default model.", gone, name)
			: fill("{0} is no longer on the server: {1} replaces it in this conversation.", gone, name);
}

/** The title of the choice among a server's models. */
export function replacementTitle(pending: PendingReplacement): string {
	return pending.asDefault && pending.asCurrent
		? fill(
				"{0} is no longer on the server. Which model replaces it, as the default and in this conversation?",
				pending.gone,
			)
		: pending.asDefault
			? fill("{0} is no longer on the server. Which model replaces it as the default?", pending.gone)
			: fill("{0} is no longer on the server. Which model replaces it in this conversation?", pending.gone);
}

/**
 * The start's notice (point 1): the entries of the saved list that match no available model, named once, with the
 * offer to remove them. Nothing is removed without the user's yes. Returns the entries removed.
 */
export async function offerStaleEntries(
	saved: SavedModelsAccess | undefined,
	available: readonly Model<Api>[],
	ui: Pick<ExtensionUIContext, "select" | "notify">,
): Promise<string[]> {
	const patterns = saved?.enabledModels();
	if (!saved || !patterns?.length) return [];
	const stale = unmatchedEntries(patterns, available);
	if (stale.length === 0) return [];
	// fork: a choice rather than a yes/no, whose first answer the terminal and the window
	// preselect: keeping the entries comes first, so Enter never removes them.
	const keep = t("Keep them");
	const removeThem = t("Remove them");
	const choice = await ui.select(
		`${t("Remove entries from your model list?")}\n${fill(
			"These entries of your model list (/scoped-models) match no available model: {0}. Remove them? Keep them if a server is only switched off.",
			stale.join(", "),
		)}`,
		[keep, removeThem],
	);
	if (choice !== removeThem) return [];
	// Read again: the list may have changed while the question was open.
	const now = saved.enabledModels() ?? [];
	const removed = now.filter((pattern) => stale.includes(pattern));
	saved.setEnabledModels(now.filter((pattern) => !stale.includes(pattern)));
	ui.notify(fill("Removed from your model list: {0}.", removed.join(", ")), "info");
	return removed;
}
