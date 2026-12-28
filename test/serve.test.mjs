/** The watcher as a service: one run for each POST, never two at once, a time limit, and errors that show. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runtimeOf } from "../src/config.mjs";
import { LIMIT_MS, createService } from "../src/serve.mjs";

async function withService(options, run) {
  const server = createService(options);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    await run((path = "/", method = "POST") => fetch(url + path, { method }).then(async (r) => ({ status: r.status, body: await r.json() })));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("each POST is one run, and nothing else starts one", () => {
  let runs = 0;
  return withService({ run: async () => (runs++, { errors: [] }) }, async (call) => {
    assert.deepEqual(await call(), { status: 200, body: { ok: true } });
    assert.equal((await call("/", "GET")).status, 405);
    assert.equal((await call("/run")).status, 404);
    assert.deepEqual(await call("/ready", "GET"), { status: 200, body: { ok: true } });
    assert.equal((await call()).status, 200);
    assert.equal(runs, 2);
  });
});

test("two calls at once: one runs, the other is refused, and the next one works again", () => {
  let runs = 0;
  let finish;
  return withService({ run: () => (runs++, new Promise((r) => (finish = () => r({ errors: [] })))) }, async (call) => {
    const first = call();
    while (!finish) await new Promise((r) => setTimeout(r, 5));
    assert.equal((await call()).status, 409);
    finish();
    assert.equal((await first).status, 200);
    finish = null;
    const next = call();
    while (!finish) await new Promise((r) => setTimeout(r, 5));
    finish();
    assert.equal((await next).status, 200);
    assert.equal(runs, 2);
  });
});

test("a run with errors, or one that crashes, answers 500 and says why. The one after it runs", () => {
  const results = [() => ({ errors: ["Couldn't list keys: 403", "Couldn't reach Keyll"] }), () => { throw new Error("boom"); }, () => ({ errors: [] })];
  return withService({ run: async () => results.shift()() }, async (call) => {
    assert.deepEqual(await call(), { status: 500, body: { error: "Couldn't list keys: 403; Couldn't reach Keyll" } });
    assert.deepEqual(await call(), { status: 500, body: { error: "boom" } });
    assert.equal((await call()).status, 200);
  });
});

test("a run that takes too long is answered and the process ends, so nothing of it is left", async () => {
  const exits = [];
  await withService({ run: () => new Promise(() => {}), limitMs: 40, exit: (code) => exits.push(code) }, async (call) => {
    const r = await call();
    assert.equal(r.status, 504);
    assert.match(r.body.error, /took longer than 0\.04 seconds and was stopped/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(exits, [1]);
  });
  assert.ok(LIMIT_MS < 55_000, "before Cloud Run's own timeout");
});

test("where it runs, from the names Cloud Run sets", () => {
  assert.equal(runtimeOf({ K_SERVICE: "keyll-watcher" }), "cloud-run-service");
  assert.equal(runtimeOf({ CLOUD_RUN_JOB: "keyll-watcher" }), "cloud-run-job");
  assert.equal(runtimeOf({}), "other");
});

const BIN = fileURLToPath(new URL("../bin/keyll-watcher.mjs", import.meta.url));

test("the real command: it won't start with missing settings, runs on POST, and finishes a run when it's told to stop", async () => {
  const bad = spawn("node", [BIN, "serve"], { env: { PATH: process.env.PATH, PORT: "0" } });
  assert.equal(await new Promise((r) => bad.on("exit", r)), 1);

  // A Keyll that answers slowly. There's no Google, so the run has an error, and Keyll hears about it.
  const hellos = [];
  const keyll = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    if (req.url === "/v1/watcher/hello") hellos.push(JSON.parse(body));
    if (req.url !== "/v1/watcher/hello") return res.writeHead(404).end("{}");
    setTimeout(() => res.end(JSON.stringify({ commands: [] })), 300);
  });
  await new Promise((r) => keyll.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${keyll.address().port}`;
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn("node", [BIN, "serve"], {
    env: { PATH: process.env.PATH, PORT: String(port), K_SERVICE: "keyll-watcher", KEYLL_URL: at, KEYLL_TOKEN: "kw_x", KEYLL_WATCHER_ID: "w", KEYLL_WORKSPACE_ID: "s", GCP_PROJECT: "p", GOOGLE_OAUTH_ACCESS_TOKEN: "t", KEYLL_GCP_APIKEYS_URL: at },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  try {
    while (!out.includes("waiting for Cloud Scheduler")) await new Promise((r) => setTimeout(r, 20));
    const call = fetch(`http://127.0.0.1:${port}/`, { method: "POST" });
    while (!hellos.length) await new Promise((r) => setTimeout(r, 5));
    const gone = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    const answer = await call;
    assert.equal(answer.status, 500);
    assert.match((await answer.json()).error, /Couldn't list keys/);
    assert.equal(await gone, 0);
    assert.equal(hellos[0].runtime, "cloud-run-service");
    assert.match(out, /"severity":"ERROR","message":"run finished"/);
  } finally {
    child.kill("SIGKILL");
    keyll.closeAllConnections();
    keyll.close();
  }
});
