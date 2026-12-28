/** The Resend provider against its emulator. */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { createResendProvider } from "../src/providers/resend.mjs";
import { runOnce } from "../src/run.mjs";
import { baseEnv, command, fakeKeyll, post, startEmulator, tempDir, trusted } from "./helpers.mjs";

let emu;
let dir;
before(async () => (emu = await startEmulator("resend")));
after(() => emu.stop());
beforeEach(async () => {
  await post(`${emu.url}/_emulator/reset`, {});
  dir = tempDir();
});

const keys = async () => (await (await fetch(`${emu.url}/_emulator/keys`)).json()).keys;
const keyNamed = async (name) => (await keys()).find((k) => k.name === name);
const ref = async (name) => ({ uid: (await keyNamed(name)).id, keyId: (await keyNamed(name)).id });
async function send(name, count) {
  const t = (await keyNamed(name)).token;
  for (let i = 0; i < count; i++) await fetch(`${emu.url}/emails`, { method: "POST", headers: { Authorization: `Bearer ${t}` }, body: "{}" });
}
async function deps(env = {}) {
  const config = loadConfig({ ...baseEnv(dir), KEYLL_PROVIDER: "resend", KEYLL_RESEND_API_URL: emu.url, RESEND_API_KEY: (await keyNamed("keyll-watcher")).token, ...env });
  return { config, provider: createResendProvider(config), trusted };
}

test("first read only marks where the log ends; later reads send each send's time, status and count, never contents", async () => {
  const first = fakeKeyll({ hello: () => ({ requests: { logs: { after: null } }, commands: [] }) });
  await runOnce({ ...(await deps()), keyll: first });
  const latestId = first.sent.readings[0].logs.latestId;
  assert.equal(first.sent.readings[0].logs.entries.length, 0);
  await send("newsletter", 3);
  const t = (await keyNamed("newsletter")).token;
  await fetch(`${emu.url}/emails/batch`, { method: "POST", headers: { Authorization: `Bearer ${t}` }, body: JSON.stringify([{}, {}, {}, {}]) });
  const next = fakeKeyll({ hello: () => ({ requests: { logs: { after: latestId } }, commands: [] }) });
  await runOnce({ ...(await deps()), keyll: next });
  const logs = next.sent.readings[0].logs;
  const sends = logs.entries.filter((e) => e.method === "POST");
  assert.equal(sends.length, 4);
  assert.deepEqual(sends.map((e) => e.count), [1, 1, 1, 4]);
  const newsletterId = (await keyNamed("newsletter")).id;
  assert.ok(logs.keys.find((k) => k.key === newsletterId).lastUsedAt);
  const sent = JSON.stringify(next.sent);
  assert.ok(!sent.includes("someone@example.com") && !sent.includes("private"));
  for (const k of await keys()) assert.ok(!sent.includes(k.token));
});

test("deleting is off unless allowed locally, and the watcher's own key is never deleted", async () => {
  const newsletter = await ref("newsletter");
  const off = fakeKeyll({ hello: () => ({ requests: {}, commands: [command("block", newsletter)] }) });
  await runOnce({ ...(await deps()), keyll: off });
  assert.equal(off.sent.results[0].reason, "destructive-not-allowed");
  assert.ok(await keyNamed("newsletter"));

  const on = fakeKeyll({ hello: () => ({ requests: {}, commands: [command("block", newsletter)] }) });
  await runOnce({ ...(await deps({ KEYLL_ALLOW_DELETE: "true" })), keyll: on });
  assert.equal(on.sent.results[0].method, "deleted");
  assert.equal(await keyNamed("newsletter"), undefined);

  // The watcher learns its own key from its own requests in the log, then refuses to delete it.
  const learn = fakeKeyll({ hello: () => ({ requests: { logs: { after: "start" } }, commands: [] }) });
  await runOnce({ ...(await deps({ KEYLL_ALLOW_DELETE: "true" })), keyll: learn });
  const own = await ref("keyll-watcher");
  const self = fakeKeyll({ hello: () => ({ requests: { logs: { after: "start" } }, commands: [command("block", own)] }) });
  await runOnce({ ...(await deps({ KEYLL_ALLOW_DELETE: "true" })), keyll: self });
  assert.equal(self.sent.results[0].reason, "watcher-key");
  assert.ok(await keyNamed("keyll-watcher"));
});

/** An account with exactly this many keys, and what the watcher needs to read it. */
async function account(count, env) {
  const d = await deps(env);
  await post(`${emu.url}/_emulator/key-count`, { count });
  await post(`${emu.url}/_emulator/key-pages`, {});
  return d;
}
const pages = (body) => post(`${emu.url}/_emulator/key-pages`, body);
const listed = async () => (await (await fetch(`${emu.url}/_emulator/listed`)).json()).requests;
const ids = (list) => list.map((k) => k.uid ?? k.key ?? k.id).sort();

for (const [count, requests] of [[0, 1], [100, 1], [101, 2], [250, 3]])
  test(`an account with ${count} keys is read whole, in ${requests} page(s)`, async () => {
    const d = await account(count);
    const keyll = fakeKeyll({ hello: () => ({ requests: { logs: { after: null } }, commands: [] }) });
    const summary = await runOnce({ ...d, keyll });
    const real = ids(await keys());
    assert.equal(real.length, count);
    assert.deepEqual(summary.errors, []);
    assert.deepEqual(ids(keyll.sent.hellos[0].keys), real);
    assert.deepEqual(ids(keyll.sent.readings[0].logs.keys), real, "last-use times for every key too");
    const asked = await listed();
    assert.equal(asked.length, requests);
    assert.ok(asked.every((q, i) => q.limit === "100" && !!q.after === i > 0), "always a limit, and a cursor after the first page");
  });

const full = (from) => ({ object: "list", has_more: true, data: Array.from({ length: 100 }, (_, i) => ({ id: `k-${from + i}`, name: "x", created_at: "", last_used_at: null })) });
for (const [what, answers, said] of [
  ["a 500 that stays", { pages: [null], then: { status: 500 } }, /returned 500/],
  ["a 429 that stays", { pages: [null, null], then: { status: 429 } }, /returned 429/],
  ["a 403", { pages: [null, { status: 403 }] }, /returned 403/],
  ["a page without a list", { pages: [null, { status: 200, body: { object: "list" } }] }, /returned 200, but the key list is incomplete/],
  ["an empty page that promises more", { pages: [null, { status: 200, body: { object: "list", has_more: true, data: [] } }] }, /no new ones/],
  ["the same page again and again", { then: { status: 200, body: full(0) } }, /no new ones/],
])
  test(`a failing page never looks like deleted keys: ${what}`, async () => {
    const d = await account(250, { KEYLL_ALLOW_DELETE: "true" });
    // On the last page, so it's one of the keys the watcher didn't get to see.
    const target = (await keys())[1];
    const block = command("block", { uid: target.id, keyId: target.id });
    const answer = { hello: () => ({ requests: { logs: { after: null } }, commands: [block] }) };
    await pages(answers);
    const failed = fakeKeyll(answer);
    await runOnce({ ...d, keyll: failed });
    const [hello] = failed.sent.hellos;
    assert.deepEqual(hello.keys, [], "no part of the list");
    assert.equal(hello.errors.length, 1);
    assert.match(hello.errors[0], /^Couldn't list keys: GET /, "Keyll removes no key when a heartbeat has an error");
    assert.match(hello.errors[0], said);
    assert.deepEqual(failed.sent.readings, []);
    assert.deepEqual(failed.sent.results, [], "the command isn't answered with unknown-key");
    assert.equal((await keys()).length, 250);

    // The next run gets the same command again, and the whole list.
    await pages({});
    const next = fakeKeyll(answer);
    await runOnce({ ...d, keyll: next });
    assert.equal(next.sent.hellos[0].keys.length, 250);
    assert.deepEqual(next.sent.hellos[0].errors, []);
    assert.equal(next.sent.results[0].method, "deleted");
    assert.equal((await keys()).length, 249);
  });

test("a page that fails once is asked for again", async () => {
  const d = await account(250);
  await pages({ pages: [null, { status: 500 }, null, { status: 429 }] });
  const keyll = fakeKeyll();
  await runOnce({ ...d, keyll });
  assert.deepEqual(keyll.sent.hellos[0].errors, []);
  assert.equal(new Set(ids(keyll.sent.hellos[0].keys)).size, 250);
  assert.equal((await listed()).length, 5);
});

test("a full page without has_more isn't taken for the last one", async () => {
  const d = await account(1);
  const { has_more: _, ...page } = full(0);
  await pages({ pages: [{ status: 200, body: page }] });
  assert.equal((await d.provider.listKeys()).length, 101);
});

test("after a delete every page is read: a key that's still there, or a page that fails, is not a deleted key", async () => {
  const run = async (setup) => {
    await post(`${emu.url}/_emulator/reset`, {});
    dir = tempDir();
    const d = await account(250, { KEYLL_ALLOW_DELETE: "true" });
    const target = (await keys())[1];
    await setup();
    const keyll = fakeKeyll({ hello: () => ({ requests: {}, commands: [command("block", { uid: target.id, keyId: target.id })] }) });
    await runOnce({ ...d, keyll });
    return keyll.sent.results[0];
  };
  const kept = await run(() => post(`${emu.url}/_emulator/keep-deleted`, {}));
  assert.equal(kept.ok, false);
  assert.match(kept.error, /^Resend accepted the delete, but the key is still listed/);
  // The first three pages are the listing at the start of the run.
  const unread = await run(() => pages({ pages: [null, null, null, null, { status: 200, body: {} }] }));
  assert.equal(unread.ok, false);
  assert.match(unread.error, /^Key update returned, but the watcher couldn't read the key afterwards\. The watcher isn't sure/, "the wording Keyll reads as not confirmed");
  assert.equal((await run(() => {})).method, "deleted");
});
