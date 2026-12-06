/**
 * fork: a settings save waits, without blocking, while another session holds settings.json's lock.
 *
 * The save itself takes the lock synchronously and gives up after 10 tries 20 ms apart. Another session saving several
 * settings in a row (each write replaced whole and synced to disk) can hold it longer: every save of this session then
 * failed, its fields waited for a next save that may never come, and the setting was lost without a word (measured with
 * writes slowed to 250 ms: 12 saves out of 12 refused, the setting missing). The wait below lets the event loop run, as
 * lockForkFile does, and gives up after about as long; the save then reports its error as before.
 */

import { setTimeout as pause } from "node:timers/promises";

const WAIT_MS = 5_000;
const STEP_MS = 10;

const lockBusy = (error: unknown) =>
	typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ELOCKED";

/** Runs `write`, again while the lock stays busy; `locked` says, without waiting, whether another holder has it. */
export async function writeWhenUnlocked(write: () => void, locked: () => boolean): Promise<void> {
	const deadline = Date.now() + WAIT_MS;
	for (;;) {
		while (Date.now() < deadline && locked()) await pause(STEP_MS);
		try {
			write();
			return;
		} catch (error) {
			if (!lockBusy(error) || Date.now() >= deadline) throw error;
		}
	}
}
