/** The ElevenLabs provider against its emulator. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { bucketTime, createElevenLabsProvider, hintMatches, usageRows } from "../src/providers/elevenlabs.mjs";
import { runOnce } from "../src/run.mjs";
import { baseEnv, command, fakeKeyll, lastHour, post, startEmulator, tempDir, trusted } from "./helpers.mjs";

let emu;
let dir;
before(async () => (emu = await startEmulator("elevenlabs")));
after(() => emu.stop());
beforeEach(async () => {
  await control("reset");
  dir = tempDir();
});

const control = (name, body = {}) => post(`${emu.url}/_emulator/${name}`, body);
const keys = async () => (await (await fetch(`${emu.url}/_emulator/keys`)).json()).keys;
const keyNamed = async (name) => (await keys()).find((k) => k.name === name);
const speak = async (name) => (await fetch(`${emu.url}/v1/text-to-speech/voice`, { method: "POST", headers: { "xi-api-key": (await keyNamed(name)).secret }, body: "{}" })).status;
const ref = async (name) => ({ uid: (await keyNamed(name)).id, keyId: (await keyNamed(name)).id });
const personal = async (name) => `unlisted-${(await keyNamed(name)).keyHash}`;
const calls = async () => (await fetch(`${emu.url}/_emulator/calls`)).json();
const ledger = () => JSON.parse(fs.readFileSync(path.join(dir, "elevenlabs-ledger.json"), "utf8"));

async function deps(env = {}) {
  const config = loadConfig({ ...baseEnv(dir), KEYLL_PROVIDER: "elevenlabs", KEYLL_ELEVENLABS_API_URL: emu.url, ELEVENLABS_ADMIN_KEY: (await keyNamed("keyll-watcher")).secret, ...env });
  return { config, provider: createElevenLabsProvider(config), trusted };
}
const asking = (requests, commands = []) => fakeKeyll({ hello: () => ({ requests, commands }) });
const run = async (keyll, env) => ({ summary: await runOnce({ ...(await deps(env)), keyll }), hello: keyll.sent.hellos[0], readings: keyll.sent.readings[0], results: keyll.sent.results });

test("lists service account keys by name, and personal keys as alert-only ones that only the usage report knows", async () => {
  const { summary, hello } = await run(asking({}));
  assert.deepEqual(summary.errors, []);
  assert.deepEqual([hello.unit, hello.capabilities], ["credits", { block: "disabled", restore: true }]);
  const laptop = await personal("laptop");
  assert.deepEqual(hello.keys.map((k) => k.displayName).sort(), [`Personal key ${laptop.slice(9, 17)}`, "keyll-watcher", "old-prototype", "podcast-jobs", "voice-app"].sort());
  const by = (uid) => hello.keys.find((k) => k.uid === uid);
  assert.equal(by(laptop).details.alertOnly, true);
  const voice = by((await keyNamed("voice-app")).id);
  assert.deepEqual([voice.details.disabled, voice.details.creditLimit, voice.details.projectName, voice.details.alertOnly], [false, null, "Backend", undefined]);
  assert.equal(by((await keyNamed("podcast-jobs")).id).details.creditLimit, 500_000);
  assert.equal(by((await keyNamed("old-prototype")).id).details.disabled, true);
  assert.deepEqual(hello.keys.filter((k) => k.self).map((k) => k.displayName), ["keyll-watcher"]);
});

test("reads credits per key, product and minute, and the same per hour with the busiest minute", async () => {
  await control("inject", { key: "voice-app", product: "dubbing", credits: 900, minutesAgo: 5 });
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const hourly = { from: new Date(hour - 30 * 3_600_000).toISOString(), to: new Date(hour).toISOString() };
  const { summary, readings } = await run(asking({ minutes: lastHour(), hourly }));
  assert.deepEqual(summary.errors, []);
  const voice = (await keyNamed("voice-app")).id;
  const of = (part, key, service) => part.series.find((s) => s.key === key && s.service === service)?.points;
  assert.ok(of(readings.minutes, voice, "text-to-speech").length >= 59);
  assert.ok(of(readings.minutes, voice, "text-to-speech").every(([, credits]) => credits === 200));
  assert.deepEqual(of(readings.minutes, voice, "dubbing").map(([, credits]) => credits), [900]);
  assert.ok(of(readings.minutes, await personal("laptop"), "text-to-speech").length >= 59, "a personal key's usage is watched too");
  const hours = of(readings.hourly, voice, "text-to-speech");
  assert.equal(hours.length, 30);
  assert.deepEqual(hours[0].slice(1), [12_000, 200, 0]);
  assert.ok(!readings.minutes.series.some((s) => s.service === "studio"), "usage on the website belongs to no key");
});

test("a signed block disables the key; the matching restore enables it again, with the same name and secret", async () => {
  const r = await ref("voice-app");
  const block = command("block", r);
  const blocked = await run(asking({}, [block]));
  assert.deepEqual([blocked.results[0].ok, blocked.results[0].method], [true, "disabled"]);
  assert.equal(await speak("voice-app"), 401);
  assert.equal(await speak("podcast-jobs"), 200);
  assert.deepEqual([ledger().blocks[r.uid].incidentId, ledger().blocks[r.uid].before], [block.incidentId, { enabled: true, name: "voice-app" }]);
  assert.equal(fs.statSync(path.join(dir, "elevenlabs-ledger.json")).mode & 0o777, 0o600);

  const wrong = await run(asking({}, [command("restore", r)]));
  assert.equal(wrong.results[0].reason, "not-blocked-by-this-incident");
  const back = await run(asking({}, [command("restore", r, block.incidentId)]));
  assert.equal(back.hello.keys.find((k) => k.uid === r.uid).blocked.incidentId, block.incidentId);
  assert.equal(back.results[0].ok, true);
  assert.equal(await speak("voice-app"), 200);
  assert.deepEqual([...new Set(await calls())].map((c) => c.replace(/api-keys\/.+/, "api-keys/…")).sort(), ["GET /v1/service-accounts", "PATCH /v1/service-accounts/sa_backend/api-keys/…", "POST /v1/workspace/analytics/query/usage-by-product-over-time"], "and it calls nothing else");
});

test("never blocks a personal key, its own key, or anything in dry run", async () => {
  const laptop = await personal("laptop");
  const own = await ref("keyll-watcher");
  const { results } = await run(asking({}, [command("block", { uid: laptop, keyId: laptop }), command("block", own)]));
  assert.deepEqual(results.map((r) => r.reason), ["alert-only-key", "watcher-key"]);
  const dry = await run(asking({}, [command("block", await ref("voice-app"))]), { KEYLL_MODE: "dry-run" });
  assert.equal(dry.results[0].reason, "dry-run");
  assert.ok(!(await calls()).some((c) => c.startsWith("PATCH")));
});

test("leaves a key off that someone else switched off, before the block or during it", async () => {
  const old = await run(asking({}, [command("block", await ref("old-prototype"))]));
  assert.match(old.results[0].error, /^The key is already disabled/);
  const r = await ref("voice-app");
  const block = command("block", r);
  await run(asking({}, [block]));
  await control("leak", { key: "voice-app" });
  const { results } = await run(asking({}, [command("restore", r, block.incidentId)]));
  assert.deepEqual([results[0].ok, results[0].reason], [false, "disabled-by-provider"]);
  assert.match(results[0].error, /exposed_publicly/);
  assert.equal((await keyNamed("voice-app")).disabled, true);
});

test("a key that someone enabled by hand after a block: a restore only forgets the block, and a new block works", async () => {
  const r = await ref("voice-app");
  const byHand = async () => fetch(`${emu.url}/v1/service-accounts/sa_backend/api-keys/${r.uid}`, { method: "PATCH", headers: { "xi-api-key": (await keyNamed("keyll-watcher")).secret }, body: JSON.stringify({ is_enabled: true, name: "voice-app" }) });
  const first = command("block", r);
  await run(asking({}, [first]));
  assert.equal((await run(asking({}, [command("block", r)]))).results[0].reason, "already-blocked");
  await byHand();
  const second = command("block", r);
  assert.equal((await run(asking({}, [second]))).results[0].ok, true);
  assert.equal(ledger().blocks[r.uid].incidentId, second.incidentId);
  await byHand();
  const { results } = await run(asking({}, [command("restore", r, second.incidentId)]));
  assert.deepEqual([results[0].ok, results[0].note], [true, "changed-outside-keyll"]);
});

test("without service accounts every key only gets alerts, and the watcher says it can't block", async () => {
  await control("plan", { serviceAccounts: false });
  const { summary, hello, readings } = await run(asking({ minutes: lastHour() }));
  assert.deepEqual(summary.errors, []);
  assert.equal(hello.capabilities.block, "none");
  assert.equal(hello.keys.length, 3);
  assert.ok(hello.keys.every((k) => k.details.alertOnly && /^Key [0-9a-f]{8}$/.test(k.displayName)));
  assert.ok(readings.minutes.series.length >= 3);
});

test("a refusal after it worked before is an error, not a shorter list", async () => {
  await run(asking({}));
  await control("plan", { serviceAccounts: false });
  const { summary, hello } = await run(asking({}));
  assert.match(summary.errors[0], /^Couldn't list keys: GET \S+\/v1\/service-accounts returned 403: Your plan doesn't include service accounts\./);
  assert.equal(hello.keys.length, 0);
});

test("a deleted service account key isn't mistaken for a personal key", async () => {
  await run(asking({}));
  const gone = await personal("podcast-jobs");
  await control("inject", { key: "podcast-jobs", product: "dubbing", credits: 10, minutesAgo: 3 });
  await control("remove", { key: "podcast-jobs" });
  const { hello } = await run(asking({}));
  assert.equal(hello.keys.length, 4);
  assert.ok(!hello.keys.some((k) => k.uid === gone));
});

test("a workspace billed by cost: the keys are listed, and the error says why there's no usage", async () => {
  await control("billing", { by: "cost" });
  const { summary, hello, readings } = await run(asking({ minutes: lastHour() }));
  assert.equal(hello.keys.length, 4);
  assert.match(summary.errors[0], /billed by cost\. .*no usage per minute for workspaces that are billed by cost instead of credits$/);
  assert.equal(readings.minutes, undefined, "unknown minutes aren't reported as zero");
});

test("an answer with columns it doesn't know is an error, never zero usage", async () => {
  await control("columns", { time: "bucket_start", credits: "something" });
  const { summary, readings } = await run(asking({ minutes: lastHour() }));
  assert.match(summary.errors[0], /other columns than expected: hashed_xi_api_key, product_type, something/);
  assert.equal(readings.minutes, undefined);
  assert.throws(() => usageRows({}), /no rows/);
  assert.deepEqual(usageRows({ columns: [], rows: [] }), []);
});

test("bucket times: with and without a time zone, seconds and milliseconds", () => {
  const t = Date.UTC(2026, 11, 28, 10, 5);
  for (const v of ["2026-12-28 10:05:00", "2026-12-28T10:05:00Z", "2026-12-28T11:05:00+01:00", t, t / 1000]) assert.equal(bucketTime(v), t, String(v));
  assert.equal(bucketTime("2026-12-28"), Date.UTC(2026, 11, 28));
});

test("recognises its own key by the end of the hint", () => {
  const secret = `sk_${"0".repeat(44)}9f2c`;
  for (const hint of ["sk_00...9f2c", "9f2c", "••••9f2c"]) assert.equal(hintMatches(hint, secret), true, hint);
  for (const hint of ["sk_00...1111", "", null, "...f2c"]) assert.equal(hintMatches(hint, secret), false, String(hint));
});

test("backs off on 429, and never sends a key string or a hint", async () => {
  await control("ratelimit", { count: 2, retryAfter: 0 });
  const keyll = asking({ minutes: lastHour() });
  const { summary } = await run(keyll);
  assert.deepEqual(summary.errors, []);
  const sent = JSON.stringify(keyll.sent);
  for (const k of await keys()) assert.ok(!sent.includes(k.secret) && !sent.includes(k.secret.slice(-4) + '"') && !sent.includes(`...${k.secret.slice(-4)}`));
});
