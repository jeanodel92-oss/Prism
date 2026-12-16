/**
 * fork: one page per provider in `/settings › Models`, before the models, with what
 * applies to the whole provider. « Update the model list of the server » and « Remove the server and its N models »
 * sat on each model's page of a server, for want of a provider page, and nothing offered /logout for a
 * built-in provider there. Now:
 * - a server added to models.json (`/login › compatible server`): read its model list again, remove it;
 * - a built-in provider with a credential /login stored: log out, as `/logout` does.
 * A built-in provider signed in another way (an environment variable, models.json) has nothing to do here: no row.
 * The terminal draws `ProviderPage`; the Prism window the rows of `providerSettingsPage`, from the same deps.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type Component,
	getKeybindings,
	type SettingItem,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { theme } from "../modes/interactive/theme/theme.ts";
import { fill, t } from "./i18n/index.ts";
import { replacementTitle } from "./saved-models.ts";
import {
	DEFAULT_REMOVED,
	type DefaultModelAccess,
	defaultChoicePage,
	fitCell,
	holdsDefault,
	type ModelPageDeps,
	modelsLeft,
	NO_DEFAULT_LEFT,
	type ServerSyncOutcome,
} from "./settings-model-page.ts";
import { modelKey } from "./settings-models.ts";
import { pageComponent, paged, type SettingsPage, type SettingsPageFactory, withPage } from "./settings-pages.ts";
import type { SectionContext } from "./settings-sections.ts";

export const PROVIDER_ROW_PREFIX = "provider:";

type ProviderActionId = "sync-server" | "remove-server" | "logout";

interface ProviderAction {
	id: ProviderActionId;
	label: string;
	/** What the row says once Enter asked for a confirmation; "" when it runs at once. */
	confirm: string;
}

/** The models models.json lists for the provider, or undefined when it is not a server Prism can update. */
function serverList(deps: ModelPageDeps, models: readonly Model<Api>[]): string[] | undefined {
	const first = models[0];
	return first && deps.remove ? deps.serverModels?.(first) : undefined;
}

/** What the provider's page offers; nothing for a provider Prism cannot update, remove or log out of. */
function providerActions(deps: ModelPageDeps, provider: string, models: readonly Model<Api>[]): ProviderAction[] {
	const listed = serverList(deps, models);
	if (listed) {
		return [
			...(deps.syncServer
				? [
						{
							id: "sync-server" as const,
							label: fill("Update the model list of the server {0}", provider),
							confirm: "",
						},
					]
				: []),
			{
				id: "remove-server",
				// fork: one key per number, as `{0} step`/`{0} steps` (agents.ts).
				label:
					listed.length === 1
						? fill("Remove the server {0} and its model", provider)
						: fill("Remove the server {0} and its {1} models", provider, String(listed.length)),
				confirm: t("Enter again removes the server and its models, Esc keeps them"),
			},
		];
	}
	if (deps.logout && deps.loggedIn?.(provider)) {
		return [
			{
				id: "logout",
				label: fill("Log out of {0}", provider),
				confirm: t("Enter again logs out, Esc keeps you signed in"),
			},
		];
	}
	return [];
}

/** One line on what the provider is, under its name. */
function providerIntro(deps: ModelPageDeps, models: readonly Model<Api>[]): string {
	const listed = serverList(deps, models);
	if (listed?.length === 1) {
		return t(
			"A server added with /login: Prism lists the one model it read from it. What applies to the server is here; the model's page has its own settings.",
		);
	}
	return listed
		? fill(
				"A server added with /login: Prism lists the {0} models it read from it. What applies to all of them is here; each model's page has its own settings.",
				String(listed.length),
			)
		: t("Signed in with /login. Its models come from Prism's catalog; each model's page has its own settings.");
}

/** The choice of the model that replaces a removed default or conversation model (a server that swapped models). */
function replacementPage(
	choice: NonNullable<ServerSyncOutcome["choice"]>,
	done: (message: string | undefined) => void,
): SettingsPage {
	return {
		kind: "select",
		title: replacementTitle(choice),
		description: t("Enter makes the chosen model replace it; Esc leaves it (choose another with /model)."),
		options: choice.choices.map((model) => ({
			value: modelKey(model),
			label: `${model.id} ${theme.fg("muted", `[${model.provider}]`)}`,
		})),
		current: "",
		onSelect: async (value) => {
			const chosen = choice.choices.find((model) => modelKey(model) === value);
			done(chosen ? await choice.apply(chosen) : undefined);
		},
		onCancel: () => done(undefined),
		selectOptions: { searchable: true },
	};
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface ProviderPageOptions {
	defaultModel?: DefaultModelAccess;
	requestRender(): void;
	/** Closes the page; `value` is what to tell when something changed. */
	done(value?: string): void;
}

/** The provider's page in the terminal. */
export class ProviderPage implements Component {
	private readonly deps: ModelPageDeps;
	private readonly provider: string;
	private readonly options: ProviderPageOptions;
	private index = 0;
	private confirming: ProviderActionId | undefined;
	private busy = false;
	private message: { text: string; kind: "warning" | "error" } | undefined;
	/** What the page closes with once something changed (rows to rebuild). */
	private result: string | undefined;
	/** A choice shown in place of the page (a replacement, another default). */
	private chooser: Component | undefined;
	private lineRows = new Map<number, number>();

	constructor(deps: ModelPageDeps, provider: string, options: ProviderPageOptions) {
		this.deps = deps;
		this.provider = provider;
		this.options = options;
	}

	private models(): Model<Api>[] {
		return this.deps.models().filter((model) => model.provider === this.provider);
	}

	private actions(): ProviderAction[] {
		return providerActions(this.deps, this.provider, this.models());
	}

	invalidate(): void {}

	render(width: number): string[] {
		if (this.chooser) return this.chooser.render(width).map((line) => fitCell(line, width));
		const out: string[] = [];
		const add = (text: string) => out.push(fitCell(text, width));
		const wrap = (text: string) => {
			for (const line of wrapTextWithAnsi(text, width)) add(line);
		};
		add(theme.bold(theme.fg("accent", this.provider)));
		wrap(theme.fg("muted", providerIntro(this.deps, this.models())));
		add("");
		this.lineRows.clear();
		this.actions().forEach((action, i) => {
			const selected = i === this.index;
			const text = this.confirming === action.id ? action.confirm : action.label;
			this.lineRows.set(out.length, i);
			add(
				`${selected ? theme.fg("accent", "→ ") : "  "}${selected ? theme.bold(theme.fg("text", text)) : theme.fg("text", text)}`,
			);
		});
		if (this.message) {
			add("");
			wrap(theme.fg(this.message.kind, this.message.text));
		}
		return out;
	}

	handleInput(data: string): void {
		if (this.chooser) {
			this.chooser.handleInput?.(data);
			return;
		}
		if (this.busy) return;
		const kb = getKeybindings();
		const confirm = kb.matches(data, "tui.select.confirm");
		if (this.confirming) {
			const action = this.confirming;
			this.confirming = undefined;
			if (confirm) void (action === "logout" ? this.logout() : this.removeServer());
			return;
		}
		const count = Math.max(1, this.actions().length);
		if (kb.matches(data, "tui.select.up")) this.move((this.index - 1 + count) % count);
		else if (kb.matches(data, "tui.select.down")) this.move((this.index + 1) % count);
		else if (confirm || data === " ") this.activate();
		else if (kb.matches(data, "tui.select.cancel") || kb.matches(data, "tui.editor.cursorLeft"))
			this.options.done(this.result);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left" || this.busy || this.chooser) return { handled: true };
		const index = this.lineRows.get(event.y);
		if (index === undefined) return { handled: true };
		this.confirming = undefined;
		this.move(index);
		this.activate();
		return { handled: true, render: true };
	}

	private move(index: number): void {
		this.index = index;
		this.message = undefined;
	}

	private activate(): void {
		const action = this.actions()[this.index];
		if (!action) return;
		// Reading the list again changes nothing the server does not say: no confirmation.
		if (action.id === "sync-server") void this.sync();
		else this.confirming = action.id;
	}

	private show(text: string, kind: "warning" | "error" = "warning"): void {
		this.message = { text, kind };
		this.options.requestRender();
	}

	/** Reads the server's model list again; a removed default or conversation model asks for its replacement. */
	private async sync(): Promise<void> {
		const first = this.models()[0];
		if (!first) return;
		this.busy = true;
		this.show(t("Reading the server's model list…"));
		try {
			const outcome = await this.deps.syncServer!(first);
			this.busy = false;
			this.result = outcome.message;
			this.index = Math.min(this.index, Math.max(0, this.actions().length - 1));
			const choice = outcome.choice;
			if (choice) {
				this.chooser = pageComponent(
					replacementPage(choice, (note) => {
						this.chooser = undefined;
						const text = note ?? t("Choose another with /model.");
						this.result = `${outcome.message} ${text}`;
						this.show(this.result);
					}),
				);
				this.options.requestRender();
				return;
			}
			this.show(outcome.message);
		} catch (error) {
			this.busy = false;
			this.show(errorText(error), "error");
		}
	}

	/** Removes the server and its models, then closes; the choice of another default comes first when it held it. */
	private async removeServer(): Promise<void> {
		const first = this.models()[0];
		if (!first) return;
		this.busy = true;
		try {
			const access = this.options.defaultModel;
			const held = holdsDefault(access, first, true);
			const message = await this.deps.remove!(first, true);
			this.busy = false;
			const left = held ? modelsLeft(this.deps, first, true) : [];
			if (access && left.length > 0) {
				this.chooser = pageComponent(
					defaultChoicePage(left, `${message} ${t(DEFAULT_REMOVED)}`, access, (chosen) => {
						this.chooser = undefined;
						this.options.done(chosen ? `${message} ${chosen}` : message);
						this.options.requestRender();
					}),
				);
				this.options.requestRender();
				return;
			}
			this.options.done(held ? `${message} ${t(NO_DEFAULT_LEFT)}` : message);
			this.options.requestRender();
		} catch (error) {
			this.busy = false;
			this.show(errorText(error), "error");
		}
	}

	/** /logout of the provider, then closes. */
	private async logout(): Promise<void> {
		this.busy = true;
		this.options.requestRender();
		try {
			const message = await this.deps.logout!(this.provider);
			this.busy = false;
			this.options.done(message);
			this.options.requestRender();
		} catch (error) {
			this.busy = false;
			this.show(errorText(error), "error");
		}
	}
}

/** A confirmation page: Remove (or `yes`) and Cancel; `run` on yes, then the page closes. */
function confirmPage(title: string, yes: string, run: () => Promise<void>, close: () => void): SettingsPage {
	return {
		kind: "select",
		title,
		description: "",
		options: [
			{ value: "yes", label: yes },
			{ value: "keep", label: t("Cancel") },
		],
		current: "keep",
		onSelect: async (value) => {
			if (value === "yes") await run();
			close();
		},
		onCancel: () => close(),
	};
}

/** The same page for the Prism window, as rows: an action row runs it, a removal or a logout asks first. */
function providerSettingsPage(deps: ModelPageDeps, provider: string, context: SectionContext): SettingsPageFactory {
	return (_value, done) => {
		const models = () => deps.models().filter((model) => model.provider === provider);
		let message: string | undefined;
		/** Set once something changed: the domain's rows are built again when the page closes. */
		let result: string | undefined;
		/** Once the server is removed or the provider logged out, the page says so and offers nothing more. */
		let ended = false;
		let choice: ServerSyncOutcome["choice"];
		let defaultChoices: Model<Api>[] = [];
		const page: Extract<SettingsPage, { kind: "rows" }> = {
			kind: "rows",
			title: provider,
			description: "",
			items: [],
			onChange: (id) => {
				const first = models()[0];
				if (id !== "sync-server" || ended || !first) return;
				message = t("Reading the server's model list…");
				refresh();
				context.requestRender();
				deps.syncServer!(first)
					.then(
						(outcome) => {
							message = outcome.message;
							result = outcome.message;
							choice = outcome.choice;
						},
						(error: unknown) => {
							message = errorText(error);
						},
					)
					.finally(() => {
						refresh();
						context.requestRender();
					});
			},
			onClose: () => done(result),
		};
		const ending = async (run: () => Promise<string>, server: boolean) => {
			const first = models()[0];
			try {
				const held = first !== undefined && server && holdsDefault(context.defaultModel, first, true);
				message = await run();
				result = message;
				ended = true;
				defaultChoices = held && first && context.defaultModel ? modelsLeft(deps, first, true) : [];
				if (defaultChoices.length > 0) message = `${message} ${t(DEFAULT_REMOVED)}`;
				else if (held) message = `${message} ${t(NO_DEFAULT_LEFT)}`;
				result = message;
			} catch (error) {
				message = errorText(error);
			}
			refresh();
			context.requestRender();
		};
		const action = (entry: ProviderAction): SettingItem => {
			if (entry.id === "sync-server")
				return { id: entry.id, label: entry.label, description: "", currentValue: "update", values: ["update"] };
			const isLogout = entry.id === "logout";
			return {
				id: entry.id,
				label: entry.label,
				description: "",
				currentValue: "",
				...paged((_current, close) =>
					confirmPage(
						entry.label,
						isLogout ? t("Log out") : t("Remove"),
						() => ending(() => (isLogout ? deps.logout!(provider) : deps.remove!(models()[0]!, true)), !isLogout),
						close,
					),
				),
			};
		};
		/** The row that asks which model replaces the one the server no longer serves. */
		const chooseReplacement = (pending: NonNullable<ServerSyncOutcome["choice"]>): SettingItem => ({
			id: "choose-replacement",
			label: replacementTitle(pending),
			description: "",
			currentValue: "",
			...paged((_current, close) =>
				replacementPage(pending, (note) => {
					if (note) {
						message = `${message ?? ""} ${note}`.trim();
						result = message;
						choice = undefined;
					}
					refresh();
					context.requestRender();
					close();
				}),
			),
		});
		const chooseDefault = (access: DefaultModelAccess): SettingItem => ({
			id: "choose-default-model",
			label: t("Choose another default model"),
			description: "",
			currentValue: "",
			...paged((_current, close) =>
				defaultChoicePage(defaultChoices, "", access, (chosen) => {
					if (chosen) {
						message = `${message ?? ""} ${chosen}`.trim();
						result = message;
						defaultChoices = [];
					}
					refresh();
					context.requestRender();
					close();
				}),
			),
		});
		// The window draws `items` and `description` again at each change: they are replaced in place.
		const refresh = () => {
			if (ended) {
				page.description = message ?? "";
				const access = context.defaultModel;
				page.items.splice(0, page.items.length);
				if (access && defaultChoices.length > 0) page.items.push(chooseDefault(access));
				return;
			}
			page.description = [providerIntro(deps, models()), message ?? ""].filter(Boolean).join("\n");
			page.items.splice(0, page.items.length);
			if (choice) page.items.push(chooseReplacement(choice));
			for (const entry of providerActions(deps, provider, models())) page.items.push(action(entry));
		};
		refresh();
		return page;
	};
}

/** The rows of the providers that have something to do on them, before the models' rows. */
export function providerItems(
	deps: ModelPageDeps,
	models: readonly Model<Api>[],
	context: SectionContext,
): SettingItem[] {
	const providers = [...new Set(models.map((model) => model.provider))];
	return providers.flatMap((provider) => {
		const own = models.filter((model) => model.provider === provider);
		if (providerActions(deps, provider, own).length === 0) return [];
		const listed = serverList(deps, own);
		return [
			{
				id: `${PROVIDER_ROW_PREFIX}${provider}`,
				label: provider,
				description: listed
					? t("Enter opens the server's page: update its model list or remove it.")
					: t("Enter opens the provider's page: log out of it."),
				currentValue: listed
					? fill(listed.length === 1 ? "server · {0} model" : "server · {0} models", String(listed.length))
					: fill(own.length === 1 ? "signed in · {0} model" : "signed in · {0} models", String(own.length)),
				submenu: (_value: string, done: (value?: string) => void) =>
					new ProviderPage(deps, provider, {
						defaultModel: context.defaultModel,
						requestRender: context.requestRender,
						done: (value) => done(value),
					}),
				...withPage(providerSettingsPage(deps, provider, context)),
			},
		];
	});
}
