/**
 * ElevenLabs: service account API keys and credits per key, with an API key made for the watcher
 * (ELEVENLABS_ADMIN_KEY) that has two permissions: workspace_analytics_full_read and service_account_write.
 *
 * Calls it makes, and nothing else:
 *   GET   /v1/service-accounts                                     service accounts with their keys, no secrets
 *   POST  /v1/workspace/analytics/query/usage-by-product-over-time credits per key and product, by day and by minute
 *   PATCH /v1/service-accounts/{account}/api-keys/{key}            {"is_enabled": false} to block, true to restore
 *
 * The PATCH also carries the key's own name, unchanged, because the documentation doesn't say what leaving it out does.
 *
 * ElevenLabs has two kinds of key. Service account keys are listed and can be switched off and on. Personal keys
 * aren't listed anywhere in the API: they only show up in the usage report, as a hash. The watcher reports those
 * under that hash, for alerts only, and never tries to change them. Service accounts need a multi-seat plan, so on
 * other plans every key is one of those.
 *
 * service_account_write also lets its holder create and delete service account keys. This file never does.
 *
 * Keys can't carry a marker, so the watcher records its blocks in its local ledger (see src/ledger.mjs). The ledger
 * also remembers which hashes it has seen, so a deleted key isn't mistaken for a personal one.
 */
import { HttpError, requestJson } from "../http.mjs";
import { blockMarker, blockOn, createLedger, ledgerRails, settleRecords, startRestore, switchOff, switchOn } from "../ledger.mjs";
import { hoursOf, pacer, serviceFor, toSeries } from "./common.mjs";

const DAY = 86_400_000;
const MINUTE = 60_000;
/** A key without a listing stays on the list for this long after its last use. */
const SEEN_DAYS = 30;
const USAGE = "/v1/workspace/analytics/query/usage-by-product-over-time";
const KEY_COLUMN = "hashed_xi_api_key";

const denied = (error) => error instanceof HttpError && (error.status === 401 || error.status === 403);
const isoOf = (unix) => (Number.isFinite(unix) ? new Date(unix * 1000).toISOString() : null);

/** A bucket's time: milliseconds, seconds, or a date that's in UTC unless it says otherwise. */
export function bucketTime(value) {
  if (typeof value === "number") return value > 1e11 ? value : value * 1000;
  const text = String(value ?? "").trim().replace(" ", "T");
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(text) || !text.includes("T") ? text : `${text}Z`);
}

/**
 * Rows of [hash, product, time, credits]. The answer is a table whose column names ElevenLabs doesn't document, so the
 * time and the credits are found by their type and unit. A table without them is an error, never "no usage".
 */
export function usageRows(data) {
  if (!Array.isArray(data?.rows)) throw new Error("ElevenLabs' usage report has no rows");
  if (!data.rows.length) return [];
  const columns = data.columns || [];
  const at = {
    key: columns.indexOf(KEY_COLUMN),
    product: columns.indexOf("product_type"),
    time: (data.column_types || []).indexOf("DateTime"),
    credits: (data.column_units || []).indexOf("credits"),
  };
  if (at.key < 0 || at.time < 0 || at.credits < 0) throw new Error(`ElevenLabs' usage report has other columns than expected: ${columns.join(", ").slice(0, 200)}`);
  // Usage on the website has no key.
  return data.rows
    .map((r) => [r[at.key], at.product < 0 ? "" : r[at.product], bucketTime(r[at.time]), Number(r[at.credits])])
    .filter(([key, , time, credits]) => key && Number.isFinite(time) && credits > 0);
}

/** The ID of a key that only the usage report knows. */
const unlistedId = (hash) => `unlisted-${String(hash).replace(/[^\w.-]/g, "").slice(0, 64)}`;

/** Does the redacted hint ("sk_1...9f2c", or just the end) belong to this key? */
export function hintMatches(hint, secret) {
  const end = /([0-9A-Za-z]{4,})$/.exec(String(hint || ""))?.[1];
  return !!end && !!secret && secret.endsWith(end);
}

export function createElevenLabsProvider(config) {
  const base = config.endpoints.elevenlabs;
  const ledger = createLedger(config, "elevenlabs");
  const pace = pacer(config.requestGapMs ?? 250);
  /** False once ElevenLabs refuses the list of service accounts: no plan for them, or no permission. */
  let serviceAccess = true;
  /** Hash to uid, from the last list. */
  let uids = new Map();

  async function elevenlabs(pathname, options = {}) {
    await pace();
    return requestJson(`${base}${pathname}`, { ...options, retries: 4, headers: { "xi-api-key": config.elevenlabsAdminKey, "User-Agent": "keyll-watcher" } });
  }

  /** Every service account key, with its account. */
  async function serviceKeys() {
    const accounts = (await elevenlabs("/v1/service-accounts"))?.["service-accounts"];
    if (!Array.isArray(accounts) || accounts.some((a) => !Array.isArray(a?.["api-keys"]))) throw new Error("ElevenLabs' list of service accounts isn't readable");
    return accounts.flatMap((a) => a["api-keys"].map((k) => ({ ...k, account: a.service_account_user_id, accountName: a.name || "" })));
  }

  async function usage(from, to, seconds, groupBy) {
    const body = { start_time: from, end_time: to, interval_seconds: seconds, group_by: groupBy };
    return usageRows(await elevenlabs(USAGE, { method: "POST", body, timeoutMs: 30_000 }));
  }

  /** Remembers which hashes belong to which service account keys, and when the others were last used. */
  function remember(listed, used) {
    const st = ledger.load();
    const before = JSON.stringify([st.serviceKeys, st.unlisted]);
    st.serviceKeys = { ...st.serviceKeys, ...Object.fromEntries(listed.map((k) => [k.hashed_xi_api_key, k.key_id])) };
    st.unlisted = { ...st.unlisted };
    for (const [hash, , time] of used) if (!st.serviceKeys[hash]) st.unlisted[hash] = Math.max(st.unlisted[hash] || 0, time);
    for (const [hash, time] of Object.entries(st.unlisted)) if (st.serviceKeys[hash] || time < Date.now() - (SEEN_DAYS + 1) * DAY) delete st.unlisted[hash];
    if (JSON.stringify([st.serviceKeys, st.unlisted]) !== before) ledger.save(st);
    return st;
  }

  async function listKeys() {
    const known = ledger.load();
    let listed = [];
    let refused = null;
    try {
      listed = await serviceKeys();
      serviceAccess = true;
    } catch (error) {
      // Refused after it worked before: the keys still exist, so an answer without them would be wrong.
      if (!denied(error) || Object.keys(known.serviceKeys || {}).length) throw error;
      refused = error;
      serviceAccess = false;
    }
    let used = [];
    try {
      used = await usage(Date.now() - SEEN_DAYS * DAY, Date.now(), 86_400, [KEY_COLUMN]);
    } catch (error) {
      // read() reports it. The list still has every key seen before, but without either source there is no list.
      if (refused) throw refused;
    }
    remember(listed, used);
    const st = settleRecords(ledger, new Map(listed.map((k) => [k.key_id, !!k.is_disabled])));
    uids = new Map(listed.map((k) => [k.hashed_xi_api_key, k.key_id]));
    const keys = listed.map((k) => ({
      keyId: k.key_id,
      uid: k.key_id,
      displayName: k.name || "",
      createdAt: isoOf(k.created_at_unix),
      restrictions: { apiTargets: [], kind: k.allowed_ips?.length ? "server" : "none", unrestricted: k.character_limit == null && !k.allowed_ips?.length },
      details: {
        owner: "service-account",
        projectName: k.accountName,
        disabled: !!k.is_disabled,
        disableReason: k.disable_reason || null,
        creditLimit: k.character_limit ?? null,
        creditsUsed: k.character_count ?? null,
        expiresAt: isoOf(k.expires_at_unix),
      },
      blocked: blockMarker(st, k.key_id),
      self: hintMatches(k.hint, config.elevenlabsAdminKey),
    }));
    for (const [hash, time] of Object.entries(st.unlisted)) {
      const uid = unlistedId(hash);
      uids.set(hash, uid);
      keys.push({
        keyId: uid,
        uid,
        displayName: `${serviceAccess ? "Personal key" : "Key"} ${uid.slice(9, 17)}`,
        createdAt: null,
        restrictions: { apiTargets: [], kind: "none", unrestricted: false },
        details: { alertOnly: true, lastUsedOn: new Date(time).toISOString().slice(0, 10) },
        blocked: null,
      });
    }
    return keys;
  }

  /** One-minute buckets for [from, to), a day at a time: cells of [key, product, minute, credits]. */
  async function minuteCells(from, to) {
    const cells = new Map();
    for (let start = from; start < to; start += DAY) {
      const end = Math.min(start + DAY, to);
      for (const [hash, product, time, credits] of await usage(start, end, 60, [KEY_COLUMN, "product_type"])) {
        const uid = uids.get(hash);
        const minute = Math.floor(time / MINUTE) * MINUTE;
        // Outside the range asked for, or a key that was deleted since.
        if (!uid || minute < start || minute >= end) continue;
        const service = serviceFor(product || "credits");
        const id = `${uid}|${service}|${minute}`;
        const cell = cells.get(id) || [uid, service, minute, 0];
        cell[3] += credits;
        cells.set(id, cell);
      }
    }
    return cells;
  }

  async function read(requests, keys) {
    const out = { errors: [] };
    const problem = (error) =>
      `Couldn't read usage: ${error.message}${error instanceof HttpError && error.status >= 400 && error.status < 500 && !denied(error) ? ". ElevenLabs has no usage per minute for workspaces that are billed by cost instead of credits" : ""}`;
    if (requests.minutes) {
      try {
        const cells = await minuteCells(Date.parse(requests.minutes.from), Date.parse(requests.minutes.to));
        out.minutes = { ...requests.minutes, keys: keys.map((k) => k.uid), series: toSeries(cells, (c) => [c[2] / 1000, c[3], 0]) };
      } catch (error) {
        return { errors: [problem(error)] };
      }
    }
    if (requests.hourly) {
      try {
        const cells = await minuteCells(Date.parse(requests.hourly.from), Date.parse(requests.hourly.to));
        out.hourly = { ...requests.hourly, series: toSeries(hoursOf(cells), (c) => [c[2] / 1000, c[3], c[4], 0]) };
      } catch (error) {
        // Without the history the current minutes still count. Keyll asks for the history again later.
        out.errors.push(problem(error));
      }
    }
    return out;
  }

  const findKey = async (uid) => (await serviceKeys()).find((k) => k.key_id === uid);
  const setEnabled = (raw, enabled) =>
    elevenlabs(`/v1/service-accounts/${encodeURIComponent(raw.account)}/api-keys/${encodeURIComponent(raw.key_id)}`, { method: "PATCH", body: { is_enabled: enabled, name: raw.name } });

  const isOff = async (uid) => {
    const found = await findKey(uid);
    return found ? !!found.is_disabled : null;
  };

  async function block(key, { incidentId, commandId, now = new Date() }) {
    if (key.details?.alertOnly) return { refused: "alert-only-key" };
    const current = await findKey(key.uid);
    if (!current) throw new Error("The key no longer exists");
    const mine = blockOn(ledger.load(), key.uid);
    // A record on a key that works again is from a block that didn't last. A new block replaces it.
    if (mine && current.is_disabled) return { alreadyBlocked: true, incidentId: mine.incidentId };
    if (hintMatches(current.hint, config.elevenlabsAdminKey)) return { refused: "watcher-key" };
    if (current.is_disabled) throw new Error("The key is already disabled");
    const { note } = await switchOff({
      ledger,
      uid: key.uid,
      entry: { incidentId, commandId, before: { enabled: true, name: current.name } },
      now,
      // The answer to the change has no documented content, so the key is read again every time.
      change: async () => void (await setEnabled(current, false)),
      isOff: () => isOff(key.uid),
      waitMs: config.lookAgainMs,
    });
    return { blockedAt: now.toISOString(), method: "disabled", note };
  }

  /** Enabled again, only for a key this watcher disabled for this incident, and not if ElevenLabs disabled it too. */
  async function restore(key, { incidentId, now = new Date() }) {
    const current = await findKey(key.uid);
    if (!current) return { ok: false, reason: "key-missing" };
    const done = startRestore({ ledger, uid: key.uid, incidentId, off: !!current.is_disabled, now });
    if (done) return done;
    if (current.disable_reason)
      return { ok: false, reason: "disabled-by-provider", error: `ElevenLabs has its own reason for keeping this key off (${current.disable_reason}), so the watcher left it off. Create a new key for the app that used it.` };
    return switchOn({ ledger, uid: key.uid, now, change: async () => void (await setEnabled(current, true)), isOff: () => isOff(key.uid), waitMs: config.lookAgainMs });
  }

  return {
    id: "elevenlabs",
    unit: "credits",
    get capabilities() {
      return { block: serviceAccess ? "disabled" : "none", restore: true };
    },
    scopeId: async () => config.scopeLabel || "elevenlabs",
    listKeys,
    read,
    block,
    restore,
    isSelf: (key) => !!key.self,
    ...ledgerRails(ledger),
  };
}
