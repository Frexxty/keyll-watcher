/**
 * Small fetch wrapper: JSON in and out (a text body goes out as it is), a timeout, and retries on 429 and 5xx. A 429 or 503 with a
 * Retry-After header waits as long as the header asks (up to maxWaitMs); otherwise the wait doubles each try.
 */

export class HttpError extends Error {
  /** @param {string} message @param {number} status @param {unknown} body @param {boolean} [maybeApplied] */
  constructor(message, status, body, maybeApplied = false) {
    super(message);
    this.status = status;
    this.body = body;
    /** One of the tries got no clear answer, so a change may have gone through although the last answer is an error. */
    this.maybeApplied = maybeApplied;
  }
}

/** The request never left, so nothing can have changed. */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: unknown, timeoutMs?: number, retries?: number, maxWaitMs?: number }} [options]
 */
export async function requestJson(url, { method = "GET", headers = {}, body, timeoutMs = 15_000, retries = 2, maxWaitMs = 30_000 } = {}) {
  let maybeApplied = false;
  for (let attempt = 0; ; attempt++) {
    let response;
    let text;
    try {
      response = await fetch(url, {
        method,
        headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
        body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      // The answer can also break off after its first line.
      text = await response.text();
    } catch (error) {
      if (!NEVER_SENT.has(error.cause?.code)) maybeApplied = true;
      if (attempt < retries) {
        await sleep(400 * 2 ** attempt);
        continue;
      }
      throw new HttpError(`${method} ${redact(url)} failed: ${error.message}`, 0, null, maybeApplied);
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (response.ok) return data;
    if (response.status >= 500 || response.status === 408) maybeApplied = true;
    if ((response.status === 429 || response.status >= 500) && attempt < retries) {
      await sleep(Math.min(retryAfterMs(response.headers.get("retry-after")) ?? 400 * 2 ** attempt, maxWaitMs));
      continue;
    }
    throw new HttpError(`${method} ${redact(url)} returned ${response.status}: ${errorText(data) || response.statusText}`, response.status, data, maybeApplied);
  }
}

/** The provider's own words for an error, from the shapes these APIs use: error, error.message, detail.message, detail[].msg, message. */
function errorText(data) {
  // AWS IAM answers in XML.
  if (typeof data === "string") return (/<Message>([^<]*)<\/Message>/.exec(data)?.[1] || "").slice(0, 300);
  if (!data || typeof data !== "object") return "";
  const detail = Array.isArray(data.detail) ? data.detail[0]?.msg : data.detail?.message;
  const said = data.error?.message || data.error || detail || data.message || data.Message;
  return typeof said === "string" ? said.slice(0, 300) : "";
}

/** Retry-After as seconds or an HTTP date, in milliseconds. Null when absent or unreadable. */
export function retryAfterMs(value, now = Date.now()) {
  if (!value) return null;
  if (/^\d+(\.\d+)?$/.test(value.trim())) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** Drop the query string from URLs in error messages, so filters and tokens never end up in logs. */
function redact(url) {
  return String(url).split("?")[0];
}
