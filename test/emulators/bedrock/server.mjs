/**
 * A local stand-in for the parts of AWS the Bedrock watcher uses. The first part of the path is the AWS host the call would
 * go to. Written from the documentation, not from a real account:
 *
 *   iam.amazonaws.com                  ListServiceSpecificCredentials, UpdateServiceSpecificCredential (form in, XML out)
 *   bedrock.{region}.amazonaws.com     GET /logging/modelinvocations
 *   logs.{region}.amazonaws.com        StartQuery and GetQueryResults for the two queries the watcher runs
 *   bedrock-runtime.{region}.amazonaws.com  POST /model/{id}/converse with a Bedrock key: 403 unless it's Active
 *
 * Every AWS call must carry a Signature Version 4 for the right service and region that checks out, and the caller's
 * policy must allow the action.
 *
 * Test controls under /_emulator: reset, keys (callers and their keys, with secrets), inject usage, logging ({ region, on }),
 * policy (the allowed actions), fail ({ action, after }: that action fails once it ran `after` times), stale (how many
 * lists still show the old status after a change), page (keys per page), rows (the most rows per query), and calls.
 */
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { signedHeaders } from "../../../src/providers/aws-auth.mjs";

const port = Number(process.env.PORT || 5100);
const MINUTE = 60_000;
const DAY = 86_400_000;
const HISTORY_DAYS = 8;
const ACCOUNT = "111122223333";
const SONNET = "us.anthropic.claude-sonnet-4-6";
const HAIKU = "arn:aws:bedrock:us-east-1:111122223333:inference-profile/us.anthropic.claude-haiku-4-5";

const state = {};

function reset() {
  const id = () => `ACCA${randomBytes(8).toString("hex").toUpperCase()}`;
  const key = (user, status = "Active", expiresInDays = 60) => ({ id: id(), user, status, shown: status, created: new Date(Date.now() - 60 * DAY).toISOString().slice(0, 19) + "Z", expires: new Date(Date.now() + expiresInDays * DAY).toISOString().slice(0, 19) + "Z", secret: `ABSK${randomBytes(84).toString("base64")}` });
  state.watcher = { accessKeyId: "AKIDEMULATEDWATCHER", secretAccessKey: randomBytes(30).toString("base64") };
  state.keys = [key("chatbot"), key("analytics"), key("analytics", "Inactive"), key("analytics"), key("old-prototype", "Inactive"), key("last-year", "Expired", -30)];
  state.callers = {
    chatbot: () => `arn:aws:iam::${ACCOUNT}:user/apps/chatbot`,
    analytics: () => `arn:aws:iam::${ACCOUNT}:user/analytics`,
    ci: () => `arn:aws:iam::${ACCOUNT}:user/ci`,
    "batch-runner": (i) => `arn:aws:sts::${ACCOUNT}:assumed-role/batch-runner/session-${i % 7}`,
  };
  // Steady use, every minute for the last 8 days: tokens a minute on one model.
  state.steady = [
    { caller: "chatbot", region: "us-east-1", model: SONNET, perMinute: 1500 },
    { caller: "analytics", region: "us-east-1", model: HAIKU, perMinute: 600 },
    { caller: "analytics", region: "eu-west-1", model: HAIKU, perMinute: 200 },
    { caller: "ci", region: "us-east-1", model: HAIKU, perMinute: 50 },
    { caller: "batch-runner", region: "us-east-1", model: SONNET, perMinute: 900 },
  ];
  state.usage = [];
  state.logging = { "us-east-1": "/aws/bedrock/invocations", "eu-west-1": "/aws/bedrock/invocations" };
  state.allowed = ["iam:ListServiceSpecificCredentials", "iam:UpdateServiceSpecificCredential", "bedrock:GetModelInvocationLoggingConfiguration", "logs:StartQuery", "logs:GetQueryResults"];
  state.fail = null;
  state.stale = 0;
  state.pageSize = 1000;
  state.maxRows = 10_000;
  state.queries = new Map();
  state.calls = [];
}
reset();

const reply = (res, status, type, text) => (res.writeHead(status, { "Content-Type": type }), res.end(text));
const send = (res, status, body) => reply(res, status, "application/json", JSON.stringify(body));
const xml = (res, action, result) => reply(res, 200, "text/xml", `<${action}Response xmlns="https://iam.amazonaws.com/doc/2010-05-08/">\n${result}\n<ResponseMetadata><RequestId>${randomUUID()}</RequestId></ResponseMetadata></${action}Response>`);
const xmlError = (res, status, code, message) => reply(res, status, "text/xml", `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error></ErrorResponse>`);

async function readText(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

/** The invocations of one region in [from, to), as one entry per caller, model and minute. */
function* entries(region, from, to) {
  const oldest = Math.floor((Date.now() - HISTORY_DAYS * DAY) / MINUTE) * MINUTE;
  for (const s of state.steady) {
    if (s.region !== region || (state.keys.some((k) => k.user === s.caller) && !state.keys.some((k) => k.user === s.caller && k.status === "Active"))) continue;
    for (let t = Math.max(oldest, Math.ceil(from / MINUTE) * MINUTE); t < Math.min(to, Date.now()); t += MINUTE) yield { t, arn: state.callers[s.caller](t / MINUTE), model: s.model, tokensIn: s.perMinute * 0.8, tokensOut: s.perMinute * 0.2 };
  }
  for (const u of state.usage) if (u.region === region && u.time >= from && u.time < to && u.time <= Date.now()) yield { t: u.time, arn: state.callers[u.caller](0), model: u.model, tokensIn: u.tokens, tokensOut: 0 };
}

function runQuery(region, { queryString, startTime, endTime, limit }) {
  const rows = new Map();
  const perMinute = /by bin\(1m\) as minute, identity\.arn as caller, modelId as model$/.test(queryString);
  if (!perMinute && !/stats count\(\*\) as calls by identity\.arn as caller$/.test(queryString)) return null;
  for (const e of entries(region, startTime * 1000, endTime * 1000 + 1000)) {
    const minute = new Date(Math.floor(e.t / MINUTE) * MINUTE).toISOString().replace("T", " ").replace("Z", "");
    const id = perMinute ? `${minute}|${e.arn}|${e.model}` : e.arn;
    const row = rows.get(id) || (perMinute ? { minute, caller: e.arn, model: e.model, tokensIn: 0, tokensOut: 0 } : { caller: e.arn, calls: 0 });
    if (perMinute) (row.tokensIn += e.tokensIn), (row.tokensOut += e.tokensOut);
    else row.calls++;
    rows.set(id, row);
  }
  return [...rows.values()].slice(0, Math.min(limit ?? 10_000, state.maxRows)).map((r) => Object.entries(r).map(([field, value]) => ({ field, value: String(value) })));
}

/** Does the signature check out, for this service and region? */
function signatureOk(req, url, body, service, region) {
  const auth = req.headers.authorization || "";
  const names = /SignedHeaders=([^,]+)/.exec(auth)?.[1].split(";") || [];
  const headers = Object.fromEntries(names.filter((n) => n !== "host" && n !== "x-amz-date").map((n) => [n, req.headers[n]]));
  const now = new Date(String(req.headers["x-amz-date"]).replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
  if (!names.includes("host") || !(Math.abs(Date.now() - now) < 5 * MINUTE)) return false;
  return signedHeaders({ method: req.method, url: `http://${req.headers["x-forwarded-host"] || req.headers.host}${url}`, service, region, headers, body, now }, state.watcher).Authorization === auth;
}

const server = http.createServer(async (req, res) => {
  const [, host, ...rest] = req.url.split("/");
  const path = `/${rest.join("/")}`;
  try {
    const body = await readText(req);
    if (host === "_emulator") {
      const control = rest[0];
      const input = body ? JSON.parse(body) : {};
      if (control === "calls") return send(res, 200, state.calls);
      if (control === "keys") {
        const users = [...new Set(state.keys.filter((k) => k.status !== "Expired").map((k) => k.user))];
        return send(res, 200, {
          watcher: state.watcher,
          keys: users.map((name) => ({ uid: `user.${name}`, name, disabled: !state.keys.some((k) => k.user === name && k.status === "Active"), credentials: state.keys.filter((k) => k.user === name).map(({ id, status, secret }) => ({ id, status, secret })) })),
        });
      }
      if (control === "reset") reset();
      else if (control === "logging") input.on ? (state.logging[input.region] = "/aws/bedrock/invocations") : delete state.logging[input.region];
      else if (control === "policy") state.allowed = input.allowed;
      else if (control === "fail") state.fail = input.action ? { ...input } : null;
      else if (control === "stale") state.stale = input.lists;
      else if (control === "page") state.pageSize = input.size;
      else if (control === "rows") state.maxRows = input.max;
      else if (control === "status") Object.assign(state.keys.find((k) => k.id === input.id), { status: input.status, shown: input.status });
      else if (control === "inject") {
        // { caller, region, model, tokens, minutesAgo } or minutesAgo as [from, to] for a run of minutes.
        const [from, to] = Array.isArray(input.minutesAgo) ? input.minutesAgo : [input.minutesAgo ?? 1, input.minutesAgo ?? 1];
        for (let m = from; m <= to; m++) state.usage.push({ caller: input.caller, region: input.region || "us-east-1", model: input.model, tokens: input.tokens, time: Math.floor(Date.now() / MINUTE) * MINUTE - m * MINUTE });
      } else return send(res, 404, { message: "no such control" });
      return send(res, 200, { ok: true });
    }

    const [, service, region = "us-east-1"] = /^([a-z-]+)(?:\.([a-z0-9-]+))?\.amazonaws\.com$/.exec(host) || [];
    if (service === "bedrock-runtime") {
      const key = state.keys.find((k) => `Bearer ${k.secret}` === req.headers.authorization);
      if (key?.status !== "Active") return send(res, 403, { Message: "Authentication failed: Please make sure your API Key is valid." });
      state.usage.push({ caller: key.user, region, model: decodeURIComponent(rest[1]), tokens: 100, time: Date.now() });
      return send(res, 200, { output: { message: { role: "assistant", content: [{ text: "ok" }] } }, usage: { inputTokens: 80, outputTokens: 20 } });
    }

    const form = service === "iam" ? new URLSearchParams(body) : null;
    const target = String(req.headers["x-amz-target"] || "").replace("Logs_20140328.", "");
    const action = service === "iam" ? `iam:${form.get("Action")}` : service === "logs" ? `logs:${target}` : req.method === "GET" && path === "/logging/modelinvocations" ? "bedrock:GetModelInvocationLoggingConfiguration" : null;
    if (!action) return send(res, 404, { message: "no such call" });
    const refuse = (status, code, message) => (service === "iam" ? xmlError(res, status, code, message) : send(res, status, { __type: code, message }));
    if (!signatureOk(req, req.url, body, service, region)) return refuse(403, "SignatureDoesNotMatch", "The request signature we calculated does not match the signature you provided.");
    state.calls.push({ action, region, body });
    if (!state.allowed.includes(action)) return refuse(service === "iam" || service === "bedrock" ? 403 : 400, "AccessDeniedException", `User: arn:aws:iam::${ACCOUNT}:user/keyll-watcher is not authorized to perform: ${action}`);
    if (state.fail?.action === action && state.fail.after-- <= 0) return refuse(400, "Throttling", "Rate exceeded");

    if (action === "iam:ListServiceSpecificCredentials") {
      if (form.get("AllUsers") !== "true" || form.get("ServiceName") !== "bedrock.amazonaws.com") return refuse(400, "ValidationError", "The emulator only lists Bedrock keys of all users");
      const start = Number(form.get("Marker") || 0);
      const page = state.keys.slice(start, start + state.pageSize);
      const more = start + state.pageSize < state.keys.length;
      const status = (k) => (state.stale > 0 ? k.shown : (k.shown = k.status));
      const members = page.map((k) => `<member><ServiceName>bedrock.amazonaws.com</ServiceName><UserName>${k.user}</UserName><ServiceCredentialAlias>${k.user}-1-at-${ACCOUNT}</ServiceCredentialAlias><ServiceSpecificCredentialId>${k.id}</ServiceSpecificCredentialId><Status>${status(k)}</Status><CreateDate>${k.created}</CreateDate><ExpirationDate>${k.expires}</ExpirationDate></member>`);
      if (state.stale > 0) state.stale--;
      return xml(res, "ListServiceSpecificCredentials", `<ListServiceSpecificCredentialsResult><ServiceSpecificCredentials>${members.join("\n")}</ServiceSpecificCredentials><IsTruncated>${more}</IsTruncated>${more ? `<Marker>${start + state.pageSize}</Marker>` : ""}</ListServiceSpecificCredentialsResult>`);
    }
    if (action === "iam:UpdateServiceSpecificCredential") {
      const key = state.keys.find((k) => k.id === form.get("ServiceSpecificCredentialId") && k.user === form.get("UserName"));
      if (!key) return refuse(404, "NoSuchEntity", "The service specific credential cannot be found.");
      if (!["Active", "Inactive"].includes(form.get("Status")) || key.status === "Expired") return refuse(400, "ValidationError", "Invalid status");
      key.status = form.get("Status");
      return xml(res, "UpdateServiceSpecificCredential", "");
    }
    if (action === "bedrock:GetModelInvocationLoggingConfiguration") {
      const name = state.logging[region];
      return send(res, 200, name ? { loggingConfig: { cloudWatchConfig: { logGroupName: name, roleArn: `arn:aws:iam::${ACCOUNT}:role/logging` }, textDataDeliveryEnabled: true } } : {});
    }
    const input = JSON.parse(body);
    if (action === "logs:StartQuery") {
      if (input.logGroupNames?.length !== 1 || input.logGroupNames[0] !== state.logging[region]) return send(res, 400, { __type: "ResourceNotFoundException", message: "Log group doesn't exist" });
      const results = runQuery(region, input);
      if (!results) return send(res, 400, { __type: "MalformedQueryException", message: "The emulator doesn't know this query" });
      const queryId = randomUUID();
      state.queries.set(queryId, { results, polls: 0 });
      return send(res, 200, { queryId });
    }
    if (action === "logs:GetQueryResults") {
      const q = state.queries.get(input.queryId);
      if (!q) return send(res, 400, { __type: "ResourceNotFoundException", message: "Unknown query" });
      // The first look comes too early, and shows only part of the result.
      return send(res, 200, q.polls++ ? { status: "Complete", results: q.results } : { status: "Running", results: q.results.slice(0, 1) });
    }
    return refuse(400, "UnknownOperationException", action);
  } catch (error) {
    return send(res, 500, { message: error.message });
  }
});

server.listen(port, "127.0.0.1", () => console.log(`Bedrock emulator on http://127.0.0.1:${port}`));
