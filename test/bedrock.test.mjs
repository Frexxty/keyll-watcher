/** The Amazon Bedrock provider against its emulator, and the request signing against AWS' own example. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { signedHeaders } from "../src/providers/aws-auth.mjs";
import { callerOf, createBedrockProvider } from "../src/providers/bedrock.mjs";
import { runOnce } from "../src/run.mjs";
import { baseEnv, command, fakeKeyll, lastHour, post, startEmulator, tempDir, trusted } from "./helpers.mjs";

let emu;
let dir;
before(async () => (emu = await startEmulator("bedrock")));
after(() => emu.stop());
beforeEach(async () => {
  await control("reset");
  dir = tempDir();
});

const control = (name, body = {}) => post(`${emu.url}/_emulator/${name}`, body);
const state = async () => (await fetch(`${emu.url}/_emulator/keys`)).json();
const user = async (name) => (await state()).keys.find((k) => k.name === name);
const statuses = async (name) => (await user(name)).credentials.map((c) => c.status);
const converse = async (secret) => (await fetch(`${emu.url}/bedrock-runtime.us-east-1.amazonaws.com/model/x/converse`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: "{}" })).status;
const calls = async () => (await fetch(`${emu.url}/_emulator/calls`)).json();
const ref = (name) => ({ uid: `user.${name}`, keyId: `user.${name}` });
const ledger = () => JSON.parse(fs.readFileSync(path.join(dir, "bedrock-ledger.json"), "utf8"));

async function deps(env = {}) {
  const { watcher } = await state();
  const config = loadConfig({ ...baseEnv(dir), KEYLL_PROVIDER: "bedrock", KEYLL_AWS_API_URL: emu.url, AWS_ACCESS_KEY_ID: watcher.accessKeyId, AWS_SECRET_ACCESS_KEY: watcher.secretAccessKey, BEDROCK_REGIONS: "us-east-1,eu-west-1", ...env });
  return { config, provider: createBedrockProvider(config), trusted };
}
const asking = (requests, commands = []) => fakeKeyll({ hello: () => ({ requests, commands }) });
const run = async (keyll, env) => ({ summary: await runOnce({ ...(await deps(env)), keyll }), hello: keyll.sent.hellos[0], readings: keyll.sent.readings[0], results: keyll.sent.results });

test("signs requests like the example in AWS' documentation", () => {
  const headers = signedHeaders(
    { method: "GET", url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08", service: "iam", region: "us-east-1", headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" }, now: new Date("2015-08-30T12:36:00Z") },
    { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
  );
  assert.equal(headers.Authorization, "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");
});

test("reads the caller from an ARN, without the session of a role", () => {
  assert.equal(callerOf("arn:aws:iam::111122223333:user/apps/chatbot"), "user.chatbot");
  assert.equal(callerOf("arn:aws:sts::111122223333:assumed-role/batch-runner/i-0abc"), "role.batch-runner");
  assert.equal(callerOf("arn:aws:iam::111122223333:root"), "root");
  for (const other of ["", null, "arn:aws:sts::111122223333:federated-user/someone", "nonsense"]) assert.equal(callerOf(other), null);
});

test("needs an access key and regions that look like regions", () => {
  const env = { KEYLL_PROVIDER: "bedrock", AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b" };
  assert.throws(() => loadConfig({ KEYLL_PROVIDER: "bedrock", BEDROCK_REGIONS: "us-east-1" }), /AWS_ACCESS_KEY_ID/);
  assert.throws(() => loadConfig(env), /BEDROCK_REGIONS/);
  assert.throws(() => loadConfig({ ...env, BEDROCK_REGIONS: "us-east-1,evil.example/x" }), /BEDROCK_REGIONS/);
  assert.deepEqual(loadConfig({ ...env, BEDROCK_REGIONS: "us-east-1, eu-west-1" }).aws.regions, ["us-east-1", "eu-west-1"]);
});

test("lists users with Bedrock keys, and every other caller from the log as alert-only", async () => {
  const { summary, hello } = await run(asking({}));
  assert.deepEqual(summary.errors, []);
  assert.deepEqual([hello.unit, hello.capabilities], ["tokens", { block: "keys-inactive", restore: true }]);
  assert.deepEqual(
    hello.keys.map((k) => [k.uid, k.displayName, k.details.disabled ?? null, k.details.activeKeys ?? null, !!k.details.alertOnly]).sort(),
    [
      ["role.batch-runner", "batch-runner (role)", null, null, true],
      ["user.analytics", "analytics", false, 2, false],
      ["user.chatbot", "chatbot", false, 1, false],
      ["user.ci", "ci", null, null, true],
      ["user.old-prototype", "old-prototype", true, 0, false],
    ],
  );
  // The search for callers reads weeks of log, so it runs once.
  await run(asking({}));
  assert.equal((await calls()).filter((c) => c.action === "logs:StartQuery" && c.body.includes("count(*)")).length, 2, "once per region");
});

test("reads every page of keys", async () => {
  await control("page", { size: 2 });
  const { summary, hello } = await run(asking({}));
  assert.deepEqual(summary.errors, []);
  assert.equal(hello.keys.filter((k) => !k.details.alertOnly).length, 3);
  assert.equal(hello.keys.find((k) => k.uid === "user.analytics").details.bedrockKeys, 3);
});

test("reads tokens per caller, model and minute over all regions, and asks CloudWatch only for sums", async () => {
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const hourly = { from: new Date(hour - 30 * 3_600_000).toISOString(), to: new Date(hour).toISOString() };
  await control("inject", { caller: "ci", region: "eu-west-1", model: "anthropic.claude-opus-4-6-v1:0", tokens: 9000, minutesAgo: 5 });
  const { summary, readings } = await run(asking({ minutes: lastHour(), hourly }));
  assert.deepEqual(summary.errors, []);
  const of = (part, key, service) => part.series.find((s) => s.key === key && s.service === service)?.points;
  assert.ok(of(readings.minutes, "user.chatbot", "us.anthropic.claude-sonnet-4-6").length >= 59);
  assert.ok(of(readings.minutes, "user.chatbot", "us.anthropic.claude-sonnet-4-6").every(([, tokens]) => tokens === 1500));
  assert.ok(of(readings.minutes, "user.analytics", "us.anthropic.claude-haiku-4-5").every(([, tokens]) => tokens === 800), "both regions added up");
  assert.ok(of(readings.minutes, "role.batch-runner", "us.anthropic.claude-sonnet-4-6").every(([, tokens]) => tokens === 900), "sessions of one role added up");
  assert.deepEqual(of(readings.minutes, "user.ci", "anthropic.claude-opus-4-6-v1-0").map(([, tokens]) => tokens), [9000]);
  assert.equal(of(readings.hourly, "user.chatbot", "us.anthropic.claude-sonnet-4-6").length, 30);
  assert.deepEqual(of(readings.hourly, "user.chatbot", "us.anthropic.claude-sonnet-4-6")[0].slice(1), [90_000, 1500, 0]);
  const queries = (await calls()).filter((c) => c.action === "logs:StartQuery").map((c) => JSON.parse(c.body).queryString);
  for (const q of queries) assert.ok(q.includes("| stats ") && !/BodyJson|@message|requestMetadata/.test(q), q);
});

test("an answer that may be cut off is asked for again in smaller parts", async () => {
  await run(asking({}));
  // The watcher takes 10,000 rows for a full answer. Thirty hours of seven sessions and four callers are more than that.
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  for (let i = 0; i < 5; i++) await control("inject", { caller: "ci", model: `model-${i}`, tokens: 1, minutesAgo: [70, 1500] });
  const { summary, readings } = await run(asking({ hourly: { from: new Date(hour - 24 * 3_600_000).toISOString(), to: new Date(hour).toISOString() } }));
  assert.deepEqual(summary.errors, []);
  assert.equal(readings.hourly.series.find((s) => s.key === "user.chatbot").points.length, 24);
  assert.ok((await calls()).filter((c) => c.action === "logs:StartQuery" && c.region === "us-east-1").length >= 4);
});

test("a block switches off the user's active keys and a restore exactly those, not one that was off before", async () => {
  const { credentials } = await user("analytics");
  const block = command("block", ref("analytics"));
  const blocked = await run(asking({}, [block]));
  assert.deepEqual([blocked.results[0].ok, blocked.results[0].method], [true, "keys-inactive"]);
  assert.deepEqual(await statuses("analytics"), ["Inactive", "Inactive", "Inactive"]);
  assert.deepEqual(await statuses("chatbot"), ["Active"]);
  assert.equal(await converse(credentials[0].secret), 403);
  assert.deepEqual(ledger().blocks["user.analytics"].savedKeys, [credentials[0].id, credentials[2].id]);
  assert.equal(fs.statSync(path.join(dir, "bedrock-ledger.json")).mode & 0o777, 0o600);

  assert.equal((await run(asking({}, [command("block", ref("analytics"))]))).results[0].reason, "already-blocked");
  assert.equal((await run(asking({}, [command("restore", ref("analytics"))]))).results[0].reason, "not-blocked-by-this-incident");
  const back = await run(asking({}, [command("restore", ref("analytics"), block.incidentId)]));
  assert.equal(back.hello.keys.find((k) => k.uid === "user.analytics").details.disabled, true);
  assert.equal(back.results[0].ok, true);
  assert.deepEqual(await statuses("analytics"), ["Active", "Inactive", "Active"]);
  assert.equal(await converse(credentials[0].secret), 200);
  assert.deepEqual([...new Set((await calls()).map((c) => c.action))].sort(), ["bedrock:GetModelInvocationLoggingConfiguration", "iam:ListServiceSpecificCredentials", "iam:UpdateServiceSpecificCredential", "logs:GetQueryResults", "logs:StartQuery"], "and it calls nothing else");
});

test("a block that fails halfway remembers the key it did switch off, and the next one finishes it", async () => {
  const { credentials } = await user("analytics");
  await control("fail", { action: "iam:UpdateServiceSpecificCredential", after: 1 });
  const first = await run(asking({}, [command("block", ref("analytics"))]));
  assert.match(first.results[0].error, /returned 400: Rate exceeded$/);
  assert.deepEqual(await statuses("analytics"), ["Inactive", "Inactive", "Active"]);
  assert.deepEqual(ledger().blocks["user.analytics"].savedKeys, [credentials[0].id]);
  await control("fail");
  const second = command("block", ref("analytics"));
  assert.equal((await run(asking({}, [second]))).results[0].ok, true);
  await run(asking({}, [command("restore", ref("analytics"), second.incidentId)]));
  assert.deepEqual(await statuses("analytics"), ["Active", "Inactive", "Active"]);
});

test("without the permission to block, a block fails, nothing changes and no record stays", async () => {
  await control("policy", { allowed: ["iam:ListServiceSpecificCredentials", "bedrock:GetModelInvocationLoggingConfiguration", "logs:StartQuery", "logs:GetQueryResults"] });
  const { summary, results } = await run(asking({ minutes: lastHour() }, [command("block", ref("chatbot"))]));
  assert.deepEqual(summary.errors, [], "alerts work with read rights only");
  assert.match(results[0].error, /returned 403: User: \S+ is not authorized to perform: iam:UpdateServiceSpecificCredential/);
  assert.deepEqual(ledger().blocks, {});
});

test("waits for IAM to show the change, and says so when it doesn't", async () => {
  const slow = command("block", ref("chatbot"));
  await control("stale", { lists: 4 });
  assert.equal((await run(asking({}, [slow]))).results[0].ok, true);
  await run(asking({}, [command("restore", ref("chatbot"), slow.incidentId)]));
  await control("stale", { lists: 50 });
  const { results } = await run(asking({}, [command("block", ref("chatbot"))]));
  assert.match(results[0].error, /^Key update returned, but AWS still lists/);
  assert.ok(ledger().blocks["user.chatbot"], "the change went through, so the record stays");
});

test("never blocks a role, a user without Bedrock keys, a user whose keys are off, or anything in dry run", async () => {
  const role = { uid: "role.batch-runner", keyId: "role.batch-runner" };
  const { results } = await run(asking({}, [command("block", role), command("block", ref("ci")), command("block", ref("old-prototype"))]));
  assert.deepEqual(results.map((r) => r.reason), ["alert-only-key", "alert-only-key", "block-failed"]);
  assert.match(results[2].error, /^The key is already disabled/);
  assert.equal((await run(asking({}, [command("block", ref("chatbot"))]), { KEYLL_MODE: "dry-run" })).results[0].reason, "dry-run");
  assert.ok(!(await calls()).some((c) => c.action === "iam:UpdateServiceSpecificCredential"));
});

test("a key that someone switched on by hand after a block: a restore keeps that and forgets the block", async () => {
  const block = command("block", ref("chatbot"));
  await run(asking({}, [block]));
  await control("status", { id: (await user("chatbot")).credentials[0].id, status: "Active" });
  const { results } = await run(asking({}, [command("restore", ref("chatbot"), block.incidentId)]));
  assert.deepEqual([results[0].ok, results[0].note], [true, "changed-outside-keyll"]);
});

test("a region without logging is reported on every run, and the other region still counts", async () => {
  await control("logging", { region: "eu-west-1", on: false });
  const { summary, readings } = await run(asking({ minutes: lastHour() }));
  assert.deepEqual(summary.errors, ["Model invocation logging to CloudWatch Logs is off in eu-west-1, so nothing sees Bedrock calls there"]);
  assert.ok(readings.minutes.series.length >= 4);
  await control("logging", { region: "us-east-1", on: false });
  const none = await run(asking({ minutes: lastHour() }));
  assert.equal(none.summary.errors.length, 2);
  assert.equal(none.readings.minutes, undefined, "unknown minutes aren't reported as zero");
});

test("a query that isn't allowed is an error, and the users with keys stay on the list", async () => {
  await control("policy", { allowed: ["iam:ListServiceSpecificCredentials", "bedrock:GetModelInvocationLoggingConfiguration"] });
  const { summary, hello, readings } = await run(asking({ minutes: lastHour() }));
  assert.match(summary.errors[0], /^Couldn't read usage: POST \S+ returned 400: User: \S+ is not authorized to perform: logs:StartQuery/);
  assert.equal(hello.keys.length, 3);
  assert.equal(readings.minutes, undefined);

  // The search through weeks of log isn't tried again. The other callers come in with the normal reads.
  await control("policy", { allowed: ["iam:ListServiceSpecificCredentials", "bedrock:GetModelInvocationLoggingConfiguration", "logs:StartQuery", "logs:GetQueryResults"] });
  await run(asking({ minutes: lastHour() }));
  assert.equal((await run(asking({}))).hello.keys.length, 5);
  assert.equal((await calls()).filter((c) => c.action === "logs:StartQuery" && c.body.includes("count(*)")).length, 1);
});

test("a wrong secret can't list keys, and the error doesn't show it", async () => {
  const { summary, hello } = await run(asking({}), { AWS_SECRET_ACCESS_KEY: "not-the-secret-of-this-key" });
  assert.match(summary.errors[0], /^Couldn't list keys: POST \S+ returned 403: The request signature/);
  assert.equal(hello.keys.length, 0);
  assert.ok(!JSON.stringify(summary).includes("not-the-secret"));
});

test("never sends a Bedrock key or its own access key", async () => {
  const keyll = asking({ minutes: lastHour() }, [command("block", ref("chatbot"))]);
  await run(keyll);
  const sent = JSON.stringify(keyll.sent);
  const { keys, watcher } = await state();
  for (const secret of [watcher.accessKeyId, watcher.secretAccessKey, ...keys.flatMap((k) => k.credentials.map((c) => c.secret))]) assert.ok(!sent.includes(secret));
});
