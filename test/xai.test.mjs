/** The xAI provider against its emulator. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { createXaiProvider } from "../src/providers/xai.mjs";
import { runOnce } from "../src/run.mjs";
import { baseEnv, command, fakeKeyll, lastHour, post, startEmulator, tempDir, trusted } from "./helpers.mjs";

let emu;
let dir;
before(async () => (emu = await startEmulator("xai")));
after(() => emu.stop());
beforeEach(async () => {
  await control("reset");
  dir = tempDir();
});

const control = (name, body = {}) => post(`${emu.url}/_emulator/${name}`, body);
const state = async () => (await fetch(`${emu.url}/_emulator/keys`)).json();
const keyNamed = async (name) => (await state()).keys.find((k) => k.name === name);
const chat = async (name) => (await fetch(`${emu.url}/v1/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${(await keyNamed(name)).secret}` }, body: "{}" })).status;
const ref = async (name) => ({ uid: (await keyNamed(name)).id, keyId: (await keyNamed(name)).id });
const calls = async () => (await fetch(`${emu.url}/_emulator/calls`)).json();
const ledger = () => JSON.parse(fs.readFileSync(path.join(dir, "xai-ledger.json"), "utf8"));

async function deps(env = {}) {
  const config = loadConfig({ ...baseEnv(dir), KEYLL_PROVIDER: "xai", KEYLL_XAI_API_URL: emu.url, XAI_MANAGEMENT_KEY: (await state()).management, ...env });
  return { config, provider: createXaiProvider(config), trusted };
}
const asking = (requests, commands = []) => fakeKeyll({ hello: () => ({ requests, commands }) });
const run = async (keyll, env) => ({ summary: await runOnce({ ...(await deps(env)), keyll }), hello: keyll.sent.hellos[0], readings: keyll.sent.readings[0], results: keyll.sent.results });

test("finds its team, and lists the keys with their limits, without expired ones", async () => {
  const { summary, hello } = await run(asking({}));
  assert.deepEqual(summary.errors, []);
  assert.deepEqual([hello.unit, hello.capabilities], ["cents", { block: "disabled", restore: true }]);
  assert.deepEqual(hello.keys.map((k) => [k.displayName, k.details.disabled]), [["grok-app", false], ["batch-labels", false], ["old-prototype", true]]);
  const [app, batch] = hello.keys;
  assert.deepEqual([app.details.requestsPerMinute, app.details.tokensPerMinute, app.details.allModels, app.restrictions.unrestricted], [null, null, true, true]);
  assert.deepEqual([batch.details.requestsPerMinute, batch.details.tokensPerMinute, batch.details.allModels, batch.restrictions.unrestricted], [600, 100_000, false, false]);
});

test("reads every page of keys", async () => {
  await control("many", { count: 150 });
  const { summary, hello } = await run(asking({}));
  assert.deepEqual(summary.errors, []);
  assert.equal(hello.keys.length, 153);
});

test("an organization's management key needs XAI_TEAM_ID", async () => {
  await control("scope", { scope: "SCOPE_ORGANIZATION" });
  const without = await run(asking({}));
  assert.match(without.summary.errors[0], /^Couldn't list keys: This management key is for a whole organization\. Set XAI_TEAM_ID/);
  const { summary, hello } = await run(asking({}), { XAI_TEAM_ID: (await state()).team });
  assert.deepEqual([summary.errors, hello.keys.length], [[], 3]);
});

test("reads US cents per key, model and minute, and the same per hour with the busiest minute", async () => {
  await control("inject", { key: "grok-app", model: "Imagine grok-imagine-video", usd: 3.5, minutesAgo: 5 });
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const hourly = { from: new Date(hour - 30 * 3_600_000).toISOString(), to: new Date(hour).toISOString() };
  const { summary, readings } = await run(asking({ minutes: lastHour(), hourly }));
  assert.deepEqual(summary.errors, []);
  const app = (await keyNamed("grok-app")).id;
  const of = (part, service) => part.series.find((s) => s.key === app && s.service === service).points;
  assert.ok(of(readings.minutes, "chat-grok-4.7").length >= 59);
  assert.ok(of(readings.minutes, "chat-grok-4.7").every(([, cents]) => cents === 5));
  assert.deepEqual(of(readings.minutes, "imagine-grok-imagine-video").map(([, cents]) => cents), [350]);
  assert.equal(of(readings.hourly, "chat-grok-4.7").length, 30);
  assert.deepEqual(of(readings.hourly, "chat-grok-4.7")[0].slice(1), [300, 5, 0]);
});

test("an answer that hit xAI's limit is asked for again in smaller parts, and never sent half", async () => {
  await control("limit", { points: 40 });
  const { summary, readings } = await run(asking({ minutes: lastHour() }));
  assert.deepEqual(summary.errors, []);
  assert.equal(readings.minutes.series.length, 2);
  assert.ok(readings.minutes.series.every((s) => s.points.length >= 59));
  await control("limit", { points: 1 });
  const cut = await run(asking({ minutes: lastHour() }));
  assert.match(cut.summary.errors[0], /cut off even for five minutes/);
  assert.equal(cut.readings.minutes, undefined, "unknown minutes aren't reported as zero");
});

test("a signed block disables the key and nothing else on it; the matching restore enables it again", async () => {
  const r = await ref("batch-labels");
  const before = await keyNamed("batch-labels");
  const block = command("block", r);
  const blocked = await run(asking({}, [block]));
  assert.deepEqual([blocked.results[0].ok, blocked.results[0].method], [true, "disabled"]);
  assert.deepEqual([await chat("batch-labels"), await chat("grok-app")], [403, 200]);
  assert.deepEqual([ledger().blocks[r.uid].incidentId, ledger().blocks[r.uid].before], [block.incidentId, { disabled: false }]);
  assert.equal(fs.statSync(path.join(dir, "xai-ledger.json")).mode & 0o777, 0o600);

  assert.equal((await run(asking({}, [command("restore", r)]))).results[0].reason, "not-blocked-by-this-incident");
  assert.equal((await run(asking({}, [command("block", r)]))).results[0].reason, "already-blocked");
  const back = await run(asking({}, [command("restore", r, block.incidentId)]));
  assert.equal(back.results[0].ok, true);
  assert.equal(await chat("batch-labels"), 200);
  assert.deepEqual({ ...(await keyNamed("batch-labels")), modified: "" }, { ...before, modified: "" });
  const kinds = new Set((await calls()).map((c) => c.replace(/[0-9a-f-]{36}/, "…")));
  assert.deepEqual([...kinds].sort(), ["GET /auth/management-keys/validation", "GET /auth/teams/…/api-keys", "PUT /auth/api-keys/…"], "and it calls nothing else");
});

test("leaves a key off that someone else disabled, and nothing runs in dry run", async () => {
  const r = await ref("old-prototype");
  const { results } = await run(asking({}, [command("block", r), command("restore", r)]));
  assert.match(results[0].error, /^The key is already disabled/);
  assert.equal(results[1].reason, "not-blocked-by-this-incident");
  assert.equal((await keyNamed("old-prototype")).disabled, true);
  assert.equal((await run(asking({}, [command("block", await ref("grok-app"))]), { KEYLL_MODE: "dry-run" })).results[0].reason, "dry-run");
  assert.ok(!(await calls()).some((c) => c.startsWith("PUT")));
});

test("a key that someone enabled by hand after a block can be blocked again", async () => {
  const r = await ref("grok-app");
  await run(asking({}, [command("block", r)]));
  await fetch(`${emu.url}/auth/api-keys/${r.uid}`, { method: "PUT", headers: { Authorization: `Bearer ${(await state()).management}` }, body: JSON.stringify({ apiKey: { disabled: false }, fieldMask: "disabled" }) });
  const second = command("block", r);
  assert.equal((await run(asking({}, [second]))).results[0].ok, true);
  assert.equal(ledger().blocks[r.uid].incidentId, second.incidentId);
});

test("the secret in the answer to a change goes nowhere: not to Keyll, the log or the ledger", async () => {
  const r = await ref("grok-app");
  const written = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => (written.push(String(chunk)), write.call(process.stdout, chunk, ...rest));
  const keyll = asking({ minutes: lastHour() }, [command("block", r)]);
  try {
    assert.equal((await run(keyll)).results[0].ok, true);
  } finally {
    process.stdout.write = write;
  }
  const everything = JSON.stringify(keyll.sent) + written.join("") + JSON.stringify(ledger());
  const { keys, management } = await state();
  for (const secret of [management, ...keys.map((k) => k.secret)]) assert.ok(!everything.includes(secret) && !everything.includes(`...${secret.slice(-4)}`));
});

test("backs off on 429", async () => {
  await control("ratelimit", { count: 2, retryAfter: 0 });
  assert.deepEqual((await run(asking({}))).summary.errors, []);
});
