/**
 * A local stand-in for the parts of xAI's management API the watcher uses, plus chat completions so a test can see a
 * disabled key being refused. Written from the documentation, not from a real account:
 *
 *   GET  /auth/management-keys/validation     the management key's own scope and permissions
 *   GET  /auth/teams/{team}/api-keys          list keys (pageSize, paginationToken), without their secrets
 *   PUT  /auth/api-keys/{id}                  { apiKey, fieldMask }: changes only the fields in the mask
 *   POST /v1/billing/teams/{team}/usage       usage in dollars as dense time series (timeRange, timeUnit, groupBy)
 *   POST /v1/chat/completions                 with an API key: refused when disabled, otherwise costs $0.01
 *
 * Like the documentation's examples, the list writes disabled as "true" or "false" and acl_strings with an underscore,
 * and the answer to a PUT holds the key's secret. The management key only works for the endpoints it was given.
 *
 * Test controls under /_emulator: reset, keys (with their secrets), inject usage, scope (an organization's management
 * key), limit (the most data points in one answer before limitReached), many (more keys, for a second page),
 * ratelimit, and calls (the method and path of every management call).
 */
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";

const port = Number(process.env.PORT || 5000);
const MINUTE = 60_000;
const DAY = 86_400_000;
const HISTORY_DAYS = 8;
const UNITS = { TIME_UNIT_MINUTE: MINUTE, TIME_UNIT_HOUR: 60 * MINUTE, TIME_UNIT_DAY: DAY };
const letters = (n) => [...randomBytes(n)].map((b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[b % 62]).join("");

const state = {};
function make(name, { disabled = false, qpm = null, tpm = null, acls = ["api-key:endpoint:*", "api-key:model:*"], expiresInDays = null } = {}) {
  const at = new Date(Date.now() - 60 * DAY).toISOString();
  return { id: randomUUID(), name, secret: `xai-${letters(80)}`, disabled, qpm, tpm, acls, created: at, modified: at, expires: expiresInDays === null ? null : new Date(Date.now() + expiresInDays * DAY).toISOString() };
}
function reset() {
  state.team = randomUUID();
  state.management = { secret: `xai-token-${letters(80)}`, scope: "SCOPE_TEAM", acls: ["ListApiKeys", "UpdateApiKey", "GetUsage"] };
  state.keys = [
    make("grok-app"),
    make("batch-labels", { qpm: 600, tpm: 100_000, acls: ["api-key:endpoint:chat", "api-key:model:grok-4.3"], expiresInDays: 30 }),
    make("old-prototype", { disabled: true }),
    make("last-year", { expiresInDays: -30 }),
  ];
  // Steady spend, every minute for the last 8 days, in dollars a minute on one model.
  state.steady = [
    { key: "grok-app", model: "Chat grok-4.7", perMinute: 0.05 },
    { key: "batch-labels", model: "Chat grok-4.3", perMinute: 0.02 },
  ];
  state.usage = [];
  state.limit = 100_000;
  state.rateLimit = { remaining: 0, retryAfter: 1 };
  state.calls = [];
}
reset();

const send = (res, status, body, headers = {}) => (res.writeHead(status, { "Content-Type": "application/json", ...headers }), res.end(JSON.stringify(body)));
const fail = (res, status, message, headers) => send(res, status, { code: status, message, details: [] }, headers);

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

const publicKey = (k) => ({ redactedApiKey: `xai-...${k.secret.slice(-4)}`, userId: "user_owner", name: k.name, createTime: k.created, modifyTime: k.modified, teamId: state.team, apiKeyId: k.id, ...(k.qpm !== null && { qpm: k.qpm }), ...(k.tpm !== null && { tpm: String(k.tpm) }), ...(k.expires && { expireTime: k.expires }) });
const parseStamp = (s) => (/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(s) ? Date.parse(`${s.replace(" ", "T")}Z`) : NaN);

function usage({ timeRange, timeUnit, values, groupBy = [] } = {}) {
  const from = parseStamp(timeRange?.startTime);
  const to = parseStamp(timeRange?.endTime);
  const size = UNITS[timeUnit];
  if (!Number.isFinite(from) || !Number.isFinite(to) || timeRange.timezone !== "Etc/GMT" || !size) return { error: "Invalid time range" };
  if (values?.length !== 1 || values[0].name !== "usd" || values[0].aggregation !== "AGGREGATION_SUM") return { error: "Unknown value" };
  const unknown = groupBy.find((g) => !["api_key_id", "description"].includes(g));
  if (unknown) return { error: `Unknown field ${unknown}` };
  const length = Math.ceil((to - from) / size);
  const series = new Map();
  const add = (key, model, t, usd) => {
    if (t < from || t >= to || t > Date.now()) return;
    const group = groupBy.map((g) => (g === "api_key_id" ? key.id : model));
    const id = JSON.stringify(group);
    if (!series.has(id)) series.set(id, { group, groupLabels: groupBy.map((g) => (g === "api_key_id" ? key.name : model)), sums: new Array(length).fill(0) });
    series.get(id).sums[Math.floor((t - from) / size)] += usd;
  };
  const oldest = Math.floor((Date.now() - HISTORY_DAYS * DAY) / MINUTE) * MINUTE;
  for (const s of state.steady) {
    const key = state.keys.find((k) => k.name === s.key);
    if (key && !key.disabled) for (let t = Math.max(oldest, Math.ceil(from / MINUTE) * MINUTE); t < to; t += MINUTE) add(key, s.model, t, s.perMinute);
  }
  for (const u of state.usage) add(u.key, u.model, u.time, u.usd);
  // Dense: one point for every interval, also where nothing was used.
  const timeSeries = [...series.values()].map(({ sums, ...s }) => ({ ...s, dataPoints: sums.map((v, i) => ({ timestamp: new Date(from + i * size).toISOString(), values: [v] })) }));
  const points = timeSeries.reduce((n, s) => n + s.dataPoints.length, 0);
  return points > state.limit ? { timeSeries: timeSeries.slice(0, 1), limitReached: true } : { timeSeries, limitReached: false };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;
  try {
    if (path.startsWith("/_emulator/")) {
      const control = path.slice("/_emulator/".length);
      if (control === "keys") return send(res, 200, { management: state.management.secret, team: state.team, keys: state.keys });
      if (control === "calls") return send(res, 200, state.calls);
      const input = await readJson(req);
      const key = state.keys.find((k) => k.name === input.key);
      if (control === "reset") reset();
      else if (control === "scope") state.management.scope = input.scope;
      else if (control === "limit") state.limit = input.points;
      else if (control === "many") for (let i = 0; i < input.count; i++) state.keys.push(make(`extra-${i}`));
      else if (control === "ratelimit") state.rateLimit = { remaining: input.count || 0, retryAfter: input.retryAfter ?? 1 };
      else if (control === "inject" && key) {
        // { key: name, model, usd, minutesAgo } or minutesAgo as [from, to] for a run of minutes.
        const [from, to] = Array.isArray(input.minutesAgo) ? input.minutesAgo : [input.minutesAgo ?? 1, input.minutesAgo ?? 1];
        for (let m = from; m <= to; m++) state.usage.push({ key, model: input.model, time: Math.floor(Date.now() / MINUTE) * MINUTE - m * MINUTE, usd: input.usd });
      } else return fail(res, 404, "no such control or key");
      return send(res, 200, { ok: true });
    }

    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (req.method === "POST" && path === "/v1/chat/completions") {
      const key = state.keys.find((k) => k.secret === token);
      if (!key || key.disabled) return fail(res, 403, "The API key is disabled or doesn't exist");
      state.usage.push({ key, model: "Chat grok-4.7", time: Date.now(), usd: 0.01 });
      return send(res, 200, { id: "emulated", choices: [{ message: { role: "assistant", content: "ok" } }] });
    }

    if (token !== state.management.secret) return fail(res, 401, "Invalid management key");
    state.calls.push(`${req.method} ${path}`);
    if (state.rateLimit.remaining > 0) {
      state.rateLimit.remaining--;
      return fail(res, 429, "Too many requests", { "retry-after": String(state.rateLimit.retryAfter) });
    }
    const may = (endpoint) => state.management.acls.includes(endpoint) || (fail(res, 403, `The management key has no access to ${endpoint}`), false);

    if (req.method === "GET" && path === "/auth/management-keys/validation")
      return send(res, 200, { apiKeyId: randomUUID(), teamId: state.team, scope: state.management.scope, scopeId: state.team, name: "keyll-watcher", acls: state.management.acls.map((a) => `team-token:endpoint:${a}`), ipRanges: null });
    if (req.method === "GET" && path === `/auth/teams/${state.team}/api-keys`) {
      if (!may("ListApiKeys")) return;
      if (url.searchParams.get("paginationToken") === "") return fail(res, 400, "paginationToken is empty");
      const size = Number(url.searchParams.get("pageSize") || 1e9);
      const start = Number(url.searchParams.get("paginationToken") || 0);
      const page = state.keys.slice(start, start + size);
      return send(res, 200, { apiKeys: page.map((k) => ({ ...publicKey(k), disabled: String(k.disabled), acl_strings: k.acls })), ...(start + size < state.keys.length && { paginationToken: String(start + size) }) });
    }
    const one = /^\/auth\/api-keys\/([^/]+)$/.exec(path);
    if (one && req.method === "PUT") {
      if (!may("UpdateApiKey")) return;
      const key = state.keys.find((k) => k.id === one[1]);
      if (!key) return fail(res, 404, "API key not found");
      const { apiKey = {}, fieldMask = "" } = await readJson(req);
      for (const field of fieldMask.split(",").filter(Boolean)) {
        if (!["disabled", "name", "qpm", "tpm"].includes(field)) return fail(res, 400, `Unknown field ${field}`);
        key[field] = apiKey[field];
      }
      key.modified = new Date().toISOString();
      return send(res, 200, { ...publicKey(key), apiKey: key.secret, disabled: key.disabled, aclStrings: key.acls });
    }
    if (req.method === "POST" && path === `/v1/billing/teams/${state.team}/usage`) {
      if (!may("GetUsage")) return;
      const answer = usage((await readJson(req)).analyticsRequest);
      return answer.error ? fail(res, 400, answer.error) : send(res, 200, answer);
    }
    return fail(res, 404, `No route ${req.method} ${path}`);
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

server.listen(port, "127.0.0.1", () => console.log(`xAI emulator on http://127.0.0.1:${port}`));
