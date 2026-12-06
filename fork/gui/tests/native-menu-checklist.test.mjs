// fork: Plan's ready checklist in the window. The ticks are checkboxes, the final actions
// buttons; an action the ticks rule out is disabled and says why under its label, not only on hover.
// Run by hand: node --test --experimental-test-module-mocks fork/gui/tests/native-menu-checklist.test.mjs
import assert from "node:assert/strict";
import { mock, test } from "node:test";

/** An element as native-menu.js builds it through `h`: tag, attributes, children and listeners. */
const element = (tag, attrs = {}, ...children) => {
	const listeners = {};
	const el = {
		tagName: tag.toUpperCase(),
		attrs,
		children: children.flat().filter((child) => child !== undefined && child !== null && child !== false),
		dataset: { ...(attrs.dataset ?? {}) },
		disabled: Boolean(attrs.disabled),
		checked: Boolean(attrs.checked),
		listeners,
		addEventListener: (type, listener) => {
			listeners[type] = listener;
		},
		append: (...nodes) => el.children.push(...nodes.flat().filter(Boolean)),
		querySelector: () => undefined,
		querySelectorAll: () => [],
		setAttribute() {},
		removeAttribute() {},
		text: () => [attrs.text, ...el.children.map((child) => (typeof child === "object" ? child.text() : String(child)))]
			.filter(Boolean)
			.join(" "),
	};
	if (attrs.onclick) listeners.click = attrs.onclick;
	return el;
};
const all = (node) => [node, ...node.children.filter((child) => typeof child === "object").flatMap(all)];

mock.module(new URL("../ui/js/dom.js", import.meta.url).href, { namedExports: { h: element, copyText() {} } });
mock.module(new URL("../ui/js/i18n.js", import.meta.url).href, { namedExports: { t: (key) => key } });
mock.module(new URL("../ui/js/markdown.js", import.meta.url).href, { namedExports: { renderMarkdown: () => [] } });
mock.module(new URL("../ui/js/components.js", import.meta.url).href, { namedExports: { ListBox: class {} } });
mock.module(new URL("../ui/js/keys.js", import.meta.url).href, { namedExports: { boundAction: () => undefined } });
const { nativeMenu } = await import("../ui/js/native-menu.js");

test("the ready checklist: ticks are checkboxes, a ruled-out action says why, a tick and an action are sent", async () => {
	globalThis.document = { activeElement: undefined, body: {} };
	try {
		const sent = [];
		const view = {
			id: "v1",
			owner: "plan",
			closed: false,
			el: { querySelector: () => undefined },
			panel: { setTitle() {} },
			session: { engine: { request: async (command) => sent.push(command.action) }, toast() {} },
		};
		const screen = {
			kind: "multiSelect",
			menuId: "plan-ready",
			screenId: "ready",
			title: "Proposed plan ready. What next?",
			items: [
				{ id: "init", label: "Initialise the project first (/init)", selected: false },
				{ id: "goal", label: "Carry it out as a goal", selected: true },
				{ id: "file", label: "Also save the plan to a file", selected: false },
			],
			actions: [
				{ id: "implement-here", label: "Implement here", description: "Starts the goal." },
				{ id: "save", label: "Save for later", disabled: true, disabledReason: "Untick /init and the goal to choose this." },
			],
		};
		const root = nativeMenu(view, screen);
		const nodes = all(root);
		const boxes = nodes.filter((node) => node.tagName === "INPUT" && node.attrs.type === "checkbox");
		assert.deepEqual(boxes.map((box) => [box.dataset.item, box.checked]), [["init", false], ["goal", true], ["file", false]]);
		const buttons = nodes.filter((node) => node.tagName === "BUTTON");
		const save = buttons.find((button) => button.dataset.item === "save");
		assert.equal(save.disabled, true);
		assert.match(save.text(), /Untick \/init and the goal to choose this\./);
		const implement = buttons.find((button) => button.dataset.item === "implement-here");
		assert.equal(implement.disabled, false);
		assert.match(implement.text(), /Starts the goal\./);
		assert.doesNotMatch(implement.text(), /Untick/);

		// Ticking the file box, then choosing Implement here, sends both to the engine in that order.
		const file = boxes.find((box) => box.dataset.item === "file");
		file.checked = true;
		file.listeners.change();
		implement.listeners.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(sent, [
			{ kind: "multiSelect", itemId: "file", selected: true },
			{ kind: "activate", itemId: "implement-here" },
		]);
	} finally {
		delete globalThis.document;
	}
});
