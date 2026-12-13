// A small menu that opens from a button (a conversation's "…" in the side menu, as in Claude Code)
// . An item is { label, run } or { label, items } (its items open beside it), or { label, ask } where `ask` turns
// the menu into a question in place: { text, confirm, danger? } for a yes or no, { field, value, confirm } for a text.
// Arrow keys, Enter and Escape move in it; a click elsewhere or a scroll closes it.

import { h } from "./dom.js";
import { t } from "./i18n.js";

let current;

/** Closes the menu that is open, if any. */
export function closeMenus() {
	current?.close();
}

/** Opens `items` from `anchor`; one menu at a time. `onClose` runs once it is closed. */
export function openMenu(anchor, items, onClose) {
	closeMenus();
	const menus = [];
	const close = (refocus = true) => {
		for (const menu of menus.splice(0)) menu.remove();
		document.removeEventListener("pointerdown", outside, true);
		window.removeEventListener("blur", onBlur);
		window.removeEventListener("resize", onBlur);
		anchor.removeAttribute("aria-expanded");
		if (current?.close !== close) return;
		current = undefined;
		onClose?.();
		if (refocus && anchor.isConnected) anchor.focus({ preventScroll: true });
	};
	const outside = (event) => {
		if (!menus.some((menu) => menu.contains(event.target)) && !anchor.contains(event.target)) close(false);
	};
	const onBlur = () => close(false);

	const place = (menu, rect, beside) => {
		document.body.append(menu);
		const { width, height } = menu.getBoundingClientRect();
		const room = { x: window.innerWidth - 4, y: window.innerHeight - 4 };
		let left = beside ? rect.right + 2 : rect.right - width;
		let top = beside ? rect.top - 4 : rect.bottom + 2;
		if (beside && left + width > room.x) left = rect.left - width - 2;
		// No room on either side (a narrow window): under its item, over the menu.
		if (beside && left < 4) {
			left = rect.left + 12;
			top = rect.bottom;
		}
		if (top + height > room.y) top = (beside ? rect.bottom : rect.top) - height - 2;
		menu.style.left = `${Math.max(4, Math.min(left, room.x - width))}px`;
		menu.style.top = `${Math.max(4, Math.min(top, room.y - height))}px`;
	};

	const focusables = (menu) => [...menu.querySelectorAll("button, input")].filter((el) => !el.disabled);

	const open = (list, level, rect) => {
		for (const menu of menus.splice(level)) menu.remove();
		const menu = h("div", { class: "popup-menu", role: "menu" });
		menu.addEventListener("keydown", (event) => {
			const all = focusables(menu);
			const at = all.indexOf(document.activeElement);
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				if (level === 0) close();
				else {
					menus[level - 1]?.querySelector("[aria-expanded='true']")?.focus();
					for (const sub of menus.splice(level)) sub.remove();
				}
			} else if (event.target.tagName === "INPUT") {
				return;
			} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const step = event.key === "ArrowDown" ? 1 : -1;
				all[(at + step + all.length) % all.length]?.focus();
			} else if (event.key === "ArrowLeft" && level > 0) {
				event.preventDefault();
				menus[level - 1]?.querySelector("[aria-expanded='true']")?.focus();
				for (const sub of menus.splice(level)) sub.remove();
			} else if (event.key === "ArrowRight" && document.activeElement?.dataset.sub !== undefined) {
				event.preventDefault();
				document.activeElement.click();
			}
		});
		const ask = (question) => {
			const field = question.field
				? h("input", { class: "field", type: "text", value: question.value ?? "", spellcheck: "false", autocomplete: "off", "aria-label": question.field })
				: undefined;
			const done = () => {
				const value = field?.value.trim();
				if (field && !value) return;
				close();
				question.run(value);
			};
			field?.addEventListener("keydown", (event) => {
				if (event.key !== "Enter") return;
				event.preventDefault();
				done();
			});
			menu.replaceChildren(
				h("p", { class: "popup-question", text: question.text }),
				...(field ? [field] : []),
				h(
					"div",
					{ class: "popup-answers" },
					h("button", { type: "button", class: "ghost", text: t("cancel"), onclick: () => close() }),
					h("button", { type: "button", class: question.danger ? "danger" : "primary", text: question.confirm, onclick: done }),
				),
			);
			for (const sub of menus.splice(level + 1)) sub.remove();
			place(menu, (level === 0 ? anchor : menus[level - 1]).getBoundingClientRect(), level > 0);
			(field ?? menu.querySelector(".popup-answers button:last-child")).focus();
			field?.select();
		};
		for (const item of list) {
			if (item === "-") {
				menu.append(h("hr", { class: "popup-separator" }));
				continue;
			}
			// An item's own items open beside it: under the mouse as soon as it is over it, by a
			// click, a tap or the keyboard otherwise, which also moves the keyboard into them.
			const unfold = (focus) => {
				if (button.getAttribute("aria-expanded") !== "true" || !menus[level + 1]) {
					for (const other of menu.querySelectorAll("[aria-expanded]")) other.removeAttribute("aria-expanded");
					button.setAttribute("aria-expanded", "true");
					open(item.items, level + 1, button.getBoundingClientRect());
				}
				if (focus) focusables(menus[level + 1])[0]?.focus();
			};
			const button = h(
				"button",
				{
					type: "button",
					class: item.danger ? "popup-item danger-text" : "popup-item",
					role: "menuitem",
					dataset: { action: item.id ?? "", ...(item.items ? { sub: "" } : {}) },
					onpointerenter: (event) => {
						if (event.pointerType !== "mouse") return;
						if (item.items) unfold(false);
						else {
							for (const other of menu.querySelectorAll("[aria-expanded]")) other.removeAttribute("aria-expanded");
							for (const sub of menus.splice(level + 1)) sub.remove();
						}
					},
					onclick: () => {
						if (item.items) unfold(true);
						else if (item.ask) ask(item.ask);
						else {
							close();
							item.run();
						}
					},
				},
				h("span", { class: "label", text: item.label }),
				item.items ? h("span", { class: "popup-chevron", "aria-hidden": "true", text: "›" }) : undefined,
			);
			if (item.items) button.setAttribute("aria-haspopup", "menu");
			menu.append(button);
		}
		menus[level] = menu;
		place(menu, rect, level > 0);
		return menu;
	};

	anchor.setAttribute("aria-expanded", "true");
	anchor.scrollIntoView({ block: "nearest" });
	const first = open(items, 0, anchor.getBoundingClientRect());
	focusables(first)[0]?.focus();
	document.addEventListener("pointerdown", outside, true);
	window.addEventListener("blur", onBlur);
	window.addEventListener("resize", onBlur);
	current = { close };
	return close;
}
