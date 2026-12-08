// One timed HTTP request (plan sections 4 and 6). duration_ms is the client-measured time to the
// FULL response. A check fails only with no 200 within 120 s; every latency up to 120 s is kept.

export const REQUEST_TIMEOUT_MS = 120000;
const MAX_BODY = 64 * 1024;

/**
 * @param {string} url
 * @param {{timeoutMs?: number, fetchImpl?: typeof fetch}} [o]
 * @returns {Promise<{request_sent_at: string, response_at: string, duration_ms: number, outcome: string,
 *   http_status: number|string, server_date: string, body: object|null, error_class: string}>}
 */
export async function timedGet(url, { timeoutMs = REQUEST_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const request_sent_at = new Date().toISOString();
  const t0 = performance.now();
  const done = (extra) => ({
    request_sent_at,
    response_at: new Date().toISOString(),
    duration_ms: Math.round((performance.now() - t0) * 10) / 10,
    http_status: "",
    server_date: "",
    body: null,
    error_class: "",
    ...extra,
  });
  try {
    const res = await fetchImpl(url, { signal: ac.signal, headers: { "cache-control": "no-store" }, redirect: "manual" });
    const text = await res.text(); // full response, inside the timeout
    const r = done({
      outcome: res.status === 200 ? "ok" : "http_error",
      http_status: res.status,
      server_date: res.headers.get("date") ?? "",
    });
    r.body = parseBody(text.slice(0, MAX_BODY));
    return r;
  } catch (err) {
    const aborted = ac.signal.aborted || err?.name === "AbortError";
    const code = err?.cause?.code ?? err?.code ?? err?.name ?? "unknown";
    return done({ outcome: aborted ? "timeout" : "network_error", error_class: aborted ? "timeout" : String(code).slice(0, 40) });
  } finally {
    clearTimeout(timer);
  }
}

function parseBody(text) {
  try {
    const j = JSON.parse(text);
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}
