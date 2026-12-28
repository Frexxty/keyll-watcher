/**
 * Amazon Bedrock: long-term API keys and the tokens each IAM user or role uses, with an access key of an IAM user made
 * for the watcher (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY) and the regions to watch (BEDROCK_REGIONS).
 *
 * Calls it makes, and nothing else:
 *   IAM              ListServiceSpecificCredentials         long-term Bedrock keys: ID, user, status, expiry
 *                    UpdateServiceSpecificCredential        Inactive to block, Active to restore
 *   Bedrock          GetModelInvocationLoggingConfiguration which log group a region writes its calls to
 *   CloudWatch Logs  StartQuery, GetQueryResults            tokens per caller, model and minute from that log group
 *
 * AWS counts usage per caller, not per key. So what Keyll sees as a "key" here is an IAM user or role:
 *   - A user with long-term Bedrock keys can be blocked: the watcher sets that user's active keys to Inactive and
 *     remembers which ones, and a restore sets exactly those back to Active. The user's other credentials keep working.
 *   - Any other caller (a role, or a user without such a key) only gets alerts.
 *
 * The log group also holds prompts and answers, if you log them, and logs:StartQuery could read those. The queries
 * below only ask for sums, so CloudWatch sends back numbers, callers and model names, never the text.
 *
 * What it can't see: calls to the bedrock-mantle endpoint, which AWS doesn't write to this log, and regions that aren't in
 * BEDROCK_REGIONS or have logging off. It reports the last one on every run.
 *
 * Keys can't carry a marker, so the watcher records its blocks in its local ledger (see src/ledger.mjs), and also the
 * callers it has seen.
 */
import { requestJson } from "../http.mjs";
import { SETTLE_MS, UNSURE, blockMarker, blockOn, createLedger, forgetBlock, ledgerRails, lookAgain, recordBlock, refused, startRestore } from "../ledger.mjs";
import { signedHeaders } from "./aws-auth.mjs";
import { hoursOf, pacer, serviceFor, toSeries } from "./common.mjs";

const DAY = 86_400_000;
const MINUTE = 60_000;
const SERVICE = "bedrock.amazonaws.com";
const SEEN_DAYS = 30;
/** The most rows CloudWatch gives back for one query. A full answer may be cut off, so it's asked for again in halves. */
const MAX_ROWS = 10_000;
const SMALLEST_RANGE = MINUTE;
const QUERY_TIMEOUT_MS = 45_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = (xml, name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? null;

/** Who called, from an ARN: "user.NAME", "role.NAME" without the session, "root", or null for anything else. */
export function callerOf(arn) {
  const [, , service, , , ...rest] = String(arn || "").split(":");
  const parts = rest.join(":").split("/");
  if (service === "iam" && parts[0] === "user" && parts.length > 1) return `user.${parts.at(-1)}`;
  if (service === "sts" && parts[0] === "assumed-role" && parts.length > 1) return `role.${parts[1]}`;
  if (service === "iam" && parts[0] === "root") return "root";
  return null;
}

/** A model ID without the ARN around it. */
const modelOf = (id) => serviceFor(String(id || "").split("/").at(-1));

export function createBedrockProvider(config) {
  const { regions, credentials } = config.aws;
  const emulator = config.endpoints.aws;
  const ledger = createLedger(config, "bedrock");
  const pace = pacer(config.requestGapMs ?? 120);

  /** One signed call. IAM has one endpoint for all regions, signed for us-east-1. */
  async function aws(service, region, { method = "POST", path = "/", headers = {}, body }) {
    await pace();
    const host = service === "iam" ? "iam.amazonaws.com" : `${service}.${region}.amazonaws.com`;
    const url = emulator ? `${emulator}/${host}${path}` : `https://${host}${path}`;
    return requestJson(url, { method, body, retries: 3, timeoutMs: 20_000, headers: { "User-Agent": "keyll-watcher", ...signedHeaders({ method, url, service, region, headers, body }, credentials) } });
  }

  const iam = (action, params) =>
    aws("iam", "us-east-1", { headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" }, body: new URLSearchParams({ Action: action, Version: "2010-05-08", ...params }).toString() });
  const logs = (region, action, params) =>
    aws("logs", region, { headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": `Logs_20140328.${action}` }, body: JSON.stringify(params) });

  /** Every long-term Bedrock key in the account, or an error. Never part of the list. */
  async function bedrockKeys() {
    const found = new Map();
    let marker = "";
    for (let page = 0; page < 50; page++) {
      const xml = await iam("ListServiceSpecificCredentials", { AllUsers: "true", ServiceName: SERVICE, MaxItems: "1000", ...(marker && { Marker: marker }) });
      if (typeof xml !== "string" || !xml.includes("<ListServiceSpecificCredentialsResult")) throw new Error("AWS' list of Bedrock keys isn't readable");
      for (const [, m] of xml.matchAll(/<member>([\s\S]*?)<\/member>/g)) {
        const key = { id: tag(m, "ServiceSpecificCredentialId"), user: tag(m, "UserName"), status: tag(m, "Status"), created: tag(m, "CreateDate"), expires: tag(m, "ExpirationDate"), service: tag(m, "ServiceName") };
        if (!key.id || !key.user || !key.status) throw new Error("AWS' list of Bedrock keys isn't readable");
        if (key.service === SERVICE) found.set(key.id, key);
      }
      if (tag(xml, "IsTruncated") !== "true") return [...found.values()];
      const next = tag(xml, "Marker");
      if (!next || next === marker) throw new Error("AWS' list of Bedrock keys is incomplete: it says there are more, but not where");
      marker = next;
    }
    throw new Error("AWS' list of Bedrock keys is incomplete: there are too many pages");
  }

  /** The log groups that hold the regions' calls, and a sentence for each region that has none. */
  async function logGroups() {
    const groups = [];
    const problems = [];
    for (const region of regions) {
      try {
        const answer = await aws("bedrock", region, { method: "GET", path: "/logging/modelinvocations" });
        const name = answer?.loggingConfig?.cloudWatchConfig?.logGroupName;
        if (name) groups.push({ region, name });
        else problems.push(`Model invocation logging to CloudWatch Logs is off in ${region}, so nothing sees Bedrock calls there`);
      } catch (error) {
        problems.push(`Couldn't read the logging settings in ${region}: ${error.message}`);
      }
    }
    return { groups, problems };
  }

  /** Runs one Logs Insights query over [from, to) and returns its rows as objects. */
  async function query({ region, name }, queryString, from, to) {
    // Both ends count in a query, so the last second of the range is the end.
    const { queryId } = (await logs(region, "StartQuery", { logGroupNames: [name], startTime: Math.floor(from / 1000), endTime: Math.floor(to / 1000) - 1, queryString, limit: MAX_ROWS })) || {};
    if (!queryId) throw new Error("CloudWatch Logs didn't start the query");
    const started = Date.now();
    for (let wait = config.requestGapMs === 0 ? 10 : 400; ; wait = Math.min(wait * 1.5, 3000)) {
      await sleep(wait);
      const answer = await logs(region, "GetQueryResults", { queryId });
      if (answer?.status === "Complete") return (answer.results || []).map((row) => Object.fromEntries(row.map((f) => [f.field, f.value])));
      if (!["Scheduled", "Running", "Unknown"].includes(answer?.status)) throw new Error(`The CloudWatch Logs query in ${region} ended as ${answer?.status}`);
      if (Date.now() - started > QUERY_TIMEOUT_MS) throw new Error(`The CloudWatch Logs query in ${region} took longer than ${QUERY_TIMEOUT_MS / 1000} seconds`);
    }
  }

  const FILTER = 'filter schemaType = "ModelInvocationLog"';
  const TOKENS = `${FILTER} | stats sum(input.inputTokenCount) as tokensIn, sum(output.outputTokenCount) as tokensOut by bin(1m) as minute, identity.arn as caller, modelId as model`;
  const CALLERS = `${FILTER} | stats count(*) as calls by identity.arn as caller`;

  async function tokenRows(group, from, to) {
    const rows = await query(group, TOKENS, from, to);
    if (rows.length < MAX_ROWS) return rows;
    if (to - from <= SMALLEST_RANGE) throw new Error(`One minute in ${group.region} has more callers than CloudWatch returns, so the numbers would be incomplete`);
    const middle = from + Math.ceil((to - from) / 2 / MINUTE) * MINUTE;
    return [...(await tokenRows(group, from, middle)), ...(await tokenRows(group, middle, to))];
  }

  /** One-minute buckets for [from, to), a day at a time, all regions together: cells of [caller, model, minute, tokens]. */
  async function minuteCells(groups, from, to) {
    const cells = new Map();
    for (const group of groups)
      for (let start = from; start < to; start += DAY) {
        const end = Math.min(start + DAY, to);
        for (const r of await tokenRows(group, start, end)) {
          const uid = callerOf(r.caller);
          const minute = Math.floor(Date.parse(`${String(r.minute).slice(0, 19).replace(" ", "T")}Z`) / MINUTE) * MINUTE;
          const tokens = (Number(r.tokensIn) || 0) + (Number(r.tokensOut) || 0);
          if (!uid || !(tokens > 0) || !(minute >= start) || minute >= end) continue;
          const service = modelOf(r.model);
          const id = `${uid}|${service}|${minute}`;
          const cell = cells.get(id) || [uid, service, minute, 0];
          cell[3] += tokens;
          cells.set(id, cell);
        }
      }
    return cells;
  }

  /** Adds callers to the ledger with the time they were last seen, and forgets the ones that went quiet. */
  function remember(seen) {
    const st = ledger.load();
    const callers = { ...st.callers };
    for (const [uid, time] of seen) callers[uid] = Math.max(callers[uid] || 0, time);
    for (const [uid, time] of Object.entries(callers)) if (time < Date.now() - SEEN_DAYS * DAY) delete callers[uid];
    // Once an hour is precise enough for "last seen", so a busy caller doesn't rewrite the file every run.
    const rough = (c) => JSON.stringify(Object.entries(c || {}).map(([uid, t]) => [uid, Math.floor(t / 3_600_000)]).sort());
    if (!st.callers || rough(callers) !== rough(st.callers)) ledger.save({ ...st, callers });
    return callers;
  }

  /** The first run looks once for everyone who called in the last weeks. After that, read() keeps the list up to date. */
  async function knownCallers() {
    const known = ledger.load().callers;
    if (known) return remember([]);
    const seen = [];
    const { groups } = await logGroups();
    if (!groups.length) return {};
    for (const group of groups) for (const r of await query(group, CALLERS, Date.now() - 28 * DAY, Date.now())) seen.push([callerOf(r.caller), Date.now()]);
    return remember(seen.filter(([uid]) => uid));
  }

  async function listKeys() {
    const byUser = new Map();
    const all = await bedrockKeys();
    for (const k of all) if (k.status !== "Expired") byUser.set(k.user, [...(byUser.get(k.user) || []), k]);
    let callers = {};
    try {
      callers = await knownCallers();
    } catch {
      // read() asks the same log group and reports what's wrong. The users with keys are on the list either way. The search
      // isn't repeated, because AWS charges for every look at weeks of log: from here on read() adds the callers it sees.
      callers = remember([]);
    }
    const st = settle(all);
    const list = [];
    for (const [user, keys] of byUser) {
      const uid = `user.${user}`;
      const active = keys.filter((k) => k.status === "Active").length;
      list.push({
        keyId: uid,
        uid,
        displayName: user,
        createdAt: keys.map((k) => k.created).filter(Boolean).sort()[0] || null,
        restrictions: { apiTargets: [], kind: "none", unrestricted: false },
        details: { owner: "user", disabled: active === 0, activeKeys: active, bedrockKeys: keys.length, expiresAt: keys.every((k) => k.expires) ? keys.map((k) => k.expires).sort().at(-1) : null },
        blocked: blockMarker(st, uid),
      });
    }
    for (const uid of Object.keys(callers)) {
      if (list.some((k) => k.uid === uid)) continue;
      const [kind, name] = uid === "root" ? ["root", "root"] : [uid.slice(0, 4), uid.slice(5)];
      list.push({
        keyId: uid,
        uid,
        displayName: kind === "role" ? `${name} (role)` : name,
        createdAt: null,
        restrictions: { apiTargets: [], kind: "none", unrestricted: false },
        details: { owner: kind, alertOnly: true },
        blocked: blockMarker(st, uid),
      });
    }
    return list;
  }

  async function read(requests, keys) {
    const { groups, problems } = await logGroups();
    const out = { errors: problems };
    // Without any log there are no numbers, which isn't the same as no usage.
    if (!groups.length) return out;
    const use = async (range, part) => {
      try {
        const cells = await minuteCells(groups, Date.parse(range.from), Date.parse(range.to));
        remember([...cells.values()].map((c) => [c[0], c[2]]));
        return cells;
      } catch (error) {
        out.errors.push(`Couldn't read ${part}: ${error.message}`);
        return null;
      }
    };
    // A region whose settings couldn't be read may have had usage, so its minutes are unknown and nothing counts as zero.
    if (problems.some((p) => p.startsWith("Couldn't"))) return out;
    const minutes = requests.minutes && (await use(requests.minutes, "usage"));
    if (minutes) out.minutes = { ...requests.minutes, keys: keys.map((k) => k.uid), series: toSeries(minutes, (c) => [c[2] / 1000, c[3], 0]) };
    const hourly = requests.hourly && (await use(requests.hourly, "the usage history"));
    if (hourly) out.hourly = { ...requests.hourly, series: toSeries(hoursOf(hourly), (c) => [c[2] / 1000, c[3], c[4], 0]) };
    return out;
  }

  const keysOf = async (uid) => (await bedrockKeys()).filter((k) => `user.${k.user}` === uid);
  const setStatus = (key, status) => iam("UpdateServiceSpecificCredential", { ServiceSpecificCredentialId: key.id, UserName: key.user, Status: status });

  /** Is this one key off? Null if it's gone from the list. */
  const isOff = async (key) => {
    const found = (await bedrockKeys()).find((k) => k.id === key.id);
    return found ? found.status !== "Active" : null;
  };

  /**
   * Holds the blocks against a fresh list. Ten minutes after a block, a saved key that's active was switched on by someone, or
   * was never off. It leaves the record, so a restore can't switch it on if somebody switches it off later.
   */
  function settle(all, now = Date.now()) {
    const st = ledger.load();
    const status = new Map(all.map((k) => [k.id, k.status]));
    let changed = false;
    for (const uid of Object.keys(st.blocks)) {
      const b = blockOn(st, uid);
      if (!b) continue;
      const saved = b.savedKeys || [];
      const kept = now - Date.parse(b.blockedAt) > SETTLE_MS ? saved.filter((id) => status.get(id) !== "Active") : saved;
      if (kept.length < saved.length) {
        b.savedKeys = kept;
        if (!kept.length) b.over = true;
        changed = true;
      }
      if (b.unsure && saved.every((id) => status.get(id) !== "Active")) {
        delete b.unsure;
        changed = true;
      }
    }
    if (changed) ledger.save(st);
    return st;
  }

  async function block(key, { incidentId, commandId, now = new Date() }) {
    if (key.details?.alertOnly) return { refused: "alert-only-key" };
    const st = ledger.load();
    const current = await keysOf(key.uid);
    const old = blockOn(st, key.uid);
    const active = current.filter((k) => k.status === "Active");
    if (!current.length) throw new Error("The user has no Bedrock keys any more");
    if (!active.length && old) return { alreadyBlocked: true, incidentId: old.incidentId };
    if (!active.length) throw new Error("The key is already disabled");
    // Keys that an earlier, incomplete block switched off still belong to what a restore puts back.
    const earlier = (old?.savedKeys || []).filter((id) => current.some((k) => k.id === id && k.status === "Inactive"));
    // Record first, with every key that was just read as active: if the watcher stops halfway, the next run knows this block.
    recordBlock(st, key.uid, { incidentId, commandId, savedKeys: [...earlier, ...active.map((k) => k.id)] }, now);
    ledger.save(st);

    // Each key on its own: one that fails doesn't keep the others on. `off` holds the keys that this block switched off, or may have.
    const off = [];
    const failures = [];
    let unsure = false;
    let lost = false;
    for (const k of active) {
      let failure = null;
      try {
        await setStatus(k, "Inactive");
      } catch (error) {
        failure = error;
        failures.push(error);
        if (refused(error)) continue;
      }
      // IAM can take a few seconds to show a change.
      const seen = await lookAgain(() => isOff(k), { waitMs: config.lookAgainMs });
      if (failure && seen === false) continue;
      off.push(k.id);
      if (failure) lost = true;
      if (failure && seen) failures.pop();
      if (!seen) unsure = true;
    }
    const after = ledger.load();
    if (off.length || earlier.length) Object.assign(after.blocks[key.uid], { savedKeys: [...earlier, ...off] }, unsure && { unsure: true });
    else {
      delete after.blocks[key.uid];
      after.recent.splice(after.recent.lastIndexOf(now.toISOString()), 1);
    }
    ledger.save(after);
    if (unsure) throw new Error(`${failures[0]?.message.slice(0, 600) || "Key update returned, but AWS still lists one of the user's keys as active"}. ${UNSURE}`);
    if (failures.length) throw failures[0];
    return { blockedAt: now.toISOString(), method: "keys-inactive", ...(lost && { note: "answer-lost" }) };
  }

  /** Active again, only for the keys this watcher switched off for this incident. One you switched off stays off. */
  async function restore(key, { incidentId, now = new Date() }) {
    const b = ledger.load().blocks[key.uid];
    if (!b || b.incidentId !== incidentId) return { ok: false, reason: "not-blocked-by-this-incident" };
    const all = await keysOf(key.uid);
    const current = all.filter((k) => (b.savedKeys || []).includes(k.id));
    const usable = current.filter((k) => k.status !== "Expired");
    if (!usable.length && !b.over) return { ok: false, reason: current.length ? "key-expired" : "key-missing" };
    const off = usable.filter((k) => k.status === "Inactive");
    const done = startRestore({ ledger, uid: key.uid, incidentId, off: b.over ? !all.some((k) => k.status === "Active") : off.length > 0, now });
    if (done) return done;
    for (const k of off) {
      let failure = null;
      try {
        await setStatus(k, "Active");
      } catch (error) {
        if (refused(error)) throw error;
        failure = error;
      }
      const isOn = async () => ((s) => (s === null ? null : !s))(await isOff(k));
      if ((await lookAgain(isOn, { waitMs: config.lookAgainMs })) !== true) throw failure || new Error("Key update returned, but AWS still lists one of the user's keys as inactive");
    }
    forgetBlock(ledger, key.uid);
    return { ok: true, restoredAt: now.toISOString() };
  }

  return {
    id: "bedrock",
    unit: "tokens",
    capabilities: { block: "keys-inactive", restore: true },
    scopeId: async () => config.scopeLabel || "bedrock",
    listKeys,
    read,
    block,
    restore,
    // The watcher's own access key isn't a Bedrock key, so no block can touch it.
    isSelf: () => false,
    ...ledgerRails(ledger),
  };
}
