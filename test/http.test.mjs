/** What an error from a provider looks like in the watcher's log and in the heartbeat. */
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { requestJson } from "../src/http.mjs";

test("an error carries the provider's own words, whichever way it writes them, and never the query string", async () => {
  let body;
  const server = http.createServer((req, res) => (res.writeHead(403, { "Content-Type": "application/json" }), res.end(typeof body === "string" ? body : JSON.stringify(body))));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/v1/things`;
  try {
    for (const [answer, said] of [
      [{ error: { message: "from error.message" } }, "from error.message"],
      [{ error: "from error" }, "from error"],
      [{ detail: { type: "authorization_error", message: "from detail.message" } }, "from detail.message"],
      [{ detail: [{ loc: ["body"], msg: "from detail[].msg" }] }, "from detail[].msg"],
      [{ code: 7, message: "from message" }, "from message"],
      [{ __type: "AccessDeniedException", Message: "from Message" }, "from Message"],
      ["<ErrorResponse><Error><Code>AccessDenied</Code><Message>from XML</Message></Error></ErrorResponse>", "from XML"],
      ["<html>nothing useful</html>", "Forbidden"],
      [{ error: { code: 1 } }, "Forbidden"],
      [null, "Forbidden"],
    ]) {
      body = answer;
      await assert.rejects(requestJson(`${url}?token=hidden`, { retries: 0 }), { message: `GET ${url} returned 403: ${said}`, status: 403 });
    }
  } finally {
    server.close();
  }
});
