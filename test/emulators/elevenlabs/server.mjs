/**
 * A local stand-in for the parts of ElevenLabs' API the watcher uses, plus text to speech so a test can see a
 * disabled key being refused. Written from the documentation, not from a real account:
 *
 *   GET   /v1/service-accounts                          service accounts with their keys: a hint and a hash, no secret
 *   POST  /v1/service-accounts/{id}/api-keys            create a key (the watcher never calls it)
 *   PATCH /v1/service-accounts/{id}/api-keys/{key}      is_enabled, name
 *   POST  /v1/workspace/analytics/query/usage-by-product-over-time
 *                                                       credits as a table, for start_time, end_time, interval_seconds, group_by
 *   POST  /v1/text-to-speech/{voice}                    with any key: 401 when disabled, otherwise costs 100 credits
 *
 * Keys have permissions, and calls without the right one get 403. Personal keys exist, but no endpoint lists them.
 *
 * ElevenLabs doesn't document the names of the time and credits columns, so the ones here are made up. A name column is
 * added next to the ID columns, as the documentation says can happen.
 *
 * Test controls under /_emulator: reset, keys (with their secrets), inject usage, plan ({ serviceAccounts: false }), billing
 * ({ by: "cost" }), columns (other names, to test an unknown answer), leak (a key found in public), remove (a deleted
 * key), more (service account keys with steady use), ratelimit, and calls (the method and path of every admin call).
 */
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";

const port = Number(process.env.PORT || 4900);
const MINUTE = 60_000;
const DAY = 86_400_000;
const HISTORY_DAYS = 8;
const COLUMNS = { time: "bucket_start", credits: "credits_used" };

const state = {};

function reset() {
  const now = Date.now();
  state.make = (name, account, { disabled = false, limit = null, permissions = ["text_to_speech"], ips = null } = {}) => {
    const secret = `sk_${randomBytes(24).toString("hex")}`;
    return {
      id: randomBytes(10).toString("hex"),
      name,
      account,
      secret,
      keyHash: createHash("sha256").update(secret).digest("hex"),
      disabled,
      disable_reason: null,
      limit,
      permissions,
      ips,
      created: Math.floor((now - 60 * DAY) / 1000),
    };
  };
  const make = state.make;
  state.accounts = [
    { id: "sa_backend", name: "Backend" },
    { id: "sa_tools", name: "Tools" },
  ];
  state.keys = [
    make("voice-app", "sa_backend"),
    make("podcast-jobs", "sa_backend", { limit: 500_000 }),
    make("old-prototype", "sa_tools", { disabled: true }),
    make("keyll-watcher", "sa_tools", { permissions: ["workspace_analytics_full_read", "service_account_write"] }),
    make("laptop", null),
  ];
  // Steady use, every minute for the last 8 days: credits a minute on one product.
  state.steady = [
    { key: "voice-app", product: "text_to_speech", perMinute: 200 },
    { key: "podcast-jobs", product: "dubbing", perMinute: 60 },
    { key: "laptop", product: "text_to_speech", perMinute: 20 },
  ];
  state.usage = [];
  state.serviceAccounts = true;
  state.billing = "credits";
  state.columns = COLUMNS;
  state.rateLimit = { remaining: 0, retryAfter: 1 };
  state.calls = [];
}
reset();

const send = (res, status, body, headers = {}) => (res.writeHead(status, { "Content-Type": "application/json", ...headers }), res.end(JSON.stringify(body)));
const fail = (res, status, type, code, message, headers) => send(res, status, { detail: { type, code, message, status: code, request_id: "emulated" } }, headers);

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

const publicKey = (k) => ({
  name: k.name,
  hint: `sk_${k.secret.slice(3, 5)}...${k.secret.slice(-4)}`,
  key_id: k.id,
  service_account_user_id: k.account,
  created_at_unix: k.created,
  is_disabled: k.disabled,
  permissions: k.permissions,
  disable_reason: k.disable_reason,
  character_limit: k.limit,
  character_count: 1200,
  hashed_xi_api_key: k.keyHash,
  allowed_ips: k.ips,
  third_party_disable_allowed: true,
  platform_limits: null,
  expires_at_unix: null,
});

/** Credits per key and product in buckets of `seconds`, as a table with only the columns asked for. */
function table({ start_time: from, end_time: to, interval_seconds: seconds = 60, group_by: groupBy = [] }) {
  const size = seconds * 1000;
  const sums = new Map();
  const add = (key, product, time, credits) => {
    if (time < from || time >= to || time > Date.now()) return;
    const group = groupBy.map((g) => (g === "hashed_xi_api_key" ? key.keyHash : g === "product_type" ? product : null));
    const id = JSON.stringify([Math.floor(time / size) * size, group]);
    sums.set(id, (sums.get(id) || 0) + credits);
  };
  const oldest = Math.floor((Date.now() - HISTORY_DAYS * DAY) / MINUTE) * MINUTE;
  const step = Math.max(MINUTE, Math.min(size, DAY / 24));
  for (const s of state.steady) {
    const key = state.keys.find((k) => k.name === s.key);
    if (key && !key.disabled) for (let t = Math.max(oldest, Math.ceil(from / step) * step); t < to; t += step) add(key, s.product, t, s.perMinute * (step / MINUTE));
  }
  for (const u of state.usage) add(u.key, u.product, u.time, u.credits);
  // Usage on the website has no key.
  if (groupBy.includes("hashed_xi_api_key")) sums.set(JSON.stringify([Math.floor(from / size) * size, groupBy.map((g) => (g === "product_type" ? "studio" : null))]), 5000);
  const named = groupBy.flatMap((g) => (g === "product_type" ? ["product_label"] : []));
  return {
    columns: [...groupBy, state.columns.credits, state.columns.time, ...named],
    column_types: [...groupBy.map(() => "String"), "Float", "DateTime", ...named.map(() => "String")],
    column_units: [...groupBy.map(() => null), state.columns.credits === COLUMNS.credits ? "credits" : null, null, ...named.map(() => null)],
    rows: [...sums].map(([id, credits]) => {
      const [time, group] = JSON.parse(id);
      return [...group, credits, new Date(time).toISOString().slice(0, 19).replace("T", " "), ...named.map(() => "A label")];
    }),
  };
}

const server = http.createServer(async (req, res) => {
  const { pathname: path } = new URL(req.url, "http://localhost");
  try {
    if (path.startsWith("/_emulator/")) {
      const control = path.slice("/_emulator/".length);
      if (control === "keys") return send(res, 200, { keys: state.keys, accounts: state.accounts });
      if (control === "calls") return send(res, 200, state.calls);
      const input = await readJson(req);
      const key = state.keys.find((k) => k.name === input.key);
      if (control === "reset") reset();
      else if (control === "plan") state.serviceAccounts = input.serviceAccounts;
      else if (control === "billing") state.billing = input.by;
      else if (control === "columns") state.columns = input;
      else if (control === "ratelimit") state.rateLimit = { remaining: input.count || 0, retryAfter: input.retryAfter ?? 1 };
      else if (control === "more") {
        for (let i = 1; i <= input.count; i++) {
          state.keys.push(state.make(`service-${i}`, "sa_backend"));
          state.steady.push({ key: `service-${i}`, product: "text_to_speech", perMinute: 100 });
        }
      } else if (control === "leak" && key) Object.assign(key, { disabled: true, disable_reason: "exposed_publicly" });
      else if (control === "remove" && key) state.keys = state.keys.filter((k) => k !== key);
      else if (control === "inject" && key) {
        // { key: name, product, credits, minutesAgo } or minutesAgo as [from, to] for a run of minutes.
        const [from, to] = Array.isArray(input.minutesAgo) ? input.minutesAgo : [input.minutesAgo ?? 1, input.minutesAgo ?? 1];
        for (let m = from; m <= to; m++) state.usage.push({ key, product: input.product, time: Math.floor(Date.now() / MINUTE) * MINUTE - m * MINUTE, credits: input.credits });
      } else return send(res, 404, { error: "no such control or key" });
      return send(res, 200, { ok: true });
    }

    const caller = state.keys.find((k) => k.secret === req.headers["xi-api-key"]);
    if (!caller || caller.disabled) return fail(res, 401, "authentication_error", "invalid_api_key", "Invalid API key");
    const may = (permission) => caller.permissions.includes(permission) || (fail(res, 403, "authorization_error", "missing_permissions", `The API key you used is missing the permission ${permission} to execute this operation.`), false);

    if (req.method === "POST" && path.startsWith("/v1/text-to-speech/")) {
      if (!may("text_to_speech")) return;
      state.usage.push({ key: caller, product: "text_to_speech", time: Date.now(), credits: 100 });
      return send(res, 200, { audio: "emulated" });
    }

    state.calls.push(`${req.method} ${path}`);
    if (state.rateLimit.remaining > 0) {
      state.rateLimit.remaining--;
      return fail(res, 429, "rate_limit_error", "rate_limit_exceeded", "Too many requests", { "retry-after": String(state.rateLimit.retryAfter) });
    }

    if (path === "/v1/workspace/analytics/query/usage-by-product-over-time" && req.method === "POST") {
      if (!may("workspace_analytics_full_read")) return;
      const body = await readJson(req);
      if (!(body.start_time >= 1_577_836_800_000) || !(body.end_time >= 1_577_836_800_000)) return send(res, 422, { detail: [{ loc: ["body", "start_time"], msg: "Field required", type: "missing" }] });
      if (state.billing === "cost") return fail(res, 400, "validation_error", "invalid_parameters", "This workspace is billed by cost. Use /v1/workspace/analytics/usage instead.");
      return send(res, 200, table(body));
    }

    if (path === "/v1/service-accounts" && req.method === "GET") {
      if (!may("service_account_write")) return;
      if (!state.serviceAccounts) return fail(res, 403, "authorization_error", "feature_not_available", "Your plan doesn't include service accounts.");
      return send(res, 200, {
        "service-accounts": state.accounts.map((a) => ({ service_account_user_id: a.id, name: a.name, created_at_unix: 1_750_000_000, "api-keys": state.keys.filter((k) => k.account === a.id).map(publicKey), default_sharing_groups: [] })),
      });
    }
    const one = /^\/v1\/service-accounts\/([^/]+)\/api-keys\/([^/]+)$/.exec(path);
    if (one && req.method === "PATCH") {
      if (!may("service_account_write")) return;
      const key = state.keys.find((k) => k.account === one[1] && k.id === one[2]);
      if (!key) return fail(res, 404, "not_found", "api_key_not_found", "API key not found");
      const body = await readJson(req);
      if (typeof body.is_enabled === "boolean") Object.assign(key, { disabled: !body.is_enabled, ...(body.is_enabled && { disable_reason: null }) });
      // The harsher reading of the documentation: a name that's left out is cleared.
      key.name = body.name ?? "";
      return send(res, 200, { status: "ok" });
    }
    return fail(res, 404, "not_found", "not_found", "Not found");
  } catch (error) {
    return fail(res, 500, "internal_error", "internal_error", error.message);
  }
});

server.listen(port, "127.0.0.1", () => console.log(`ElevenLabs emulator on http://127.0.0.1:${port}`));
