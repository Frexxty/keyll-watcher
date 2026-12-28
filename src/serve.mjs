/**
 * The watcher as a small web service, for Cloud Run: each POST / is one run. Cloud Scheduler sends one a minute, and
 * Cloud Run only bills while a run is going.
 *
 * Who may call it isn't decided here. Cloud Run checks the caller before a request gets this far: install.sh deploys the
 * service as private, reachable from inside the project only, and lets one service account in.
 *
 * GET /ready only says that the caller got through. install.sh uses it before it moves a watcher here from a job.
 *
 *   200  the run worked
 *   409  another run is still going
 *   500  the run had errors, also ones it could report to Keyll. The answer and the log say which
 *   504  the run took too long. The process ends, so that nothing of it is left when the next one starts
 */
import http from "node:http";
import { log } from "./run.mjs";

/** Shorter than the service's own timeout (55 seconds), after which Cloud Run would leave the run going without anyone waiting. */
export const LIMIT_MS = 50_000;

/**
 * @param {{ run: () => Promise<{ errors: string[] }>, limitMs?: number, exit?: (code: number) => void }} options
 */
export function createService({ run, limitMs = LIMIT_MS, exit = process.exit }) {
  let running = false;
  const answer = (res, status, body, done) => {
    if (res.writableEnded) return done?.();
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(`${JSON.stringify(body)}\n`, done);
  };

  const server = http.createServer(async (req, res) => {
    req.resume();
    if (req.url === "/ready" && req.method === "GET") {
      log("INFO", "reached");
      return answer(res, 200, { ok: true });
    }
    if (req.url !== "/") return answer(res, 404, { error: "Not found" });
    if (req.method !== "POST") return answer(res, 405, { error: "Send a POST to start a run" });
    if (running) {
      log("WARNING", "a run is still going, so this one is skipped");
      return answer(res, 409, { error: "A run is still going" });
    }
    running = true;
    const timer = setTimeout(() => {
      const error = `The run took longer than ${limitMs / 1000} seconds and was stopped`;
      log("ERROR", "run stopped", { error });
      const stop = setTimeout(() => exit(1), 1000);
      answer(res, 504, { error }, () => {
        clearTimeout(stop);
        exit(1);
      });
    }, limitMs);
    try {
      const summary = await run();
      const failed = summary.errors.length > 0;
      log(failed ? "ERROR" : "INFO", "run finished", summary);
      answer(res, failed ? 500 : 200, failed ? { error: summary.errors.join("; ").slice(0, 2000) } : { ok: true });
    } catch (error) {
      log("ERROR", "run crashed", { error: error.message });
      answer(res, 500, { error: error.message });
    } finally {
      clearTimeout(timer);
      running = false;
    }
  });
  return server;
}

/** Listens until it's told to stop, and then finishes the run that's going. */
export function serve({ run, port = Number(process.env.PORT || 8080) }) {
  const server = createService({ run });
  server.listen(port, () => log("INFO", "waiting for Cloud Scheduler", { port }));
  process.once("SIGTERM", () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
  });
  return server;
}
