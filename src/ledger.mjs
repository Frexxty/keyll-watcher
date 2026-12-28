/**
 * The watcher's local record of its own blocks, for providers whose keys can't carry a marker (Anthropic,
 * Amazon Bedrock, OpenAI, OpenRouter, ElevenLabs, Resend, xAI). Google Cloud keys carry the same record in their own
 * annotations instead.
 *
 * It holds, per key the watcher blocked: the incident and command that blocked it, when, and what a restore
 * needs (for OpenAI, the key's permissions before the block, which never leave your environment). It also holds
 * the time of each recent block, for the blocks-per-hour rail, and the highest command sequence number run, so
 * a replayed command is refused. Never a key string. KEYLL_STATE_DIR/<provider>-ledger.json, mode 600.
 */
import fs from "node:fs";
import path from "node:path";
import { HttpError } from "./http.mjs";

const HOUR = 3_600_000;

export function createLedger(config, name) {
  const file = path.join(config.stateDir, `${name}-ledger.json`);
  const empty = () => ({ v: 2, seq: 0, blocks: {}, recent: [] });
  return {
    file,
    load() {
      try {
        return { ...empty(), ...JSON.parse(fs.readFileSync(file, "utf8")) };
      } catch {
        return empty();
      }
    },
    save(st) {
      fs.mkdirSync(config.stateDir, { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 });
      fs.renameSync(tmp, file);
    },
  };
}

export const blocksInLastHour = (st, now = Date.now()) => st.recent.filter((at) => now - Date.parse(at) < HOUR).length;

export function recordBlock(st, uid, entry, now = new Date()) {
  st.blocks[uid] = { ...entry, blockedAt: now.toISOString() };
  st.recent = [...st.recent.filter((at) => now.getTime() - Date.parse(at) < HOUR), now.toISOString()];
}

/**
 * This watcher's block of a key, if there is one that a restore may undo. `over` marks one that doesn't hold any more: the
 * key was seen working long after it, so whoever switched the key off since then wasn't this watcher.
 */
export const blockOn = (st, uid) => (st.blocks[uid] && !st.blocks[uid].over ? st.blocks[uid] : null);

/** The marker the heartbeat reports for a key this watcher blocked. */
export const blockMarker = (st, uid) => (blockOn(st, uid) ? { incidentId: st.blocks[uid].incidentId, blockedAt: st.blocks[uid].blockedAt } : null);

/** How long after a block a list may still show the old state. */
export const SETTLE_MS = 10 * 60_000;

/**
 * Holds the records against a fresh list of keys. `states` says for each listed key whether it's off.
 *   off   a block nobody was sure about did go through
 *   on    after ten minutes the record is over: the block never happened, or someone undid it by hand. From then on a
 *         restore can't switch the key on, because if it's off again later, that was somebody else.
 */
export function settleRecords(ledger, states, now = Date.now()) {
  const st = ledger.load();
  let changed = false;
  for (const [uid, off] of states) {
    const b = blockOn(st, uid);
    if (!b) continue;
    if (off && b.unsure) {
      delete b.unsure;
      changed = true;
    } else if (!off && now - Date.parse(b.blockedAt) > SETTLE_MS) {
      b.over = true;
      changed = true;
    }
  }
  if (changed) ledger.save(st);
  return st;
}

/** The provider refused the change, on every try. Nothing happened, whatever the key looks like now. */
export const refused = (error) => error instanceof HttpError && !error.maybeApplied;

/** Said when nobody knows whether a key is off. Keyll's servers look for these words, so don't change them. */
export const UNSURE = "The watcher isn't sure if the key is off";

/**
 * Looks at a key after a change whose answer got lost or doesn't fit. A provider can take a moment to show a change, so
 * it looks up to three times. True: as wanted. False: still the old state. Null: can't tell.
 * @param {() => Promise<boolean | null>} look
 */
export async function lookAgain(look, { waitMs = 2000 } = {}) {
  let seen = null;
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, waitMs));
    try {
      seen = await look();
    } catch {
      // requestJson has tried several times already.
      return null;
    }
    if (seen === true) return true;
  }
  return seen;
}

/**
 * Switches a key off and keeps its record true, whatever happens to the provider's answer. Only call it for a key that was
 * just read as working: then a key that's off afterwards was switched off by this change.
 *
 *   change()  sends the change. Returns true if the answer itself shows the key off
 *   isOff()   reads the key: true, false, or null if that can't be told
 *
 * The record is written first, so a watcher that stops halfway still knows the block is its own. Then:
 *   refused                           the record goes, and the error is reported
 *   no clear answer, the key is off   the record stays, and the block is reported as done
 *   no clear answer, still on         the record goes, and the error is reported
 *   can't tell, or accepted but not visible yet   the record stays, marked as unsure, and the error says so
 */
export async function switchOff({ ledger, uid, entry, now = new Date(), change, isOff, waitMs, notYet = "Key update returned, but the key isn't shown as off yet" }) {
  const st = ledger.load();
  recordBlock(st, uid, entry, now);
  ledger.save(st);
  const forget = () => {
    const fresh = ledger.load();
    delete fresh.blocks[uid];
    const mine = fresh.recent.lastIndexOf(now.toISOString());
    if (mine >= 0) fresh.recent.splice(mine, 1);
    ledger.save(fresh);
  };
  let failure = null;
  try {
    if (await change()) return {};
  } catch (error) {
    failure = error;
    if (refused(error)) {
      forget();
      throw error;
    }
  }
  const off = await lookAgain(isOff, { waitMs });
  if (off) return failure ? { note: "answer-lost" } : {};
  if (failure && off === false) {
    forget();
    throw failure;
  }
  const fresh = ledger.load();
  fresh.blocks[uid].unsure = true;
  ledger.save(fresh);
  const said = failure ? failure.message.slice(0, 600) : off === null ? "Key update returned, but the watcher couldn't read the key afterwards" : notYet;
  throw new Error(`${said}. ${UNSURE}`);
}

/**
 * The start of every restore. A result means that there's nothing to switch on:
 *   the key isn't blocked by this incident; or it works already, and the record can go; or the record is over and the key is
 *   off, so somebody else switched it off after this block had ended.
 */
export function startRestore({ ledger, uid, incidentId, off, now = new Date() }) {
  const st = ledger.load();
  const b = st.blocks[uid];
  if (!b || b.incidentId !== incidentId) return { ok: false, reason: "not-blocked-by-this-incident" };
  if (off && b.over) return { ok: false, reason: "switched-off-since", error: "This key worked again after Keyll's block, and somebody has switched it off since. The watcher left it off. Switch it on at the provider if you want it back." };
  if (off) return null;
  forgetBlock(ledger, uid);
  return { ok: true, restoredAt: now.toISOString(), note: "changed-outside-keyll" };
}

export function forgetBlock(ledger, uid) {
  const st = ledger.load();
  delete st.blocks[uid];
  ledger.save(st);
}

/** Switches a key on again. If the answer got lost, the key itself says whether it worked. The record goes only then. */
export async function switchOn({ ledger, uid, now = new Date(), change, isOff, waitMs }) {
  let failure = null;
  let on = false;
  try {
    on = await change();
  } catch (error) {
    if (refused(error)) throw error;
    failure = error;
  }
  const isOn = async () => {
    const off = await isOff();
    return off === null ? null : !off;
  };
  if (!on && (await lookAgain(isOn, { waitMs })) !== true) throw failure || new Error("Key update returned, but the key is still disabled");
  forgetBlock(ledger, uid);
  return { ok: true, restoredAt: now.toISOString() };
}

/** Replay protection and the blocks-per-hour rail, from the ledger. One sequence counter per watcher. */
export function ledgerRails(ledger) {
  return {
    blocksLastHour: async () => blocksInLastHour(ledger.load()),
    lastSeq: async () => ledger.load().seq || 0,
    consumeSeq: async (_key, seq) => {
      const st = ledger.load();
      if (seq > (st.seq || 0)) {
        st.seq = seq;
        ledger.save(st);
      }
    },
  };
}
