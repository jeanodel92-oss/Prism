// A sub-agent's full transcript (fork.11, maintainer's plan of 2026-11-08: "subagents (quand y'en a, transcript complet)").
// The engine reads the agent's own session (agent_transcript): its task, replies, thinking and tool calls with their
// output, in order. A running agent's transcript is read again on demand; Stop ends it, after a second click.

import { Panel } from "./components.js";
import { clear, h } from "./dom.js";
import { t } from "./i18n.js";
import { renderMarkdown } from "./markdown.js";

// A call's target on its line, as in the conversation's tool cards: its first text argument (a path, a command).
function target(args) {
	try {
		const value = Object.values(JSON.parse(args ?? "{}")).find((item) => typeof item === "string");
		if (value) return value.split("\n")[0];
	} catch {
		// Cut by the engine: the line shows none.
	}
	return "";
}

function entryNode(entry) {
	if (entry.kind === "user") return h("div", { class: "agent-entry user" }, h("p", { class: "panel-text", text: entry.text }));
	if (entry.kind === "assistant") return h("div", { class: "agent-entry assistant markdown" }, renderMarkdown(entry.text, { final: true }));
	if (entry.kind === "thinking")
		return h("details", { class: "check agent-entry thinking" }, h("summary", {}, h("span", { class: "check-name", text: t("agentThinking") })), h("pre", { class: "ctx-text", text: entry.text }));
	if (entry.kind === "tool")
		return h(
			"details",
			{ class: "check agent-entry tool", dataset: { state: entry.error ? "error" : entry.output === undefined ? "called" : "success" } },
			h("summary", {}, h("span", { class: "check-name", text: entry.name }), h("span", { class: "check-observed", text: target(entry.args) })),
			h("pre", { class: "ctx-text", text: entry.args }),
			entry.output !== undefined && h("pre", { class: "ctx-text agent-output", text: entry.output }),
		);
	return h("p", { class: "panel-text muted agent-entry note", text: entry.text });
}

/**
 * `run`: a row of agents_get's `runs`. `follow(listener)`, when given, calls `listener` with each newer list of runs
 * and returns what stops it. Resolves when the panel closes.
 */
export async function agentTranscriptScreen(view, run, follow) {
	const panel = new Panel({ title: t("agentTranscriptTitle", run.agent, run.id), kind: "report agent-transcript" });
	const body = h("div", { class: "agent-transcript" });
	const load = async () => {
		const data = await view.engine.request({ type: "agent_transcript", session: run.session });
		clear(body);
		if (data.entries.length === 0) body.append(h("p", { class: "panel-text muted", text: t("agentTranscriptEmpty") }));
		for (const entry of data.entries) body.append(entryNode(entry));
	};
	// The row clicked can still say running a moment after the agent answered (the list catches up after the answer's
	// message), and an agent can finish while its transcript is open: its state is read again when the panel opens and
	// followed while it is open, so a finished agent's transcript leaves running mode and offers its message field.
	let current = run;
	let shown = false;
	const latest = (runs) => runs?.find((item) => item.id === run.id);
	const finished = (next) => {
		if (!next || current.state !== "running" || next.state === "running") return;
		current = next;
		if (!shown) return;
		draw();
		load().catch((error) => view.app.toast(String(error?.message ?? error), "error"));
	};
	const unfollow = follow?.((runs) => finished(latest(runs)));
	try {
		finished(latest((await view.engine.request({ type: "agents_get" })).runs));
	} catch {
		// The module went off meanwhile: the row as it was clicked.
	}
	const draw = () => {
		const actions = [];
		if (current.state === "running") {
			actions.push(
				h("button", {
					type: "button",
					dataset: { action: "refresh" },
					text: t("agentTranscriptRefresh"),
					onclick: () => load().catch((error) => view.app.toast(String(error?.message ?? error), "error")),
				}),
			);
			let sure = false;
			const stop = h("button", {
				type: "button",
				dataset: { action: "stop" },
				text: t("agentsStop"),
				onclick: async () => {
					if (!sure) {
						sure = true;
						stop.textContent = t("agentTranscriptStopSure");
						return;
					}
					stop.disabled = true;
					try {
						await view.engine.request({ type: "agents_stop", run: run.id });
						panel.done?.();
					} catch (error) {
						view.app.toast(String(error?.message ?? error), "error");
					}
				},
			});
			actions.push(stop);
		}
		// a finished agent continues with a message, keeping its context; its answer comes
		// as a message in the conversation, without starting a turn.
		let reply;
		if (current.state !== "running" && run.session) {
			const message = h("textarea", { class: "field", name: "message", rows: "3", "aria-label": t("agentMessageLabel", run.agent), placeholder: t("agentMessageLabel", run.agent) });
			const send = h("button", {
				type: "button",
				class: "primary",
				dataset: { action: "message" },
				text: t("agentMessageSend"),
				onclick: async () => {
					send.disabled = true;
					try {
						const data = await view.engine.request({ type: "agents_resume", session: run.session, message: message.value });
						view.app.toast(t("agentContinues", run.agent, data.started));
						panel.done?.();
					} catch (error) {
						view.app.toast(String(error?.message ?? error), "error");
					} finally {
						send.disabled = false;
					}
				},
			});
			reply = h("label", { class: "field-row agent-message" }, h("span", { text: t("agentMessage") }), message);
			actions.push(send);
		}
		panel.setBody(body, reply);
		if (actions.length || panel.actions.childElementCount) panel.setActions(...actions);
	};
	try {
		await load();
		draw();
		shown = true;
		await view.showPanel("agent-transcript", panel);
	} finally {
		unfollow?.();
	}
}
