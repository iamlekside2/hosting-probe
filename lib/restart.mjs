// Restart detection and restart cause (plan section 4). Pure functions.
//
// restarted:  CONFIRMED  both responses OK and bootedAt or instanceId changed
//             NO         both OK, neither changed
//             UNKNOWN    either response failed (or there is no earlier response)
// restart_cause (only when CONFIRMED):
//   idle_confirmed   a provider event shows sleep / spin-down / wake at that time
//   other_known      a deploy, crash, maintenance notice or allowance stop explains it
//   idle_consistent  idle >= documented window (Render 900 s, Railway 600 s), first request
//                    >= 3 x that copy's median follow-up, and no deploy/crash/maintenance
//   unexplained      anything else (incl. idle shorter than the window, and every Back4App case
//                    not explained by an event, since its sleep rule is unknown)

export const IDLE_WINDOWS_S = { render: 900, railway: 600 };
export const SLOW_FACTOR = 3;

const isOk = (r) => !!r && r.outcome === "ok" && !!r.body && (r.body.bootedAt || r.body.instanceId);

/**
 * @param {{outcome: string, body?: {bootedAt?: string, instanceId?: string}} | null} previous
 * @param {{outcome: string, body?: {bootedAt?: string, instanceId?: string}} | null} current
 */
export function classifyRestart(previous, current) {
  if (!isOk(previous) || !isOk(current)) return "UNKNOWN";
  const changed =
    previous.body.bootedAt !== current.body.bootedAt || previous.body.instanceId !== current.body.instanceId;
  return changed ? "CONFIRMED" : "NO";
}

export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

const SLEEP_EVENTS = new Set(["sleep", "spin_down", "wake"]);
const KNOWN_EVENTS = new Set(["deploy", "crash", "oom", "maintenance", "allowance_stop"]);

/**
 * @param {object} o
 * @param {string} o.restarted              from classifyRestart
 * @param {string} o.provider               e.g. "render", "railway", "back4app"
 * @param {number|null} o.idle_s            time since our last request to this copy
 * @param {number|null} o.first_ms          this check's first request duration
 * @param {number|null} o.median_followup_ms that copy's median follow-up duration
 * @param {{type: string}[]} [o.events]     provider events for the window (hand-entered from the event lists)
 * @returns {{restart_cause: string, cause_detail: string}}
 */
export function restartCause({ restarted, provider, idle_s, first_ms, median_followup_ms, events = [] }) {
  if (restarted !== "CONFIRMED") return { restart_cause: "", cause_detail: "" };
  const types = events.map((e) => e.type);
  const known = types.filter((t) => KNOWN_EVENTS.has(t));
  if (known.length) return { restart_cause: "other_known", cause_detail: [...new Set(known)].join("+") };
  if (types.some((t) => SLEEP_EVENTS.has(t))) return { restart_cause: "idle_confirmed", cause_detail: "provider_event" };
  const window = IDLE_WINDOWS_S[provider];
  if (
    window &&
    Number.isFinite(idle_s) &&
    idle_s >= window &&
    Number.isFinite(first_ms) &&
    Number.isFinite(median_followup_ms) &&
    median_followup_ms > 0 &&
    first_ms >= SLOW_FACTOR * median_followup_ms
  ) {
    return { restart_cause: "idle_consistent", cause_detail: `idle_s>=${window}` };
  }
  return { restart_cause: "unexplained", cause_detail: window ? "" : "no_documented_window" };
}

/** "slow first request, no restart": recorded apart, never counted as a cold start. */
export function slowFirstNoRestart({ restarted, first_ms, median_followup_ms }) {
  return (
    restarted === "NO" &&
    Number.isFinite(first_ms) &&
    Number.isFinite(median_followup_ms) &&
    median_followup_ms > 0 &&
    first_ms >= SLOW_FACTOR * median_followup_ms
  );
}
