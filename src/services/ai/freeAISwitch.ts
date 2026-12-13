/**
 * The owner's free AI switch on the Admin page (owner, 13 Dec 2026), on top of FREE_AI_ENABLED.
 * Off works like FREE_AI_ENABLED=false: the free AI's mails wait and it is not offered to anyone.
 *
 * The free AI's state is read in many plain functions (`freeAIAvailable`), so the switch is kept
 * in memory: read from the database when the server starts and written through on every change.
 * This holds because the API and the queue workers run in one process (`index.ts`).
 */
import { prisma } from '../../db/prisma';

const ROW = { id: 1 };

let switchedOff = false;

export const freeAISwitchedOff = () => switchedOff;

/** Reads the switch when the server starts; no row means on. */
export async function loadFreeAISwitch(): Promise<void> {
  const row = await prisma.freeAISwitch.findUnique({ where: ROW });
  switchedOff = row?.off ?? false;
}

/** Saves the switch first, so a restart keeps it, then uses it at once. */
export async function saveFreeAISwitch(off: boolean): Promise<void> {
  await prisma.freeAISwitch.upsert({ where: ROW, create: { ...ROW, off }, update: { off } });
  switchedOff = off;
}
