// Lambda REPORT-line parsing and the five labels (plan section 4). Pure functions.
// A missing Init Duration is never automatically called warm.
//
//   init_reported              REPORT has Init Duration
//   reused_environment         no Init Duration, same instanceId as an earlier successful invocation
//                              (the only label called "warm")
//   possible_suppressed_init   no Init Duration, new instanceId, previous invocation of the function failed
//   new_env_init_not_reported  no Init Duration, new instanceId
//   log_missing                no REPORT line for the request ID

const num = (s) => (s === undefined ? null : Number(s));

/** Parse one REPORT line, or return null if the line is not one. */
export function parseReportLine(line) {
  const m = /REPORT RequestId:\s*([0-9a-fA-F-]+)/.exec(line ?? "");
  if (!m) return null;
  const field = (name) => {
    const f = new RegExp(`${name}:\\s*([\\d.]+)\\s*(?:ms|MB)`).exec(line);
    return f ? f[1] : undefined;
  };
  return {
    requestId: m[1],
    durationMs: num(field("(?<!Billed |Init |Restore )Duration")),
    billedMs: num(field("Billed Duration")),
    memorySizeMb: num(field("Memory Size")),
    maxMemoryMb: num(field("Max Memory Used")),
    initMs: num(field("Init Duration")),
  };
}

/** All REPORT lines in a log export, keyed by request ID. */
export function parseReports(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const r = parseReportLine(line);
    if (r) out.set(r.requestId, r);
  }
  return out;
}

/**
 * @param {object} o
 * @param {ReturnType<typeof parseReportLine>|null|undefined} o.report
 * @param {string|null} o.instanceId                this invocation's instanceId (from the response body)
 * @param {Set<string>} o.seenInstanceIds           instanceIds of EARLIER successful invocations
 * @param {boolean} o.previousFailed                did the previous invocation of the function fail?
 */
export function lambdaLabel({ report, instanceId, seenInstanceIds, previousFailed }) {
  if (!report) return "log_missing";
  if (report.initMs !== null && report.initMs !== undefined) return "init_reported";
  if (instanceId && seenInstanceIds.has(instanceId)) return "reused_environment";
  if (previousFailed) return "possible_suppressed_init";
  return "new_env_init_not_reported";
}

/**
 * Label every Lambda invocation in request order.
 * @param {{request_id: string, instance_id: string, outcome: string}[]} requests  in sent order
 * @param {Map<string, object>} reports
 */
export function labelInvocations(requests, reports) {
  const seen = new Set();
  let previousFailed = false;
  return requests.map((q) => {
    const report = q.request_id ? reports.get(q.request_id) : undefined;
    const label = lambdaLabel({ report, instanceId: q.instance_id || null, seenInstanceIds: seen, previousFailed });
    const ok = q.outcome === "ok";
    if (ok && q.instance_id) seen.add(q.instance_id);
    previousFailed = !ok;
    return { ...q, label, init_ms: report?.initMs ?? "", report_duration_ms: report?.durationMs ?? "" };
  });
}
