import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { imageSize, messageImage, messagesWithImageRefs } from "../src/fork/message-images.ts";

// A 3x2 PNG header (signature, IHDR length and type, width, height) and padding: enough for its size.
const png = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
	Buffer.from("IHDR"),
	Buffer.from([0, 0, 0, 3, 0, 0, 0, 2]),
	Buffer.alloc(40),
]).toString("base64");
// A JPEG whose start-of-frame (5x7) follows an APP0 segment.
const jpeg = Buffer.from([
	0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 7, 0, 5, 1, 0, 0, 0, 0, 0, 0,
]).toString("base64");

function conversation(): AgentMessage[] {
	return [
		{
			role: "user",
			content: [
				{ type: "text", text: "look" },
				{ type: "image", data: png, mimeType: "image/png" },
			],
			timestamp: 10,
		},
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: "screenshot",
			isError: false,
			content: [{ type: "image", data: jpeg, mimeType: "image/jpeg" }],
			timestamp: 20,
		},
	] as AgentMessage[];
}

describe("fork: a conversation's messages without their images' bytes (messages_view, message_image)", () => {
	it("answers each image by reference, with its size, and gives the bytes for that reference", () => {
		const messages = conversation();
		const view = messagesWithImageRefs(messages);
		const text = JSON.stringify(view);
		expect(text).not.toContain(png);
		expect(text).not.toContain(jpeg);
		const [user, tool] = view.map((m) => (m as unknown as { content: Array<Record<string, unknown>> }).content);
		expect(user[0]).toEqual({ type: "text", text: "look" });
		expect(user[1]).toMatchObject({
			type: "image",
			mimeType: "image/png",
			width: 3,
			height: 2,
			ref: { message: 0, part: 1, time: 10 },
		});
		expect(tool[0]).toMatchObject({ width: 5, height: 7, ref: { message: 1, part: 0, time: 20 } });
		expect(messageImage(messages, user[1].ref)).toEqual({ data: png, mimeType: "image/png" });
		expect(messageImage(messages, tool[0].ref)).toEqual({ data: jpeg, mimeType: "image/jpeg" });
		// The source messages are left as they were.
		expect(JSON.stringify(messages)).toContain(png);
	});

	it("refuses a reference the conversation no longer holds there, rather than give another image", () => {
		const view = messagesWithImageRefs(conversation());
		const ref = (view[1] as unknown as { content: Array<{ ref: unknown }> }).content[0].ref;
		const compacted = conversation().slice(1);
		compacted.unshift({
			role: "user",
			content: [{ type: "image", data: png, mimeType: "image/png" }],
			timestamp: 99,
		} as AgentMessage);
		expect(messageImage(compacted, { message: 0, part: 1, time: 10 })).toHaveProperty("error");
		expect(messageImage(compacted, ref)).toEqual({ data: jpeg, mimeType: "image/jpeg" });
		expect(messageImage(compacted, { message: 5, part: 0, time: 20 })).toHaveProperty("error");
		expect(messageImage(compacted, "nope")).toHaveProperty("error");
	});

	it("gives a preview's images no reference, and no size for bytes it does not know", () => {
		const view = messagesWithImageRefs(conversation(), true);
		expect(JSON.stringify(view)).not.toContain('"ref"');
		expect(imageSize(Buffer.from("not an image").toString("base64"))).toBeUndefined();
	});
});
