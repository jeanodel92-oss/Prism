/**
 * fork: a model's thinking levels as one row per level, each offered or hidden with the
 * value Prism sends for it, in place of typing `off=none low high` on the model's page. The same page for the terminal
 * and the Prism window (settings-pages.ts). It writes the model's `thinkingLevelMap` correction in models.json, which
 * pi merges level by level over the detected map: a level the correction leaves out keeps the detected value.
 *
 * `/model-settings` without the settings window (RPC, print) keeps the typed form (model-settings.ts).
 */
import {
	type Api,
	getSupportedThinkingLevels,
	type Model,
	type ModelThinkingLevel,
	type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { fill, t } from "./i18n/index.ts";
import { paged, type SettingsPage } from "./settings-pages.ts";

const LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** A value sent to a server: the characters `parseThinkingLevels` accepts after `=`. */
const VALUE = /^[\w.:-]+$/;

export interface ThinkingLevelsPageDeps {
	/** The model as Prism uses it now, after the last change. */
	model(): Model<Api>;
	/** The user's `thinkingLevelMap` correction, or undefined when there is none. */
	correction(): ThinkingLevelMap | undefined;
	/** The levels the server reports, as the model page's server column shows them; undefined when it says nothing. */
	server(): string | undefined;
	/** Writes the correction (undefined removes it) and reloads the model; throws when the file cannot be written. */
	write(map: ThinkingLevelMap | undefined): Promise<void>;
	requestRender(): void;
}

const offered = (model: Model<Api>, level: ModelThinkingLevel) => getSupportedThinkingLevels(model).includes(level);

/** "offered · sends none", "offered" (Prism's own handling) or "hidden". */
function levelSummary(model: Model<Api>, level: ModelThinkingLevel): string {
	if (!offered(model, level)) return t("not offered");
	const value = model.thinkingLevelMap?.[level];
	return typeof value === "string" ? fill("offered · sends {0}", value) : t("offered");
}

function stringValue(model: Model<Api>, level: ModelThinkingLevel): string {
	const value = model.thinkingLevelMap?.[level];
	return typeof value === "string" ? value : "";
}

/** Quoted: the settings list translates the values it shows, and "high" or "low" sent to a server are not words. */
const valueSummary = (model: Model<Api>, level: ModelThinkingLevel) => {
	const value = stringValue(model, level);
	return value ? `"${value}"` : t("Prism's default");
};

/** The page for every level; `done` closes it. */
export function thinkingLevelsPage(deps: ThinkingLevelsPageDeps, done: () => void): SettingsPage {
	const intro = () => {
		const server = deps.server();
		return [
			t("Each level of the thinking menu: offered or hidden, and the value Prism sends for it."),
			server ? `${t("Server")}: ${server}.` : "",
			deps.model().reasoning ? "" : t("Reasoning is off for this model: only off is offered."),
		]
			.filter(Boolean)
			.join("\n");
	};
	/** The open level page, redrawn with the list after each change. */
	let open: { level: ModelThinkingLevel; page: Extract<SettingsPage, { kind: "rows" }> } | undefined;
	let message = "";

	const list: Extract<SettingsPage, { kind: "rows" }> = {
		kind: "rows",
		title: t("Thinking levels"),
		description: intro(),
		items: [],
		onChange: () => {},
		onClose: () => done(),
	};

	const refresh = () => {
		const model = deps.model();
		list.description = [intro(), open ? "" : message].filter(Boolean).join("\n");
		for (const item of list.items) {
			if (item.id === "original") item.currentValue = deps.correction() ? t("restore") : t("in use");
			else item.currentValue = levelSummary(model, item.id as ModelThinkingLevel);
		}
		if (open) {
			const { level, page } = open;
			page.description = [levelIntro(), message].filter(Boolean).join("\n");
			for (const item of page.items) {
				item.currentValue =
					item.id === "offered" ? (offered(model, level) ? t("yes") : t("no")) : valueSummary(model, level);
			}
		}
		deps.requestRender();
	};
	const levelIntro = () =>
		[
			t("Whether the thinking menu offers this level, and what Prism sends to the server for it."),
			deps.server() ? `${t("Server")}: ${deps.server()}.` : "",
		]
			.filter(Boolean)
			.join("\n");

	let writing = false;
	/** One write at a time: a change asked during another one is dropped, and the rows show the state again. */
	const run = async (write: () => Promise<void>) => {
		if (writing) return refresh();
		writing = true;
		message = "";
		try {
			await write();
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		} finally {
			writing = false;
		}
		refresh();
	};

	/** Applies `edit` to the correction, writes it, then says what did not happen as asked. */
	const change = (level: ModelThinkingLevel, edit: (map: ThinkingLevelMap) => void, offer: boolean) =>
		run(async () => {
			const map: ThinkingLevelMap = { ...deps.correction() };
			edit(map);
			await deps.write(Object.keys(map).length > 0 ? map : undefined);
			// A level the correction no longer names takes the detected value, which may hide it.
			if (offer && !offered(deps.model(), level)) {
				message =
					level === "off"
						? t("Off stays hidden: set the value Prism sends for it, for example none.")
						: fill("{0} stays hidden: set the value Prism sends for it.", t(level));
			}
		});

	const setOffered = async (level: ModelThinkingLevel, on: boolean) => {
		const model = deps.model();
		if (on === offered(model, level)) return refresh();
		if (!on && getSupportedThinkingLevels(model).length === 1) {
			message = t("Keep at least one level offered.");
			return refresh();
		}
		await change(
			level,
			(map) => {
				if (!on) map[level] = null;
				// Off has no name a server takes: without a value it goes back to the detected one.
				else if (level === "off") delete map.off;
				else map[level] = level;
			},
			on,
		);
	};

	const levelPage = (level: ModelThinkingLevel, close: () => void): SettingsPage => {
		const model = deps.model();
		message = "";
		const page: Extract<SettingsPage, { kind: "rows" }> = {
			kind: "rows",
			title: fill("Thinking levels: {0}", t(level)),
			description: levelIntro(),
			items: [
				{
					id: "offered",
					label: t("Offered"),
					description: t("No: the thinking menu no longer shows this level."),
					currentValue: offered(model, level) ? t("yes") : t("no"),
					values: [t("yes"), t("no")],
				},
				{
					id: "value",
					label: t("Value sent"),
					description: t("What Prism sends to the server for this level."),
					currentValue: valueSummary(model, level),
					...paged((_current, close) => ({
						kind: "input",
						input: {
							title: fill("Value sent for {0}", t(level)),
							description: t(
								"What Prism sends to the server for this level, for example none or high. Empty: back to the detected value.",
							),
							// Quoted as on the row: the field translates what it shows.
							current: valueSummary(deps.model(), level),
							parse: (text) =>
								VALUE.test(text) ? text : new Error(t("Letters, digits, dots, colons and dashes only.")),
							save: async (value) => {
								await change(
									level,
									(map) => {
										if (value === undefined) delete map[level];
										else map[level] = value;
									},
									true,
								);
							},
							requestRender: deps.requestRender,
							done: () => close(),
						},
					})),
				},
			],
			onChange: (id, value) => {
				if (id === "offered") void setOffered(level, value === t("yes"));
			},
			onClose: () => {
				open = undefined;
				message = "";
				refresh();
				close();
			},
		};
		open = { level, page };
		return page;
	};

	for (const level of LEVELS) {
		list.items.push({
			id: level,
			label: t(level),
			description: t("Enter: offer or hide this level, or change the value it sends."),
			currentValue: "",
			...paged((_current, close) => levelPage(level, () => close())),
		});
	}
	list.items.push({
		id: "original",
		label: t("Original levels"),
		description: t("Removes your changes to the levels: back to those detection found, or the provider's."),
		currentValue: "",
		values: [t("restore")],
	});
	list.onChange = (id) => {
		if (id !== "original" || !deps.correction()) return refresh();
		void run(() => deps.write(undefined));
	};
	refresh();
	return list;
}
