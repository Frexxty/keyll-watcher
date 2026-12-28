/**
 * AWS Signature Version 4, for the few calls in bedrock.mjs. Signs the method, path, query, body and headers with the
 * watcher's own access key. The secret only goes into the hashes, never into a request.
 */
import { createHash, createHmac } from "node:crypto";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const hmac = (key, text) => createHmac("sha256", key).update(text).digest();
const encode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * The headers to send, with Authorization among them.
 * @param {{ method: string, url: string, service: string, region: string, headers?: Record<string, string>, body?: string, now?: Date }} request
 * @param {{ accessKeyId: string, secretAccessKey: string, sessionToken?: string }} credentials
 */
export function signedHeaders({ method, url, service, region, headers = {}, body = "", now = new Date() }, { accessKeyId, secretAccessKey, sessionToken }) {
  const { host, pathname, searchParams } = new URL(url);
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = stamp.slice(0, 8);
  const all = { ...headers, "X-Amz-Date": stamp, ...(sessionToken && { "X-Amz-Security-Token": sessionToken }) };
  const signed = Object.entries({ ...all, host }).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, " ")]).sort(([a], [b]) => (a < b ? -1 : 1));
  const names = signed.map(([k]) => k).join(";");
  const query = [...searchParams].map(([k, v]) => `${encode(k)}=${encode(v)}`).sort().join("&");
  const canonical = [method, pathname, query, ...signed.map(([k, v]) => `${k}:${v}`), "", names, sha256(body)].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const key = [day, region, service, "aws4_request"].reduce(hmac, `AWS4${secretAccessKey}`);
  const signature = createHmac("sha256", key).update(["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n")).digest("hex");
  return { ...all, Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}` };
}
