/**
 * What the watcher does when a provider's answer to a change gets lost: for every provider, a real run against its emulator
 * with a network in between that fails in one particular way.
 *
 *   lost      the change goes through, the connection drops, and every further try gets a 429
 *   dropped   the connection drops before the change arrives, and every further try gets a 429
 *   blind     like lost, and from then on the key can't be read either
 *   refused   a plain 403, while somebody else switches the key off at the same moment
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { createProvider } from "../src/providers/index.mjs";
import { runOnce } from "../src/run.mjs";
import { baseEnv, command, fakeKeyll, post, startEmulator, tempDir, trusted } from "./helpers.mjs";

const json = { "Content-Type": "application/json" };
const ask = (url, method, headers, body) => fetch(url, { method, headers: { ...json, ...headers }, body: JSON.stringify(body) }).then(async (r) => assert.equal(r.status, 200, await r.text()));
const named = (s, name) => s.keys.find((k) => k.name === name);

/** Per provider: its settings, a key, whether that key is off, and how a person switches it in the provider's console. */
const PROVIDERS = {
  anthropic: {
    env: (url, s) => ({ KEYLL_ANTHROPIC_API_URL: url, ANTHROPIC_ADMIN_KEY: named(s, "keyll-watcher").secret }),
    key: "production-app",
    uid: (k) => k.id,
    off: (k) => k.status === "inactive",
    byHand: (url, s, k, off) => ask(`${url}/v1/organizations/api_keys/${k.id}`, "POST", { "x-api-key": named(s, "keyll-watcher").secret, "anthropic-version": "2023-06-01" }, { status: off ? "inactive" : "active" }),
  },
  openrouter: {
    env: (url, s) => ({ KEYLL_OPENROUTER_API_URL: `${url}/api`, OPENROUTER_MANAGEMENT_KEY: s.management }),
    key: "production",
    uid: (k) => k.hash,
    off: (k) => k.disabled,
    byHand: (url, s, k, off) => ask(`${url}/api/v1/keys/${k.hash}`, "PATCH", { Authorization: `Bearer ${s.management}` }, { disabled: off }),
  },
  elevenlabs: {
    env: (url, s) => ({ KEYLL_ELEVENLABS_API_URL: url, ELEVENLABS_ADMIN_KEY: named(s, "keyll-watcher").secret }),
    key: "voice-app",
    uid: (k) => k.id,
    off: (k) => k.disabled,
    byHand: (url, s, k, off) => ask(`${url}/v1/service-accounts/${k.account}/api-keys/${k.id}`, "PATCH", { "xi-api-key": named(s, "keyll-watcher").secret }, { is_enabled: !off, name: k.name }),
  },
  xai: {
    env: (url, s) => ({ KEYLL_XAI_API_URL: url, XAI_MANAGEMENT_KEY: s.management }),
    key: "grok-app",
    uid: (k) => k.id,
    off: (k) => k.disabled,
    byHand: (url, s, k, off) => ask(`${url}/auth/api-keys/${k.id}`, "PUT", { Authorization: `Bearer ${s.management}` }, { apiKey: { disabled: off }, fieldMask: "disabled" }),
  },
  bedrock: {
    env: (url, s) => ({ KEYLL_AWS_API_URL: url, AWS_ACCESS_KEY_ID: s.watcher.accessKeyId, AWS_SECRET_ACCESS_KEY: s.watcher.secretAccessKey, BEDROCK_REGIONS: "us-east-1" }),
    key: "chatbot",
    uid: (k) => k.uid,
    off: (k) => k.disabled,
    byHand: async (url, s, k, off) => void (await post(`${url}/_emulator/status`, { id: k.credentials[0].id, status: off ? "Inactive" : "Active" })),
  },
  openai: {
    env: (url, s) => ({ KEYLL_OPENAI_API_URL: url, OPENAI_ADMIN_KEY: s.admin, KEYLL_OPENAI_BLOCK: "recorded-scopes" }),
    key: "mobile-app",
    uid: (k) => k.id,
    off: (k) => k.scopes.join() === "api.all.read",
    byHand: async (url, s, k, off) => void (await post(`${url}/_emulator/scopes`, { key: k.name, scopes: off ? ["api.all.read"] : ["api.model.request"] })),
  },
  gcp: {
    env: (url) => ({ GCP_PROJECT: "keyll-e2e", KEYLL_GCP_MONITORING_URL: url, KEYLL_GCP_APIKEYS_URL: url, KEYLL_GCP_METADATA_URL: url }),
    find: (s) => s.keys.find((k) => k.displayName === "places-server"),
    uid: (k) => k.uid,
    keyId: (k) => k.name.split("/").pop(),
    off: (k) => JSON.stringify(k.restrictions).includes("192.0.2.1"),
  },
  resend: {
    env: (url, s) => ({ KEYLL_RESEND_API_URL: url, RESEND_API_KEY: named(s, "keyll-watcher").token, KEYLL_ALLOW_DELETE: "true" }),
    key: "newsletter",
    uid: (k) => k.id,
    off: (k) => !k,
  },
};
/** Everything that isn't a change. ElevenLabs and xAI read their usage reports with a POST, and AWS reads everything with one. */
const reads = (req, body) => req.method === "GET" || /\/(analytics|billing)\//.test(req.url) || (req.url.includes("amazonaws.com") && !body.includes("Action=Update"));

const emulators = {};
before(async () => void (await Promise.all(Object.keys(PROVIDERS).map(async (p) => (emulators[p] = await startEmulator(p))))));
after(() => Object.values(emulators).forEach((e) => e.stop()));

/** One account with a fresh watcher, and the network between them. */
async function world(name) {
  const p = PROVIDERS[name];
  const { url } = emulators[name];
  await post(`${url}/_emulator/reset`, {});
  const state = async () => (await fetch(`${url}/_emulator/keys`)).json();
  const find = p.find || ((s) => named(s, p.key));
  const first = await state();
  const target = find(first);
  const network = { mode: "pass", changes: 0, onlyChange: null };
  const proxy = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const isRead = reads(req, body.toString());
    const answer = (status, text, headers = {}) => res.writeHead(status, { ...json, ...headers }).end(text);
    const forward = async () => {
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["host", "connection", "content-length"].includes(k)));
      return fetch(`${url}${req.url}`, { method: req.method, headers: { ...headers, "x-forwarded-host": req.headers.host }, body: body.length ? body : undefined });
    };
    const pass = async () => {
      const r = await forward();
      answer(r.status, await r.text());
    };
    if (isRead) return network.mode === "blind" && network.changes ? answer(403, '{"error":{"message":"No access"}}') : pass();
    network.changes++;
    // A network that only fails for one of several changes. Its further tries carry the same body.
    const failing = network.onlyChange === null || (network.failingBody ??= network.changes === network.onlyChange ? body.toString() : null) === body.toString();
    if (network.mode === "pass" || !failing) return pass();
    if (network.mode === "refused") {
      await p.byHand(url, first, target, true);
      return answer(403, '{"error":{"message":"Permission denied"}}');
    }
    if (network.tried) return answer(429, '{"error":{"message":"Slow down"}}', { "retry-after": "0" });
    network.tried = true;
    if (network.mode !== "dropped") await (await forward()).text();
    return req.socket.destroy();
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const dir = tempDir();
  const config = loadConfig({ ...baseEnv(dir), KEYLL_PROVIDER: name, ...p.env(`http://127.0.0.1:${proxy.address().port}`, first) });
  const ref = { uid: p.uid(target), keyId: (p.keyId || p.uid)(target) };
  const file = path.join(dir, `${name}-ledger.json`);
  const w = {
    network,
    ref,
    state,
    config,
    isOff: async () => p.off(find(await state())),
    byHand: (off) => p.byHand(url, first, target, off),
    ledger: () => JSON.parse(fs.readFileSync(file, "utf8")),
    /** Lets time pass for the records. */
    later: (minutes) => {
      const st = w.ledger();
      for (const b of Object.values(st.blocks)) b.blockedAt = new Date(Date.parse(b.blockedAt) - minutes * 60_000).toISOString();
      fs.writeFileSync(file, JSON.stringify(st));
    },
    /** One run, as a new process: only the ledger stays. Returns the heartbeat's key and the answer to the command. */
    run: async (mode = "pass", cmd = null) => {
      Object.assign(network, { mode, changes: 0, tried: false, failingBody: undefined });
      const keyll = fakeKeyll({ hello: () => ({ requests: {}, commands: cmd ? [cmd] : [] }) });
      await runOnce({ config, provider: createProvider(config), keyll, trusted });
      return { key: keyll.sent.hellos[0].keys.find((k) => k.uid === ref.uid), result: keyll.sent.results[0] };
    },
    stop: () => {
      proxy.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return w;
}
const inWorld = (name, run) => async () => {
  const w = await world(name);
  try {
    await run(w);
  } finally {
    w.stop();
  }
};
/** The tests of one provider share its emulator, so they run one after another. The providers run side by side. */
const tests = new Map(Object.keys(PROVIDERS).map((name) => [name, []]));
const check = (name, title, run) => tests.get(name).push([title, run]);
const REVERSIBLE = ["anthropic", "openrouter", "elevenlabs", "xai", "bedrock", "openai", "gcp"];
const LEDGER = ["anthropic", "openrouter", "elevenlabs", "xai", "bedrock"];
const UNSURE = /The watcher isn't sure if the key is off$/;

for (const name of REVERSIBLE)
  check(name, `the block went through and its answer got lost: it's reported as done, and Restore works`, inWorld(name, async (w) => {
    const block = command("block", w.ref);
    const { result } = await w.run("lost", block);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(w.network.changes > 1, "the watcher tried again");
    assert.equal(await w.isOff(), true);
    assert.equal((await w.run()).key.blocked.incidentId, block.incidentId, "the next heartbeat carries the marker");
    assert.equal((await w.run("pass", command("restore", w.ref, block.incidentId))).result.ok, true);
    assert.equal(await w.isOff(), false);
  }));

for (const name of LEDGER)
  check(name, `the block never arrived: no record stays, it doesn't count against the hourly limit, and the next block works`, inWorld(name, async (w) => {
    const { result } = await w.run("dropped", command("block", w.ref));
    assert.equal(result.ok, false);
    assert.match(result.error, /returned 429: Slow down$/);
    assert.equal(await w.isOff(), false);
    assert.deepEqual([w.ledger().blocks, w.ledger().recent], [{}, []]);
    assert.equal((await w.run("pass", command("block", w.ref))).result.ok, true);
  }));

for (const name of [...LEDGER, "openai"])
  check(name, `the answer got lost and the key can't be read: the watcher says it isn't sure, and Restore still works`, inWorld(name, async (w) => {
    const block = command("block", w.ref);
    const { result } = await w.run("blind", block);
    assert.equal(result.ok, false);
    assert.match(result.error, UNSURE);
    assert.equal(w.ledger().blocks[w.ref.uid].unsure, true);
    if (name !== "openai") {
      const { key } = await w.run();
      assert.equal(key.blocked.incidentId, block.incidentId);
      assert.equal(w.ledger().blocks[w.ref.uid].unsure, undefined, "the next list settles it");
    }
    assert.equal((await w.run("pass", command("restore", w.ref, block.incidentId))).result.ok, true);
    assert.equal(await w.isOff(), false);
  }));

for (const name of [...LEDGER, "openai"])
  check(name, `refused, while somebody else switched the key off: that isn't this watcher's block, and Restore leaves it off`, inWorld(name, async (w) => {
    const block = command("block", w.ref);
    const { result } = await w.run("refused", block);
    assert.match(result.error, /returned 403: Permission denied$/);
    assert.deepEqual(w.ledger().blocks, {});
    assert.equal((await w.run("pass", command("restore", w.ref, block.incidentId))).result.reason, "not-blocked-by-this-incident");
    assert.equal(await w.isOff(), true);
  }));

for (const name of LEDGER)
  check(name, `switched on by hand after a block, and off again later by somebody: Restore leaves it off`, inWorld(name, async (w) => {
    const block = command("block", w.ref);
    assert.equal((await w.run("pass", block)).result.ok, true);
    await w.byHand(false);
    assert.ok((await w.run()).key.blocked, "for ten minutes a list may still be old");
    w.later(11);
    assert.equal((await w.run()).key.blocked, null, "a key that works isn't blocked");
    await w.byHand(true);
    assert.equal((await w.run()).key.blocked, null, "and whoever switched it off now wasn't the watcher");
    const { result } = await w.run("pass", command("restore", w.ref, block.incidentId));
    assert.deepEqual([result.ok, result.reason], [false, "switched-off-since"]);
    assert.equal(await w.isOff(), true);
  }));

for (const name of LEDGER)
  check(name, `a block nobody was sure about that never happened: once that's clear, Restore can't undo somebody else's`, inWorld(name, async (w) => {
    const block = command("block", w.ref);
    await w.run("blind", block);
    await w.byHand(false);
    // As if the change had never arrived: the record says unsure, and the key works.
    assert.equal(w.ledger().blocks[w.ref.uid].unsure, true);
    w.later(11);
    assert.equal((await w.run()).key.blocked, null);
    await w.byHand(true);
    assert.equal((await w.run("pass", command("restore", w.ref, block.incidentId))).result.ok, false);
    assert.equal(await w.isOff(), true);
  }));

for (const name of LEDGER)
  check(name, `the answer to a restore got lost: it's reported as done, and the key can be blocked again`, inWorld(name, async (w) => {
    const block = command("block", w.ref);
    await w.run("pass", block);
    assert.equal((await w.run("lost", command("restore", w.ref, block.incidentId))).result.ok, true);
    assert.equal(await w.isOff(), false);
    assert.deepEqual(w.ledger().blocks, {});
    assert.equal((await w.run("pass", command("block", w.ref))).result.ok, true);
  }));

check("openai", "nothing shows whether the block arrived: the record stays, and a second block and Restore keep the right permissions", inWorld("openai", async (w) => {
  const scopes = async () => named(await w.state(), "mobile-app").scopes;
  const original = await scopes();
  const first = await w.run("dropped", command("block", w.ref));
  assert.match(first.result.error, UNSURE);
  assert.deepEqual(await scopes(), original);
  const second = command("block", w.ref);
  assert.equal((await w.run("pass", second)).result.ok, true, "a record nobody is sure about doesn't stand in the way");
  assert.deepEqual(await scopes(), ["api.all.read"]);
  assert.equal((await w.run("pass", command("restore", w.ref, second.incidentId))).result.ok, true);
  assert.deepEqual(await scopes(), original);
}));

check("openai", "permissions that a person set after the block stay, also when the block's answer got lost", inWorld("openai", async (w) => {
  const block = command("block", w.ref);
  assert.equal((await w.run("lost", block)).result.ok, true);
  await w.byHand(false);
  const { result } = await w.run("pass", command("restore", w.ref, block.incidentId));
  assert.deepEqual([result.ok, result.note], [true, "changed-outside-keyll"]);
  assert.deepEqual(named(await w.state(), "mobile-app").scopes, ["api.model.request"]);
}));

check("resend", "the key is deleted and the answer got lost: reported as done. If the delete never arrived, no record stays", inWorld("resend", async (w) => {
  const dropped = await w.run("dropped", command("block", w.ref));
  assert.match(dropped.result.error, /returned 429: Slow down$/);
  assert.equal(await w.isOff(), false);
  assert.deepEqual([w.ledger().blocks, w.ledger().recent], [{}, []]);
  const { result } = await w.run("lost", command("block", w.ref));
  assert.deepEqual([result.ok, result.method], [true, "deleted"]);
  assert.equal(await w.isOff(), true);
}));

/** A user with two active keys and one that was off before. */
const several = (run) =>
  inWorld("bedrock", async (w) => {
    const analytics = named(await w.state(), "analytics");
    w.ref = { uid: analytics.uid, keyId: analytics.uid };
    const ids = analytics.credentials.map((c) => c.id);
    const statuses = async () => named(await w.state(), "analytics").credentials.map((c) => c.status);
    assert.deepEqual(await statuses(), ["Active", "Inactive", "Active"]);
    await run(w, ids, statuses);
  });

for (const which of [1, 2])
  check("bedrock", `two keys: the answer for key ${which} got lost: both are off and saved, and Restore brings back both, not the third`, several(async (w, ids, statuses) => {
    w.network.onlyChange = which;
    const block = command("block", w.ref);
    assert.equal((await w.run("lost", block)).result.ok, true);
    assert.deepEqual(await statuses(), ["Inactive", "Inactive", "Inactive"]);
    assert.deepEqual(w.ledger().blocks[w.ref.uid].savedKeys, [ids[0], ids[2]]);
    w.network.onlyChange = null;
    assert.equal((await w.run("pass", command("restore", w.ref, block.incidentId))).result.ok, true);
    assert.deepEqual(await statuses(), ["Active", "Inactive", "Active"]);
  }));

check("bedrock", "two keys: one change never arrived: the other key still goes off, only that one is saved, and the error is reported", several(async (w, ids, statuses) => {
  w.network.onlyChange = 1;
  const { result } = await w.run("dropped", command("block", w.ref));
  assert.match(result.error, /returned 429: Slow down$/);
  assert.deepEqual(await statuses(), ["Active", "Inactive", "Inactive"]);
  assert.deepEqual(w.ledger().blocks[w.ref.uid].savedKeys, [ids[2]]);
}));

check("bedrock", "two keys, neither can be read afterwards: both are saved as unsure, and Restore brings back both, not the third", several(async (w, ids, statuses) => {
  const block = command("block", w.ref);
  const { result } = await w.run("blind", block);
  assert.match(result.error, UNSURE);
  const record = w.ledger().blocks[w.ref.uid];
  assert.equal(record.unsure, true);
  assert.ok(record.savedKeys.includes(ids[0]) && !record.savedKeys.includes(ids[1]));
  await w.run("pass", command("restore", w.ref, block.incidentId));
  assert.deepEqual(await statuses(), ["Active", "Inactive", "Active"]);
}));

check("bedrock", "two keys: one switched on by hand after the block and off again by somebody: Restore brings back only the other", several(async (w, ids, statuses) => {
  const block = command("block", w.ref);
  await w.run("pass", block);
  const hand = (status) => post(`${emulators.bedrock.url}/_emulator/status`, { id: ids[0], status });
  await hand("Active");
  w.later(11);
  await w.run();
  await hand("Inactive");
  assert.equal((await w.run("pass", command("restore", w.ref, block.incidentId))).result.ok, true);
  assert.deepEqual(await statuses(), ["Inactive", "Inactive", "Active"]);
}));

describe("an answer that got lost", { concurrency: true }, () => {
  for (const [name, list] of tests)
    describe(name, { concurrency: false }, () => {
      for (const [title, run] of list) test(title, run);
    });
});
