/**
 * xAI (Grok API): a team's API keys and what each one spends, with a management key (XAI_MANAGEMENT_KEY). That's a
 * separate kind of key: it can't call models, and it can be limited to single endpoints and IP addresses.
 *
 * Calls it makes, and nothing else:
 *   GET  /auth/management-keys/validation        which team the management key belongs to (not if XAI_TEAM_ID is set)
 *   GET  /auth/teams/{team}/api-keys             list keys: id, name, disabled, rate limits, permissions, expiry
 *   POST /v1/billing/teams/{team}/usage          US dollars per key and model, in one-minute buckets
 *   PUT  /auth/api-keys/{id}                     {"disabled": true} to block, false to restore, with fieldMask "disabled"
 *
 * fieldMask limits the change to that one field. xAI's example of the answer to a PUT shows the key's secret in it.
 * The watcher only looks at "disabled" in that answer and drops the rest: it's never kept, logged or sent.
 *
 * Without limits of its own, a management key can also create, change, rotate and delete API keys, and manage billing.
 * This file never does any of that.
 *
 * Keys can't carry a marker, so the watcher records its blocks in its local ledger (see src/ledger.mjs).
 */
import { requestJson } from "../http.mjs";
import { blockMarker, blockOn, createLedger, ledgerRails, settleRecords, startRestore, switchOff, switchOn } from "../ledger.mjs";
import { hoursOf, pacer, serviceFor, toSeries } from "./common.mjs";

const DAY = 86_400_000;
const MINUTE = 60_000;
const KEYS_PER_PAGE = 100;
/** 5,000 keys, the most Keyll takes from one watcher. */
const MAX_KEY_PAGES = 50;
/** A usage answer that hit xAI's limit is asked for again in halves, down to this. */
const SMALLEST_RANGE = 5 * MINUTE;

/** xAI's examples show booleans as true and as "true". Leaving one out means false. */
const isTrue = (v) => v === true || v === "true";
const numberOf = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
/** "2026-12-28 10:05:00", in UTC. */
const stamp = (t) => new Date(t).toISOString().slice(0, 19).replace("T", " ");

export function createXaiProvider(config) {
  const base = config.endpoints.xai;
  const ledger = createLedger(config, "xai");
  const pace = pacer(config.requestGapMs ?? 250);
  let team = config.xaiTeamId;

  async function xai(pathname, options = {}) {
    await pace();
    return requestJson(`${base}${pathname}`, { ...options, retries: 4, headers: { Authorization: `Bearer ${config.xaiManagementKey}`, "User-Agent": "keyll-watcher" } });
  }

  async function teamId() {
    if (team) return team;
    const key = await xai("/auth/management-keys/validation");
    if (key?.scope === "SCOPE_ORGANIZATION") throw new Error("This management key is for a whole organization. Set XAI_TEAM_ID to the team the watcher should watch");
    team = key?.scopeId || key?.teamId || "";
    if (!team) throw new Error("xAI didn't say which team this management key belongs to. Set XAI_TEAM_ID");
    return team;
  }

  /** Every key, or an error. Never part of the list: a key that's missing from it counts as deleted. */
  async function listRaw() {
    const found = new Map();
    const path = `/auth/teams/${encodeURIComponent(await teamId())}/api-keys`;
    let token = "";
    for (let page = 0; page < MAX_KEY_PAGES; page++) {
      const q = new URLSearchParams({ pageSize: String(KEYS_PER_PAGE) });
      if (token) q.set("paginationToken", token);
      const data = await xai(`${path}?${q}`);
      // An empty team may leave the list out.
      const items = data?.apiKeys ?? [];
      if (!data || typeof data !== "object" || !Array.isArray(items) || items.some((k) => !k?.apiKeyId)) throw new Error("xAI's list of keys isn't readable");
      const before = found.size;
      for (const k of items) found.set(k.apiKeyId, k);
      if (!data.paginationToken || items.length < KEYS_PER_PAGE) return [...found.values()];
      if (found.size === before) throw new Error("xAI's list of keys is incomplete: the next page has no new ones");
      token = data.paginationToken;
    }
    throw new Error(`xAI's list of keys is incomplete: there are more than ${MAX_KEY_PAGES * KEYS_PER_PAGE}`);
  }

  async function listKeys() {
    const list = await listRaw();
    const st = settleRecords(ledger, new Map(list.map((k) => [k.apiKeyId, isTrue(k.disabled)])));
    const expired = (k) => k.expireTime && Date.parse(k.expireTime) <= Date.now();
    return list
      .filter((k) => !expired(k) || blockOn(st, k.apiKeyId))
      .map((k) => {
        const acls = k.aclStrings || k.acl_strings || [];
        const limits = { requestsPerSecond: numberOf(k.qps), requestsPerMinute: numberOf(k.qpm), tokensPerMinute: numberOf(k.tpm) };
        return {
          keyId: k.apiKeyId,
          uid: k.apiKeyId,
          displayName: k.name || "",
          createdAt: k.createTime || null,
          restrictions: { apiTargets: [], kind: "none", unrestricted: acls.includes("api-key:model:*") && acls.includes("api-key:endpoint:*") },
          details: { disabled: isTrue(k.disabled), allModels: acls.includes("api-key:model:*"), allEndpoints: acls.includes("api-key:endpoint:*"), ...limits, expiresAt: k.expireTime || null },
          blocked: blockMarker(st, k.apiKeyId),
        };
      });
  }

  /** Series of { group: [key, model], dataPoints } for [from, to). A cut-off answer is asked for again in halves. */
  async function usage(from, to) {
    const body = {
      analyticsRequest: {
        timeRange: { startTime: stamp(from), endTime: stamp(to), timezone: "Etc/GMT" },
        timeUnit: "TIME_UNIT_MINUTE",
        values: [{ name: "usd", aggregation: "AGGREGATION_SUM" }],
        groupBy: ["api_key_id", "description"],
        filters: [],
      },
    };
    const data = await xai(`/v1/billing/teams/${encodeURIComponent(await teamId())}/usage`, { method: "POST", body, timeoutMs: 30_000 });
    if (isTrue(data?.limitReached)) {
      if (to - from <= SMALLEST_RANGE) throw new Error("xAI's usage report is cut off even for five minutes, so the numbers would be incomplete");
      const middle = from + Math.ceil((to - from) / 2 / MINUTE) * MINUTE;
      return [...(await usage(from, middle)), ...(await usage(middle, to))];
    }
    // No usage may leave the list out. Anything else without one isn't a usage report.
    const series = data?.timeSeries ?? (data && typeof data === "object" && Object.keys(data).every((k) => k === "limitReached") ? [] : null);
    if (!Array.isArray(series)) throw new Error("xAI's usage report isn't readable");
    return series;
  }

  /** One-minute buckets for [from, to), a day at a time: cells of [key, model, minute, US cents]. */
  async function minuteCells(from, to) {
    const cells = new Map();
    for (let start = from; start < to; start += DAY) {
      const end = Math.min(start + DAY, to);
      for (const { group, dataPoints } of await usage(start, end)) {
        const [key, model] = group || [];
        // Usage without a key is the console's own.
        if (!key) continue;
        const service = serviceFor(model);
        for (const p of dataPoints || []) {
          const minute = Math.floor(Date.parse(p.timestamp) / MINUTE) * MINUTE;
          const cents = Number(p.values?.[0]) * 100;
          if (!(cents > 0) || !(minute >= start) || minute >= end) continue;
          const id = `${key}|${service}|${minute}`;
          const cell = cells.get(id) || [key, service, minute, 0];
          cell[3] = Math.round((cell[3] + cents) * 1e6) / 1e6;
          cells.set(id, cell);
        }
      }
    }
    return cells;
  }

  async function read(requests, keys) {
    const out = { errors: [] };
    if (requests.minutes) {
      const cells = await minuteCells(Date.parse(requests.minutes.from), Date.parse(requests.minutes.to));
      out.minutes = { ...requests.minutes, keys: keys.map((k) => k.uid), series: toSeries(cells, (c) => [c[2] / 1000, c[3], 0]) };
    }
    if (requests.hourly) {
      try {
        const cells = await minuteCells(Date.parse(requests.hourly.from), Date.parse(requests.hourly.to));
        out.hourly = { ...requests.hourly, series: toSeries(hoursOf(cells), (c) => [c[2] / 1000, c[3], c[4], 0]) };
      } catch (error) {
        // Without the history the current minutes still count. Keyll asks for the history again later.
        out.errors.push(`Couldn't read the usage history: ${error.message}`);
      }
    }
    return out;
  }

  const findKey = async (uid) => (await listRaw()).find((k) => k.apiKeyId === uid);
  const isOff = async (uid) => {
    const found = await findKey(uid);
    return found ? isTrue(found.disabled) : null;
  };
  /** Changes one field. True if the answer shows it. The answer can hold the secret, so it stays in here. */
  async function setDisabled(uid, disabled) {
    const answer = await xai(`/auth/api-keys/${encodeURIComponent(uid)}`, { method: "PUT", body: { apiKey: { disabled }, fieldMask: "disabled" } });
    return answer?.apiKeyId === uid && answer.disabled !== undefined && isTrue(answer.disabled) === disabled;
  }

  async function block(key, { incidentId, commandId, now = new Date() }) {
    const current = await findKey(key.uid);
    if (!current) throw new Error("The key no longer exists");
    const mine = blockOn(ledger.load(), key.uid);
    // A record on a key that works again is from a block that didn't last. A new block replaces it.
    if (mine && isTrue(current.disabled)) return { alreadyBlocked: true, incidentId: mine.incidentId };
    if (isTrue(current.disabled)) throw new Error("The key is already disabled");
    const { note } = await switchOff({ ledger, uid: key.uid, entry: { incidentId, commandId, before: { disabled: false } }, now, change: () => setDisabled(key.uid, true), isOff: () => isOff(key.uid), waitMs: config.lookAgainMs });
    return { blockedAt: now.toISOString(), method: "disabled", note };
  }

  /** Enabled again, only for a key this watcher disabled for this incident. A key you disabled stays disabled. */
  async function restore(key, { incidentId, now = new Date() }) {
    const current = await findKey(key.uid);
    if (!current) return { ok: false, reason: "key-missing" };
    const done = startRestore({ ledger, uid: key.uid, incidentId, off: isTrue(current.disabled), now });
    if (done) return done;
    if (current.expireTime && Date.parse(current.expireTime) <= now.getTime()) return { ok: false, reason: "key-expired" };
    return switchOn({ ledger, uid: key.uid, now, change: () => setDisabled(key.uid, false), isOff: () => isOff(key.uid), waitMs: config.lookAgainMs });
  }

  return {
    id: "xai",
    unit: "cents",
    capabilities: { block: "disabled", restore: true },
    scopeId: async () => config.scopeLabel || "xai",
    listKeys,
    read,
    block,
    restore,
    // The management key isn't in the list of API keys.
    isSelf: () => false,
    ...ledgerRails(ledger),
  };
}
