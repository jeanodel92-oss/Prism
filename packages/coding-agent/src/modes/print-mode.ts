/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import { sanitizeTerminalText } from "@earendil-works/pi-tui";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.ts";
import { flushRawStdout, waitForRawStdoutBackpressure, writeRawStdout } from "../core/output-guard.ts";
import { setSigintEndsWithExit } from "../fork/sandbox/runtime.ts";
import { killTrackedDetachedChildren } from "../utils/shell.ts";
import { toJsonEvent } from "./json-event.ts";

// fork: as RPC mode's bound on settling a turn cut by a signal.
const SHUTDOWN_TURN_MS = 1500;

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(runtimeHost: AgentSessionRuntime, options: PrintModeOptions): Promise<number> {
	const { mode, messages = [], initialMessage, initialImages } = options;
	let exitCode = 0;
	let session = runtimeHost.session;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeBackpressure: (() => void) | undefined;
	let disposed: Promise<void> | undefined;
	// fork: ctx.shutdown() from an extension (a sandbox that does not work) stops print mode.
	let shutdownRequested = false;
	const signalCleanupHandlers: Array<() => void> = [];

	// fork: one disposal, awaited by the signal handler and the normal end alike.
	const disposeRuntime = (): Promise<void> => {
		disposed ??= (async () => {
			unsubscribe?.();
			unsubscribeBackpressure?.();
			await runtimeHost.dispose();
		})();
		return disposed;
	};

	const registerSignalHandlers = (): void => {
		// fork: SIGINT stops print mode as SIGTERM does, and every signal settles the cut
		// turn (bounded) before disposing, so the session keeps the aborted command and reply.
		const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT"];
		setSigintEndsWithExit();
		let stopping = false;
		if (process.platform !== "win32") {
			signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const handler = () => {
				killTrackedDetachedChildren();
				// A second signal while the turn settles ends at once, as in RPC mode.
				if (stopping) process.exit(signal === "SIGHUP" ? 129 : signal === "SIGINT" ? 130 : 143);
				stopping = true;
				let timer: NodeJS.Timeout | undefined;
				const settled = Promise.race([
					session.abort(),
					new Promise((resolve) => {
						timer = setTimeout(resolve, SHUTDOWN_TURN_MS);
					}),
				]).finally(() => clearTimeout(timer));
				void settled.then(disposeRuntime).finally(() => {
					process.exit(signal === "SIGHUP" ? 129 : signal === "SIGINT" ? 130 : 143);
				});
			};
			process.on(signal, handler);
			signalCleanupHandlers.push(() => process.off(signal, handler));
		}
	};

	registerSignalHandlers();

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
	});

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		await session.bindExtensions({
			mode: mode === "json" ? "json" : "print",
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (newSessionOptions) => runtimeHost.newSession(newSessionOptions),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, navigateOptions) => {
					const result = await session.navigateTree(targetId, {
						summarize: navigateOptions?.summarize,
						customInstructions: navigateOptions?.customInstructions,
						replaceInstructions: navigateOptions?.replaceInstructions,
						label: navigateOptions?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, switchOptions) => {
					return runtimeHost.switchSession(sessionPath, switchOptions);
				},
				reload: async () => {
					await session.reload();
				},
			},
			shutdownHandler: () => {
				shutdownRequested = true;
			},
			onError: (err) => {
				console.error(`Extension error (${err.extensionPath}): ${err.error}`);
			},
		});

		unsubscribe?.();
		unsubscribeBackpressure?.();
		unsubscribe = session.subscribe((event) => {
			if (mode === "json") {
				writeRawStdout(`${JSON.stringify(toJsonEvent(event))}\n`);
			}
		});
		unsubscribeBackpressure =
			mode === "json"
				? session.agent.subscribe(async () => {
						await waitForRawStdoutBackpressure();
					})
				: undefined;
	};

	try {
		if (mode === "json") {
			const header = session.sessionManager.getHeader();
			if (header) {
				writeRawStdout(`${JSON.stringify(header)}\n`);
			}
		}

		await rebindSession();
		if (shutdownRequested) return 1;

		if (initialMessage) {
			await session.prompt(initialMessage, { images: initialImages });
		}

		for (const message of messages) {
			if (shutdownRequested) return 1;
			await session.prompt(message);
		}
		if (shutdownRequested) return 1;

		const lastMessage = session.state.messages[session.state.messages.length - 1];
		// fork: a reply that ended in an error fails the run in every format.
		const failedReply =
			lastMessage?.role === "assistant" &&
			((lastMessage as AssistantMessage).stopReason === "error" ||
				(lastMessage as AssistantMessage).stopReason === "aborted");
		if (failedReply) exitCode = 1;

		if (mode === "text") {
			if (lastMessage?.role === "assistant") {
				const assistantMsg = lastMessage as AssistantMessage;
				// fork: a terminal gets the reply without its controls; a pipe or a file
				// gets the exact bytes.
				const shown = (text: string, tty: boolean | undefined) => (tty ? sanitizeTerminalText(text) : text);
				if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
					console.error(
						shown(assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`, process.stderr.isTTY),
					);
				} else {
					for (const content of assistantMsg.content) {
						if (content.type === "text") {
							writeRawStdout(`${shown(content.text, process.stdout.isTTY)}\n`);
						}
					}
				}
			}
		}

		return exitCode;
	} catch (error: unknown) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		for (const cleanup of signalCleanupHandlers) {
			cleanup();
		}
		await disposeRuntime();
		await flushRawStdout();
	}
}
