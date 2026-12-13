// The welcome scene's blurred layers, drawn once into a bitmap. Each layer is its own surface
// and only moves, but WebKitGTK still repainted them on a press of any button of the window: their SVG blurs
// (feGaussianBlur), drawn by the processor, took ~180 ms a frame on a 2880 × 1800 screen, the window frozen meanwhile.
// A layer here keeps its <svg> element, which the scene moves and fades; what it draws becomes one <image> of the same
// pixels, made again when its framing, size or colours change. A layer whose drawing cannot be made into a bitmap
// stays as it is.

// What the scene's style sheet sets on its shapes; copied inline, since the bitmap is drawn apart from the page.
const PROPS = [
	"fill",
	"fill-opacity",
	"stroke",
	"stroke-opacity",
	"stroke-width",
	"stroke-linecap",
	"stroke-linejoin",
	"opacity",
	"stop-color",
	"stop-opacity",
	"display",
	"visibility",
];
const SVG_NS = "http://www.w3.org/2000/svg";
// Every frozen layer, drawn again when the theme's colours change, even while its scene stands still.
const layers = new Set();
let enabled = true;
let watching = false;
const watchColours = () => {
	if (watching) return;
	watching = true;
	new MutationObserver(() => {
		for (const layer of layers) layer.update(frozenKey(layer.svg));
	}).observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-appearance", "data-theme"] });
};

/** Bitmaps on (the default) or off, every layer drawn live (the drive's comparison of the two). */
export function setFrozen(on) {
	enabled = on;
	for (const layer of layers) {
		layer.key = "";
		layer.update(frozenKey(layer.svg));
	}
}

export class FrozenLayer {
	constructor(svg) {
		this.svg = svg;
		this.live = [...svg.childNodes];
		this.key = "";
		this.image = null;
		this.pending = 0;
		// Each update starts a new drawing; one still under way from before it is dropped.
		this.generation = 0;
		layers.add(this);
		watchColours();
	}

	/** Draws the layer again into its bitmap when `key` (framing, size, colours) changed; the live drawing meanwhile. */
	update(key) {
		if (key === this.key) return;
		this.key = key;
		const generation = ++this.generation;
		this.#live();
		clearTimeout(this.pending);
		if (!enabled) return;
		// Once the size holds: a window being resized keeps its live drawing until then.
		this.pending = setTimeout(() => this.#freeze(generation).catch(() => this.#live()), 200);
	}

	#live() {
		if (!this.image) return;
		this.svg.replaceChildren(...this.live);
		this.image = null;
	}

	async #freeze(generation) {
		const svg = this.svg;
		const width = svg.clientWidth;
		const height = svg.clientHeight;
		const view = svg.viewBox.baseVal;
		if (!width || !height || !view?.width) return;
		const dpr = window.devicePixelRatio || 1;
		const copy = svg.cloneNode(true);
		const from = svg.querySelectorAll("*");
		const to = copy.querySelectorAll("*");
		from.forEach((el, index) => {
			const style = getComputedStyle(el);
			to[index].removeAttribute("class");
			to[index].setAttribute("style", PROPS.map((name) => `${name}:${style.getPropertyValue(name)}`).join(";"));
		});
		// The element's own transform and opacity stay live, on the page's <svg>.
		copy.removeAttribute("style");
		copy.removeAttribute("class");
		copy.setAttribute("xmlns", SVG_NS);
		copy.setAttribute("width", String(width));
		copy.setAttribute("height", String(height));
		const picture = new Image();
		picture.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
		await picture.decode();
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(width * dpr);
		canvas.height = Math.round(height * dpr);
		canvas.getContext("2d").drawImage(picture, 0, 0, canvas.width, canvas.height);
		const url = canvas.toDataURL("image/png");
		if (generation !== this.generation) return;
		const image = document.createElementNS(SVG_NS, "image");
		image.setAttribute("href", url);
		image.setAttribute("x", String(view.x));
		image.setAttribute("y", String(view.y));
		image.setAttribute("width", String(view.width));
		image.setAttribute("height", String(view.height));
		image.setAttribute("preserveAspectRatio", "none");
		await image.decode?.().catch(() => {});
		if (generation !== this.generation) return;
		svg.replaceChildren(image);
		this.image = image;
	}
}

/** A key for what a frozen layer draws: its framing and size, the screen's density and the colours in use. */
export function frozenKey(svg) {
	const root = document.documentElement.dataset;
	// The theme's colours are variables on the root element (theme.js).
	const colours = document.documentElement.style.cssText;
	return [svg.getAttribute("viewBox"), svg.clientWidth, svg.clientHeight, window.devicePixelRatio, root.appearance, root.theme, colours].join("|");
}
