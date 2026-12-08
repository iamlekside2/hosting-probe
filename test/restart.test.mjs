import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyRestart, restartCause, slowFirstNoRestart, median, IDLE_WINDOWS_S } from "../lib/restart.mjs";

const ok = (bootedAt, instanceId) => ({ outcome: "ok", body: { bootedAt, instanceId } });

test("restarted: CONFIRMED when bootedAt or instanceId changed, NO when neither, UNKNOWN on any failure", () => {
  assert.equal(classifyRestart(ok("t1", "a"), ok("t2", "a")), "CONFIRMED");
  assert.equal(classifyRestart(ok("t1", "a"), ok("t1", "b")), "CONFIRMED");
  assert.equal(classifyRestart(ok("t1", "a"), ok("t1", "a")), "NO");
  assert.equal(classifyRestart({ outcome: "timeout" }, ok("t1", "a")), "UNKNOWN");
  assert.equal(classifyRestart(ok("t1", "a"), { outcome: "http_error", body: null }), "UNKNOWN");
  assert.equal(classifyRestart(null, ok("t1", "a")), "UNKNOWN");
});

test("windows are Render 900 s and Railway 600 s; Back4App has none", () => {
  assert.deepEqual(IDLE_WINDOWS_S, { render: 900, railway: 600 });
});

const base = { restarted: "CONFIRMED", provider: "render", idle_s: 3600, first_ms: 30000, median_followup_ms: 200 };

test("idle_consistent: idle >= window, first >= 3x median follow-up, no deploy/crash/maintenance", () => {
  assert.equal(restartCause(base).restart_cause, "idle_consistent");
  assert.equal(restartCause({ ...base, provider: "railway", idle_s: 600, first_ms: 600 }).restart_cause, "idle_consistent");
});

test("idle shorter than the window -> unexplained", () => {
  assert.equal(restartCause({ ...base, idle_s: 899 }).restart_cause, "unexplained");
  assert.equal(restartCause({ ...base, provider: "railway", idle_s: 599 }).restart_cause, "unexplained");
});

test("first request not >= 3x the median follow-up -> unexplained", () => {
  assert.equal(restartCause({ ...base, first_ms: 599 }).restart_cause, "unexplained");
  assert.equal(restartCause({ ...base, first_ms: 600 }).restart_cause, "idle_consistent");
  assert.equal(restartCause({ ...base, median_followup_ms: null }).restart_cause, "unexplained");
});

test("a deploy, crash, maintenance or allowance stop -> other_known, even after a long idle", () => {
  for (const type of ["deploy", "crash", "oom", "maintenance", "allowance_stop"]) {
    const r = restartCause({ ...base, events: [{ type }] });
    assert.equal(r.restart_cause, "other_known");
    assert.equal(r.cause_detail, type);
  }
});

test("a provider sleep/wake event -> idle_confirmed", () => {
  assert.equal(restartCause({ ...base, events: [{ type: "wake" }] }).restart_cause, "idle_confirmed");
  assert.equal(restartCause({ ...base, idle_s: 10, events: [{ type: "spin_down" }] }).restart_cause, "idle_confirmed");
});

test("Back4App restarts are never idle_consistent", () => {
  const r = restartCause({ ...base, provider: "back4app", idle_s: 86400, first_ms: 99999 });
  assert.equal(r.restart_cause, "unexplained");
  assert.equal(restartCause({ ...base, provider: "back4app", events: [{ type: "deploy" }] }).restart_cause, "other_known");
});

test("no cause unless the restart is CONFIRMED", () => {
  assert.equal(restartCause({ ...base, restarted: "NO" }).restart_cause, "");
  assert.equal(restartCause({ ...base, restarted: "UNKNOWN" }).restart_cause, "");
});

test("slow first request with no restart is flagged apart, not as a cold start", () => {
  assert.equal(slowFirstNoRestart({ restarted: "NO", first_ms: 900, median_followup_ms: 200 }), true);
  assert.equal(slowFirstNoRestart({ restarted: "NO", first_ms: 500, median_followup_ms: 200 }), false);
  assert.equal(slowFirstNoRestart({ restarted: "CONFIRMED", first_ms: 900, median_followup_ms: 200 }), false);
});

test("median", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([NaN, 5]), 5);
});
