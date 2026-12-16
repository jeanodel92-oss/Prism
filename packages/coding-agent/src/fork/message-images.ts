/**
 * a conversation's messages for the window without the bytes of their images.
 *
 * Opening a conversation asked the engine for every message (`get_messages`), images included as base64: 97 MB of JSON
 * for the maintainer's largest one (70 screenshots), stringified by the engine, carried by the host and parsed by the page
 * before anything showed, and sent the same way to the phone. `messages_view` answers the same messages with each
 * image replaced by where it is (`ref`); the page asks for one image (`message_image`) when its entry is drawn.
 *
 * A reference names the message by its place and its time: a list that changed since (a compaction) answers that the
 * image is gone rather than another image.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** Where an image of `get_messages` is: the message's index and time, and the part's index in its content. */
export interface ImageRef {
	message: number;
	part: number;
	time: number | null;
}

/**
 * An image's size in pixels read from its first bytes (PNG, GIF, JPEG, WebP), for the page to keep its room before the
 * image arrives; undefined for anything else.
 */
export function imageSize(base64: string): { width: number; height: number } | undefined {
	const head = Buffer.from(base64.slice(0, 87384), "base64");
	const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : undefined);
	if (head.length >= 24 && head.readUInt32BE(0) === 0x89504e47)
		return ok(head.readUInt32BE(16), head.readUInt32BE(20));
	if (head.length >= 10 && head.toString("latin1", 0, 3) === "GIF")
		return ok(head.readUInt16LE(6), head.readUInt16LE(8));
	if (head.length >= 30 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") {
		const chunk = head.toString("latin1", 12, 16);
		if (chunk === "VP8 ") return ok(head.readUInt16LE(26) & 0x3fff, head.readUInt16LE(28) & 0x3fff);
		if (chunk === "VP8L") {
			const bits = head.readUInt32LE(21);
			return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
		}
		if (chunk === "VP8X") return ok(head.readUIntLE(24, 3) + 1, head.readUIntLE(27, 3) + 1);
		return undefined;
	}
	if (head.length >= 4 && head[0] === 0xff && head[1] === 0xd8) {
		// JPEG: the first start-of-frame segment holds the size; skip the segments before it.
		let at = 2;
		while (at + 9 < head.length) {
			if (head[at] !== 0xff) return undefined;
			const marker = head[at + 1];
			if (marker === 0xff) {
				at++;
				continue;
			}
			const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
			if (sof) return ok(head.readUInt16BE(at + 7), head.readUInt16BE(at + 5));
			at += 2 + head.readUInt16BE(at + 2);
		}
	}
	return undefined;
}

function timeOf(message: AgentMessage): number | null {
	const time = (message as { timestamp?: unknown }).timestamp;
	return typeof time === "number" ? time : null;
}

function isImage(part: unknown): part is { type: "image"; data: string; mimeType: string } {
	const p = part as { type?: unknown; data?: unknown };
	return typeof p === "object" && p !== null && p.type === "image" && typeof p.data === "string";
}

/**
 * The messages, each image part as `{type: "image", mimeType, ref, bytes, width?, height?}` (no data). With `omit`, the parts keep no
 * reference (another conversation's messages read for a preview: their images are not this engine's to give).
 */
export function messagesWithImageRefs(messages: readonly AgentMessage[], omit = false): AgentMessage[] {
	return messages.map((message, index) => {
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content) || !content.some(isImage)) return message;
		const time = timeOf(message);
		return {
			...message,
			content: content.map((part, partIndex) =>
				isImage(part)
					? {
							type: "image",
							mimeType: part.mimeType,
							bytes: Math.floor((part.data.length * 3) / 4),
							...imageSize(part.data),
							...(omit ? {} : { ref: { message: index, part: partIndex, time } satisfies ImageRef }),
						}
					: part,
			),
		} as AgentMessage;
	});
}

/** The image a reference of `messagesWithImageRefs` names, or an error when the messages no longer hold it there. */
export function messageImage(
	messages: readonly AgentMessage[],
	ref: unknown,
): { data: string; mimeType: string } | { error: string } {
	const r = ref as Partial<ImageRef> | undefined;
	if (typeof r?.message !== "number" || typeof r.part !== "number") return { error: "Invalid image reference." };
	const message = messages[r.message];
	const content = message && (message as { content?: unknown }).content;
	const part = Array.isArray(content) ? content[r.part] : undefined;
	if (!message || timeOf(message) !== (r.time ?? null) || !isImage(part))
		return { error: "This image is no longer in the conversation." };
	return { data: part.data, mimeType: part.mimeType };
}
