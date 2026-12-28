/**
 * Runs install.sh against a stub gcloud that records its arguments, to check the exact commands it would
 * run and the permissions it grants. It doesn't prove they work on Google Cloud; only a real project does.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = `kw_${"a".repeat(43)}`;

/**
 * A gcloud that keeps state between calls and answers with Google's own error texts. Options:
 *   saLag       how many times a new service account "does not exist" after it was created
 *   builder     roles of Cloud Build's account. Without a fitting one, building from source fails
 *   builderLag  how many builds still fail after the role was granted
 *   deployError a deploy always fails with this
 *   deletedRole "undelete" (within 7 days) or "gone" (after that)
 *   hidden      "describe" doesn't find the deleted role either
 *   accounts    service accounts that exist already
 *   job         settings of the Cloud Run job of an earlier version, if there is one
 *   schedule    where the schedule points: "job" or "service"
 *   reached     the same for the check that comes before a move
 *   refused     Google's code for the last scheduled call: 16 is "not authenticated"
 *   runs        what the log says each time it's read: "" for no run yet. The last one stays
 *   once        { "start of a command": "error text" }, only the first time
 *   fail        { "start of a command": "error text" }, every time
 */
const FAKE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2), line = args.join(" "), dir = process.env.FAKE_DIR;
const o = JSON.parse(process.env.FAKE_OPTIONS), file = dir + "/state.json";
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { sa: Object.fromEntries((o.accounts || []).map((a) => [a, 0])), once: { ...o.once }, builder: o.builder || ["roles/editor"], lag: 0, job: o.job || null, service: false, schedule: o.schedule || null, check: false, runs: o.runs || ["INFO\t\t"], reached: o.reached || ["INFO\t\t"], role: o.deletedRole ? "deleted" : null };
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const fail = (text) => { save(); console.error("ERROR: (gcloud." + args.slice(0, 3).join(".") + ") " + text); process.exit(1); };
fs.appendFileSync(dir + "/calls.log", line + "\n");
for (const [start, text] of Object.entries(o.fail || {})) if (line.startsWith(start)) fail(text);
for (const [start, text] of Object.entries(state.once)) if (line.startsWith(start)) { delete state.once[start]; fail(text); }
if (args.includes("--data-file=-")) fs.appendFileSync(dir + "/stdin.log", fs.readFileSync(0, "utf8") + "\n");
if (line === "config get-value account") console.log("owner@example.com");
const usesAccount = line.match(/(keyll-(?:watcher|scheduler))@/);
if (line.startsWith("iam service-accounts create")) state.sa[args[3]] = o.saLag || 0;
else if (line.startsWith("run jobs describe")) { if (!state.job) fail("Cannot find job [keyll-watcher]."); if (args.includes("--flatten")) console.log(Object.entries(state.job).map((e) => e.join("=")).join("\n") + "\nKEYLL_TOKEN="); }
else if (line.startsWith("run jobs delete")) { if (!state.job) fail("Job [keyll-watcher] could not be found."); state.job = null; }
else if (line.startsWith("run services describe")) { if (!state.service) fail("Cannot find service [keyll-watcher]"); console.log("https://keyll-watcher-abc.a.run.app"); }
else if (line.startsWith("run services delete")) state.service = false;
else if (line.startsWith("scheduler jobs delete keyll-watcher-check")) { if (!state.check) fail("NOT_FOUND: Job not found."); state.check = false; }
else if (line.startsWith("scheduler jobs create http keyll-watcher-check")) state.check = true;
else if (line.startsWith("scheduler jobs describe") && line.includes("status.code")) console.log(o.refused || "");
else if (line.startsWith("scheduler jobs describe")) { if (!state.schedule) fail("NOT_FOUND: Job not found."); }
else if (line.startsWith("scheduler jobs delete")) state.schedule = null;
else if (line.startsWith("logging read")) { const said = line.includes("reached") ? state.reached : state.runs; console.log(said.length > 1 ? said.shift() : said[0]); }
else if (line.startsWith("projects describe")) console.log("123456789");
else if (line.startsWith("projects get-iam-policy")) console.log(state.builder.join("\n"));
else if (line.startsWith("iam roles describe")) { if (state.role === "deleted" && !o.hidden) console.log("True"); else if (state.role !== "live") fail("NOT_FOUND: The role named " + args[3] + " was not found."); }
else if (line.startsWith("iam roles undelete")) { if (o.deletedRole === "gone") fail("FAILED_PRECONDITION: You can't undelete the role."); state.role = "live"; }
else if (line.startsWith("iam roles update") && state.role === "deleted") fail("FAILED_PRECONDITION: You can't update a deleted role.");
else if (line.startsWith("iam roles create") && state.role) fail("FAILED_PRECONDITION: A role named keyllWatcher in projects/my-app-prod already exists and is in deleted state.");
else if (line.startsWith("iam service-accounts describe") && state.sa[args[3].split("@")[0]] !== undefined) console.log("ok");
else if (/ describe /.test(line)) fail("NOT_FOUND: Unknown service account");
else if (usesAccount) {
  const name = usesAccount[1], email = name + "@my-app-prod.iam.gserviceaccount.com";
  if (state.sa[name] === undefined) fail("NOT_FOUND: Unknown service account");
  if (state.sa[name]-- > 0)
    fail(line.startsWith("run deploy") ? "PERMISSION_DENIED: Permission 'iam.serviceaccounts.actAs' denied on service account " + email + " (or it may not exist)."
      : line.startsWith("iam service-accounts") ? "NOT_FOUND: Unknown service account" : "INVALID_ARGUMENT: Service account " + email + " does not exist.");
}
if (line.includes("--role roles/run.builder")) { state.builder.push("roles/run.builder"); state.lag = o.builderLag || 0; }
if (line.startsWith("run deploy")) {
  if (o.deployError) fail(o.deployError);
  const account = "123456789-compute@developer.gserviceaccount.com";
  if (args.includes("--source") && (!state.builder.some((r) => /builder|editor/.test(r)) || state.lag-- > 0))
    fail(o.oldBuildError
      ? "INVALID_ARGUMENT: could not resolve source: googleapi: Error 403: " + account + " does not have storage.objects.get access to the Google Cloud Storage object. Permission 'storage.objects.get' denied on resource (or it may not exist)., forbidden"
      : "PERMISSION_DENIED: Build failed because the default service account\nis missing required IAM permissions. could not resolve source: IAM permission denied for service account " + account + ".");
  // Google's rules for less than one CPU.
  if (!/--concurrency 1 .*--execution-environment gen1 --cpu-throttling/.test(line)) fail("spec.template.spec.containers.resources.limits.cpu: Invalid value specified for cpu. Total cpu < 1 is not supported with these settings.");
  state.service = true;
}
if (/^scheduler jobs (create|update) http keyll-watcher-every-minute/.test(line)) {
  if (line.includes(" create ") && state.schedule) fail("ALREADY_EXISTS: Job already exists.");
  if (!state.sa["keyll-scheduler"] && state.sa["keyll-scheduler"] !== 0 && !o.job) fail("NOT_FOUND: Unknown service account");
  state.schedule = line.includes("/jobs/keyll-watcher:run") ? "job" : "service";
}
save();
`;

/** Runs a script with the fake gcloud and a sleep that only writes down how long. */
function script(name, args, { env = {}, input = "", ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keyll-install-"));
  fs.writeFileSync(path.join(dir, "gcloud"), FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "sleep"), `#!/bin/sh\necho "$1" >> "${dir}/slept.log"\n`, { mode: 0o755 });
  const r = spawnSync("bash", [path.join(here, "..", name), ...args], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, KEYLL_TOKEN: TOKEN, TMPDIR: dir, FAKE_DIR: dir, FAKE_OPTIONS: JSON.stringify(options), ...env },
    input,
    encoding: "utf8",
  });
  const lines = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n") : []);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith("tmp.")), [], "no temporary file is left behind");
  const file = path.join(dir, "state.json");
  return { state: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null, status: r.status, output: r.stdout, errors: r.stderr, calls: lines("calls.log"), stdin: lines("stdin.log"), slept: lines("slept.log").map(Number) };
}
const total = (list) => list.reduce((a, b) => a + b, 0);

function runInstall(args, env = {}) {
  const r = script("install.sh", args, { env });
  if (r.status !== 0) throw new Error(r.errors);
  return r;
}

const ARGS = ["--project", "my-app-prod", "--region", "europe-west1", "--keyll-url", "https://app.keyll.cloud", "--workspace-id", "00000000-0000-4000-8000-000000000002", "--watcher-id", "00000000-0000-4000-8000-000000000001", "--yes"];

test("install creates exactly the documented resources, with a four-permission role", () => {
  const { calls, output } = runInstall(ARGS);
  const role = calls.find((c) => c.startsWith("iam roles create keyllWatcher"));
  assert.match(role, /--permissions apikeys\.keys\.get,apikeys\.keys\.list,apikeys\.keys\.update,monitoring\.timeSeries\.list /);
  assert.ok(!calls.join("\n").includes("getKeyString"));
  assert.ok(calls.some((c) => c.startsWith("projects add-iam-policy-binding my-app-prod --member serviceAccount:keyll-watcher@my-app-prod.iam.gserviceaccount.com --role projects/my-app-prod/roles/keyllWatcher")));
  assert.ok(calls.some((c) => c.startsWith("secrets add-iam-policy-binding keyll-watcher-token --member serviceAccount:keyll-watcher@") && c.includes("roles/secretmanager.secretAccessor")));
  const deploy = calls.find((c) => c.startsWith("run deploy keyll-watcher"));
  assert.match(deploy, /--service-account keyll-watcher@my-app-prod/);
  assert.match(deploy, /KEYLL_MODE=dry-run/);
  assert.match(deploy, /KEYLL_WORKSPACE_ID=00000000-0000-4000-8000-000000000002/);
  assert.match(deploy, /--set-secrets KEYLL_TOKEN=keyll-watcher-token:latest/);
  assert.match(deploy, /--source /);
  assert.ok(!deploy.includes(TOKEN), "the token must not be on a command line");
  assert.ok(calls.some((c) => c.startsWith("run services add-iam-policy-binding keyll-watcher") && c.includes("keyll-scheduler@") && c.includes("roles/run.invoker")));
  const schedule = calls.find((c) => c.startsWith("scheduler jobs create http keyll-watcher-every-minute"));
  assert.match(schedule, /--schedule \* \* \* \* \*/);
  assert.match(schedule, /--uri https:\/\/keyll-watcher-abc\.a\.run\.app --oidc-service-account-email keyll-scheduler@my-app-prod\.iam\.gserviceaccount\.com --oidc-token-audience https:\/\/keyll-watcher-abc\.a\.run\.app --attempt-deadline 60s /);
  assert.ok(!calls.some((c) => /roles\/(owner|editor|serviceusage\.apiKeysAdmin)/.test(c)));
  assert.match(output, /KEYLL_MODE=enforce/);
});

test("install refuses a malformed token, a non-https Keyll URL and a missing workspace", () => {
  assert.throws(() => runInstall(ARGS, { KEYLL_TOKEN: "not-a-token" }), /watcher token/);
  assert.throws(() => runInstall(ARGS.filter((a, i) => a !== "--workspace-id" && ARGS[i - 1] !== "--workspace-id")), /--workspace-id/);
  const bad = [...ARGS];
  bad[5] = "http://app.keyll.cloud";
  assert.throws(() => runInstall(bad), /https/);
});

test("--image skips Cloud Build", () => {
  const { calls } = runInstall([...ARGS, "--image", "europe-docker.pkg.dev/x/y/watcher:0.1.0"]);
  assert.ok(!calls.some((c) => c.includes("cloudbuild.googleapis.com")));
  assert.match(calls.find((c) => c.startsWith("run deploy")), /--image europe-docker\.pkg\.dev/);
});

test("on-prem with workload identity: no Cloud Run, no secret, a keyless credentials file and a private env file", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "keyll-onprem-"));
  const wif = ["--target", "onprem", "--credentials", "wif", "--out-dir", out,
    "--wif-provider", "projects/123/locations/global/workloadIdentityPools/onprem/providers/idp",
    "--wif-principal", "principal://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/onprem/subject/watcher",
    "--wif-token-file", "/var/run/keyll/token"];
  const { calls } = runInstall([...ARGS, ...wif]);
  assert.ok(!calls.some((c) => /^(run |scheduler |secrets )/.test(c)), calls.join("\n"));
  assert.ok(calls.some((c) => c.startsWith("iam roles create keyllWatcher")));
  assert.ok(calls.some((c) => c.startsWith("iam service-accounts add-iam-policy-binding keyll-watcher@my-app-prod") && c.includes("roles/iam.workloadIdentityUser") && c.includes("subject/watcher")));
  assert.ok(calls.some((c) => c.startsWith("iam workload-identity-pools create-cred-config projects/123/") && c.includes("--credential-source-file /var/run/keyll/token")));
  assert.ok(!calls.some((c) => c.includes("keys create")));
  const envFile = path.join(out, "keyll-watcher.env");
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
  const env = fs.readFileSync(envFile, "utf8");
  assert.match(env, new RegExp(`KEYLL_TOKEN=${TOKEN}`));
  assert.match(env, /KEYLL_MODE=dry-run/);
  assert.match(env, /KEYLL_WORKSPACE_ID=00000000-0000-4000-8000-000000000002/);
  assert.match(env, /GOOGLE_APPLICATION_CREDENTIALS=\/etc\/keyll\/credentials.json/);
});

test("on-prem with a key, and a workload identity setup missing its pieces is refused", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "keyll-onprem-"));
  const { calls } = runInstall([...ARGS, "--target", "onprem", "--credentials", "key", "--out-dir", out]);
  assert.ok(calls.some((c) => c.startsWith("iam service-accounts keys create")));
  assert.throws(() => runInstall([...ARGS, "--target", "onprem", "--credentials", "wif"]), /--wif-provider/);
});

test("uninstall names the keys that stay blocked, and says so when it couldn't check", () => {
  const run = (list) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keyll-uninstall-"));
    fs.writeFileSync(path.join(dir, "gcloud"), `#!/usr/bin/env bash\nif [[ "$*" == "services api-keys list"* ]]; then ${list}; fi\n`, { mode: 0o755 });
    return execFileSync("bash", [path.join(here, "..", "uninstall.sh"), "--project", "my-app-prod", "--yes"], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, input: "", encoding: "utf8" });
  };
  const blocked = run(`printf "maps-website\\tkeyll.cloud/incident=x\\nother\\t\\n"`);
  assert.match(blocked, /still blocked by Keyll and will stay blocked after uninstalling:\n  maps-website\n\n/);
  assert.doesNotMatch(blocked, /Couldn't list/);
  assert.match(run("exit 1"), /Couldn't list this project's API keys/);
  assert.doesNotMatch(run("true"), /blocked by Keyll/);
});

/* ---- what goes wrong on a real project ---- */

const ASKING = ARGS.filter((a) => a !== "--yes");
const at = (calls, start) => calls.filter((c) => c.startsWith(start)).length;

test("the service is private, takes one run at a time, has a time limit, and the plan says what it costs before anything happens", () => {
  const { calls } = runInstall(ARGS);
  const deploy = calls.find((c) => c.startsWith("run deploy"));
  for (const flag of ["--no-allow-unauthenticated", "--ingress internal", "--concurrency 1", "--max-instances 1", "--min-instances 0", "--timeout 55s", "--cpu 0.5 --memory 512Mi", "--args bin/keyll-watcher.mjs,serve"]) assert.ok(deploy.includes(flag), flag);
  assert.deepEqual(calls.filter((c) => c.includes("roles/run.invoker")).map((c) => /--member (\S+)/.exec(c)[1]), ["serviceAccount:keyll-scheduler@my-app-prod.iam.gserviceaccount.com"], "nobody else may call it");
  assert.ok(!calls.join("\n").includes("allUsers"));
  const no = script("install.sh", ASKING, { input: "n\n" });
  assert.equal(no.status, 0);
  assert.match(no.output, /Expect \$0 to \$3 a month/);
  assert.match(no.output, /Nothing changed/);
  assert.deepEqual(no.calls, ["config get-value account"]);
});

test("a new service account that Google can't use yet: each step waits and goes on, for the watcher and the scheduler", () => {
  const r = script("install.sh", ARGS, { saLag: 3 });
  assert.equal(r.status, 0, r.errors);
  assert.equal(at(r.calls, "projects add-iam-policy-binding"), 4);
  assert.equal(at(r.calls, "run services add-iam-policy-binding"), 4);
  assert.equal(at(r.calls, "iam service-accounts create"), 2, "nothing is created twice");
  assert.deepEqual(r.slept, [3, 6, 12, 3, 6, 12, 10]);
  assert.match(r.output, /Done\. The watcher runs every minute/);
});

test("it gives up after about two minutes, with Google's message and the step it stopped at", () => {
  const r = script("install.sh", ARGS, { saLag: 1000 });
  assert.equal(r.status, 1);
  assert.ok(total(r.slept) >= 120 && total(r.slept) < 140, String(total(r.slept)));
  assert.match(r.errors, /Service account keyll-watcher@my-app-prod\.iam\.gserviceaccount\.com does not exist/);
  assert.match(r.errors, /stopped at "Service account keyll-watcher"\. It's safe to run it again/);
  assert.equal(at(r.calls, "run deploy"), 0);
});

test("a refusal isn't retried: waiting wouldn't help", () => {
  const r = script("install.sh", ARGS, { fail: { "projects add-iam-policy-binding": "PERMISSION_DENIED: The caller does not have permission" } });
  assert.equal(r.status, 1);
  assert.deepEqual(r.slept, []);
  assert.match(r.errors, /The caller does not have permission/);
});

test("a deploy where the service account isn't there yet is tried again, but not when the account is an old one", () => {
  const actAs = "PERMISSION_DENIED: Permission 'iam.serviceaccounts.actAs' denied on service account keyll-watcher@my-app-prod.iam.gserviceaccount.com (or it may not exist).";
  const r = script("install.sh", ARGS, { deployError: actAs });
  assert.equal(r.status, 1);
  assert.equal(at(r.calls, "run deploy"), 4);
  assert.match(r.errors, /a permission is missing.*signed in as owner@example\.com/);
  assert.doesNotMatch(r.errors, /Cloud Run Builder/);
  const old = script("install.sh", ARGS, { deployError: actAs, accounts: ["keyll-watcher"] });
  assert.equal(at(old.calls, "run deploy"), 1);
  assert.deepEqual(old.slept, []);
});

test("Cloud Build without its role, in both of Google's wordings: it asks, grants on yes, and waits until that works", () => {
  for (const oldBuildError of [false, true]) {
    const r = script("install.sh", ASKING, { input: "y\ny\n", builder: ["roles/viewer"], builderLag: 2, oldBuildError });
    assert.equal(r.status, 0, r.errors);
    assert.match(r.errors, /123456789-compute@developer\.gserviceaccount\.com\nwhich needs the role Cloud Run Builder/);
    assert.deepEqual(r.calls.filter((c) => c.includes("run.builder")), ["projects add-iam-policy-binding my-app-prod --member serviceAccount:123456789-compute@developer.gserviceaccount.com --role roles/run.builder --condition None --quiet"]);
    assert.equal(at(r.calls, "run deploy"), 4);
    assert.deepEqual(r.slept, [60, 60, 60, 10]);
  }
});

test("Cloud Build's role is never granted without a yes", () => {
  for (const [args, input] of [[ASKING, "y\nn\n"], [ASKING, "y\n\n"], [ASKING, "y\n"], [ARGS, ""], [ARGS, "y\n"]]) {
    const r = script("install.sh", args, { input, builder: [] });
    assert.equal(r.status, 1);
    assert.ok(!r.calls.some((c) => c.includes("run.builder")), JSON.stringify(input));
    assert.match(r.errors, /Not granted\. To do it yourself[^]*gcloud projects add-iam-policy-binding my-app-prod \\\n +--member serviceAccount:123456789-compute@/);
    assert.equal(at(r.calls, "run deploy"), 1);
  }
});

test("a role that's there but not in effect yet: no question, only a wait, and not forever", () => {
  const refused = "PERMISSION_DENIED: Build failed because the default service account is missing required IAM permissions.";
  const r = script("install.sh", ASKING, { input: "y\n", builder: ["roles/run.builder"], deployError: refused });
  assert.equal(r.status, 1);
  assert.equal(at(r.calls, "run deploy"), 4);
  assert.match(r.errors, /has the role it needs, but Google still refuses/);
  assert.doesNotMatch(r.errors, /Grant it now/);
});

test("any other failed deploy shows Google's message and doesn't blame a role", () => {
  for (const deployError of ["spec.template.spec.task_spec.containers[0].limits.memory: Invalid value specified for memory.", "Build failed; check build logs for details", "RESOURCE_EXHAUSTED: Quota exceeded"]) {
    const r = script("install.sh", ASKING, { input: "y\ny\n", builder: [], deployError });
    assert.equal(r.status, 1);
    assert.ok(r.errors.includes(deployError));
    assert.match(r.errors, /The deploy failed\. Google's message above says why/);
    assert.doesNotMatch(r.errors, /Builder|permission/i);
    assert.equal(at(r.calls, "run deploy"), 1);
  }
});

test("the secret still gets the token when its API needs a moment, and the token shows up nowhere else", () => {
  const r = script("install.sh", ARGS, { once: { "secrets create": "PERMISSION_DENIED: Secret Manager API has not been used in project 123456789 before or it is disabled." } });
  assert.equal(r.status, 0, r.errors);
  assert.equal(at(r.calls, "secrets create"), 2);
  assert.deepEqual(r.stdin, [TOKEN]);
  assert.ok(![r.output, r.errors, ...r.calls].join("\n").includes(TOKEN));
});

test("installing again after an uninstall: the deleted role comes back, or another name is offered", () => {
  for (const hidden of [false, true]) {
    const back = script("install.sh", ARGS, { deletedRole: "undelete", hidden });
    assert.equal(back.status, 0, back.errors);
    assert.ok(back.calls.findIndex((c) => c.startsWith("iam roles undelete keyllWatcher")) < back.calls.findIndex((c) => c.startsWith("iam roles update keyllWatcher")));
  }
  const gone = script("install.sh", ARGS, { deletedRole: "gone" });
  assert.equal(gone.status, 1);
  assert.match(gone.errors, /up to 44 days\. Run this again with another name: --role-id keyllWatcher2/);
  const other = runInstall([...ARGS, "--role-id", "keyllWatcher2"]);
  assert.ok(other.calls.some((c) => c.startsWith("projects add-iam-policy-binding") && c.includes("/roles/keyllWatcher2")));
  assert.match(other.output, /uninstall\.sh .*--role-id keyllWatcher2/);
});

test("on-prem: a new service account that isn't ready, with a key and with workload identity", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "keyll-onprem-"));
  const wif = ["--credentials", "wif", "--wif-provider", "projects/123/locations/global/workloadIdentityPools/p/providers/i", "--wif-principal", "principal://iam.googleapis.com/x", "--wif-token-file", "/t"];
  for (const how of [["--credentials", "key"], wif]) {
    // The first use is the role on the project, the second is the key or the federated access.
    for (const start of ["projects add-iam-policy-binding", "iam service-accounts " + (how[1] === "key" ? "keys create" : "add-iam-policy-binding")]) {
      const r = script("install.sh", [...ARGS, "--target", "onprem", "--out-dir", out, ...how], { fail: { [start]: "NOT_FOUND: Unknown service account" } });
      assert.equal(r.status, 1);
      assert.ok(at(r.calls, start) > 5, start);
    }
    const r = script("install.sh", [...ARGS, "--target", "onprem", "--out-dir", out, ...how], { saLag: 2 });
    assert.equal(r.status, 0, r.errors);
    assert.doesNotMatch(r.output, /a month/);
  }
  const banned = script("install.sh", [...ARGS, "--target", "onprem", "--credentials", "key", "--out-dir", out], { fail: { "iam service-accounts keys create": "FAILED_PRECONDITION: Key creation is not allowed on this service account." } });
  assert.equal(banned.status, 1);
  assert.match(banned.errors, /doesn't allow service account keys\. Use --credentials wif/);
  assert.deepEqual(banned.slept, []);
});

const UNINSTALL = ["--project", "my-app-prod", "--yes"];
const DELETES = ["scheduler jobs delete", "run services delete", "run jobs delete", "secrets delete", "projects remove-iam-policy-binding", "iam service-accounts delete", "iam roles delete"];

test("uninstall says it isn't done when Google refuses, still tries the rest, and fails", () => {
  const live = { "iam service-accounts delete": "NOT_FOUND: Unknown service account", "projects remove-iam-policy-binding": "Policy bindings for the specified member and role not found!" };
  const r = script("uninstall.sh", UNINSTALL, { fail: { ...live, "run services delete": "PERMISSION_DENIED: Permission 'run.services.delete' denied on resource (or it may not exist)." } });
  assert.equal(r.status, 1);
  assert.match(r.errors, /NOT removed: Cloud Run service keyll-watcher\n.*run\.services\.delete/);
  assert.match(r.errors, /Not everything is removed/);
  assert.doesNotMatch(r.output, /Done\./);
  for (const d of DELETES) assert.ok(at(r.calls, d) > 0, d);
});

test("uninstall with nothing there: fine for on-prem, and a hint about the region for Cloud Run", () => {
  const missing = Object.fromEntries(DELETES.map((d) => [d, "NOT_FOUND: Requested entity was not found."]));
  missing["run jobs delete"] = "Job [keyll-watcher] could not be found.";
  missing["secrets delete"] = "PERMISSION_DENIED: Secret Manager API has not been used in project 123 before or it is disabled.";
  const cloud = script("uninstall.sh", UNINSTALL, { fail: missing });
  assert.equal(cloud.status, 0, cloud.errors);
  assert.match(cloud.output, /no watcher on Cloud Run in us-central1/);
  const onprem = script("uninstall.sh", [...UNINSTALL, "--target", "onprem"], { fail: missing });
  assert.equal(onprem.status, 0, onprem.errors);
  assert.doesNotMatch(onprem.output, /no watcher on Cloud Run/);
});

/* ---- the first run ---- */

test("the install waits for a run that worked, past ones that fail while permissions arrive", () => {
  const r = script("install.sh", ARGS, { runs: ["", "ERROR\tCouldn't list keys: 403", "INFO\t\t"] });
  assert.equal(r.status, 0, r.errors);
  assert.deepEqual(r.slept, [10, 10, 10]);
});

test("no run that works: the install says what the last one said and fails, and keeps what it set up", () => {
  const r = script("install.sh", ARGS, { runs: ["ERROR\tCouldn't reach Keyll: 401"] });
  assert.equal(r.status, 1);
  assert.equal(total(r.slept), 600);
  assert.match(r.errors, /no run has worked yet\. The last run failed: ERROR\s+Couldn't reach Keyll: 401\nSee the log with: gcloud logging read/);
  assert.doesNotMatch(r.output, /Done\./);
  assert.deepEqual([r.state.schedule, r.state.service], ["service", true]);
  assert.match(script("install.sh", ARGS, { fail: { "logging read": "PERMISSION_DENIED: no access to logs" } }).errors, /Couldn't read the log: .*no access to logs/);
});

test("Google turning the schedule away for 6 minutes, as in a real install: the script waits and says so", () => {
  const r = script("install.sh", ARGS, { runs: [...Array(37).fill(""), "INFO\t\t"], refused: 16 });
  assert.equal(r.status, 0, r.errors);
  assert.equal(total(r.slept), 380);
  assert.match(r.output, /Google can take 7 minutes or longer[^]*Still waiting, 6 of at most 10 minutes[^]*its last run worked/);
});

test("still turned away after 10 minutes: no failure and no 'Done', but what to expect", () => {
  for (const refused of [7, 16]) {
    const r = script("install.sh", ARGS, { runs: [""], refused });
    assert.equal(r.status, 0, "so that commands after it still run");
    assert.match(r.output, /isn't running yet\. Google doesn't let keyll-scheduler call the service yet\.[^]*Check in 15\nminutes/);
    assert.doesNotMatch(r.output, /Done\.|its last run worked/);
  }
  const other = script("install.sh", ARGS, { runs: [""] });
  assert.equal(other.status, 1);
  assert.match(other.errors, /Nothing has reached the service yet/);
});

/* ---- from a job to a service ---- */

const JOB = { KEYLL_URL: "https://app.keyll.cloud", KEYLL_WORKSPACE_ID: "00000000-0000-4000-8000-000000000002", KEYLL_WATCHER_ID: "00000000-0000-4000-8000-000000000001", KEYLL_MODE: "enforce", GCP_PROJECT: "my-app-prod", KEYLL_PROTECTED_KEYS: "maps-website billing,key", KEYLL_MAX_BLOCKS_PER_HOUR: "1", KEYLL_PUBLIC_KEYS: "a=,b=" };
const OLD = { job: JOB, schedule: "job", accounts: ["keyll-watcher", "keyll-scheduler"] };
const MOVE = ["--project", "my-app-prod", "--region", "europe-west1", "--move"];
const order = (calls, ...starts) => starts.map((s) => calls.findIndex((c) => c.startsWith(s)));

test("--move keeps every setting, stops the job before the service starts, and removes the job last", () => {
  const r = script("install.sh", MOVE, { ...OLD, input: "y\n", env: { KEYLL_TOKEN: "" }, runs: ["", "INFO\t\t"] });
  assert.equal(r.status, 0, r.errors);
  const deploy = r.calls.find((c) => c.startsWith("run deploy"));
  const env = Object.fromEntries(/--set-env-vars \^;;\^(.*?) --set-secrets KEYLL_TOKEN=keyll-watcher-token:latest/.exec(deploy)[1].split(";;").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  assert.match(env.KEYLL_SET_AT, /^\d+$/);
  delete env.KEYLL_SET_AT;
  assert.deepEqual(env, JOB);
  const steps = order(r.calls, "run deploy", "scheduler jobs create http keyll-watcher-check", "logging read", "scheduler jobs delete keyll-watcher-every-minute", "scheduler jobs create http keyll-watcher-every-minute", "run jobs delete");
  assert.deepEqual(steps, [...steps].sort((a, b) => a - b));
  assert.ok(steps[0] >= 0);
  assert.deepEqual(r.slept, [10, 60, 10, 10], "a minute for the job's last run");
  assert.deepEqual([r.state.job, r.state.service, r.state.schedule, r.state.check], [null, true, "service", false]);
  assert.match(r.output, /KEYLL_PROTECTED_KEYS=maps-website billing,key/);
  assert.match(r.output, /It's in enforce mode/);
  // Rights and the token aren't touched.
  assert.ok(!r.calls.some((c) => /^(iam roles|secrets|projects add-iam|services enable)/.test(c)));
});

test("--move while Google doesn't let the schedule in: the job isn't stopped before that works, or at all", () => {
  const slow = script("install.sh", [...MOVE, "--yes"], { ...OLD, reached: [...Array(50).fill(""), "INFO\t\t"] });
  assert.equal(slow.status, 0, slow.errors);
  const stopped = slow.calls.findIndex((c) => c.startsWith("scheduler jobs delete keyll-watcher-every-minute"));
  assert.equal(slow.calls.slice(0, stopped).filter((c) => c.startsWith("logging read")).length, 51);
  for (const more of [{ reached: [""], refused: 16 }, { fail: { "logging read": "PERMISSION_DENIED: no" } }]) {
    const never = script("install.sh", [...MOVE, "--yes"], { ...OLD, ...more });
    assert.equal(never.status, 1);
    assert.match(never.errors, /The watcher wasn't moved\..*The Cloud Run job was never stopped/);
    assert.deepEqual([never.state.job, never.state.service, never.state.schedule, never.state.check], [JOB, false, "job", false]);
    assert.equal(at(never.calls, "scheduler jobs delete keyll-watcher-every-minute"), 0);
    assert.doesNotMatch(never.errors, /may not be running/);
  }
});

test("--move with a service that never works, or that can't be scheduled: the job is back as it was", () => {
  for (const more of [{ runs: ["ERROR\tCouldn't list keys: 403"] }, { runs: [""] }, { once: { "scheduler jobs create http keyll-watcher-every-minute": "PERMISSION_DENIED: not allowed" } }]) {
    const r = script("install.sh", [...MOVE, "--yes"], { ...OLD, ...more });
    assert.equal(r.status, 1);
    assert.match(r.errors, /The watcher wasn't moved\. The Cloud Run job runs every minute again/);
    assert.deepEqual([r.state.job, r.state.service, r.state.schedule], [JOB, false, "job"]);
    assert.match(r.calls.filter((c) => c.startsWith("scheduler jobs create")).at(-1), /jobs\/keyll-watcher:run --oauth-service-account-email keyll-scheduler@/);
    assert.doesNotMatch(r.errors, /may not be running/);
  }
});

test("--move that can't even put the job back says that the watcher may be off", () => {
  const r = script("install.sh", [...MOVE, "--yes"], { ...OLD, fail: { "scheduler jobs create http keyll-watcher-every-minute": "INTERNAL: try later" } });
  assert.equal(r.status, 1);
  assert.match(r.errors, /may not be running right now\. Run the same command again/);
  assert.equal(at(r.calls, "run jobs delete"), 0);
});

test("--move without a job, with a broken one, or with a no: nothing changes", () => {
  const changes = (r) => r.calls.filter((c) => /deploy|delete|create|add-iam/.test(c));
  const none = script("install.sh", [...MOVE, "--yes"]);
  assert.equal(none.status, 1);
  assert.match(none.errors, /Couldn't read the job keyll-watcher in europe-west1.*another region/);
  const broken = script("install.sh", [...MOVE, "--yes"], { ...OLD, job: { KEYLL_MODE: "enforce" } });
  assert.equal(broken.status, 1);
  assert.match(broken.errors, /missing settings.*Nothing has changed/);
  const no = script("install.sh", MOVE, { ...OLD, input: "n\n" });
  assert.equal(no.status, 0);
  for (const r of [none, broken, no]) assert.deepEqual(changes(r), []);
});

test("a normal install over an old job replaces it too, in dry run", () => {
  const r = script("install.sh", ARGS, OLD);
  assert.equal(r.status, 0, r.errors);
  assert.match(r.calls.find((c) => c.startsWith("run deploy")), /KEYLL_MODE=dry-run/);
  assert.deepEqual([r.state.job, r.state.service, r.state.schedule], [null, true, "service"]);
});

test("the version is the same everywhere it's written", async () => {
  const { VERSION } = await import("../src/config.mjs");
  assert.equal(JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8")).version, VERSION);
  assert.deepEqual([...new Set(fs.readFileSync(path.join(here, "..", "deploy", "kubernetes", "cronjob.yaml"), "utf8").match(/keyll-watcher:\d+\.\d+\.\d+/g))], [`keyll-watcher:${VERSION}`]);
});
