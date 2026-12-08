// T1-T12 from plan section 6, plus the boundaries. All times UTC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assignRun, assignRuns, runKey, buildLedger, expectedSlots, intendedSlot, SCHEDULE_STRINGS } from "../lib/slots.mjs";

const D = "2027-01-11";
const N = "2027-01-12"; // next day
const at = (day, hm, s = "00") => `${day}T${hm}:${s}.000Z`;
const S13 = "17 13 * * *";
const sched = (schedule_string, created_at, run_id = created_at) => ({ run_id, run_attempt: "1", run_type: "scheduled", schedule_string, created_at });
const ledgerAt = (runs, now, day = D) => new Map(buildLedger(runs, now, expectedSlots(at(day, "00:00"), 2)).map((r) => [r.slot, r]));

test("T1: 20 min late -> slot 13:17, ON_TIME, delay 20 min", () => {
  const a = assignRun(sched(S13, at(D, "13:37")));
  assert.equal(a.intended_slot, at(D, "13:17"));
  assert.equal(a.assignment, "ON_TIME");
  assert.equal(a.delay_s, 20 * 60);
});

test("T2: 70 min late -> slot 13:17 same day, LATE, delay 70 min; 14:17 untouched", () => {
  const r = sched(S13, at(D, "14:27"));
  const a = assignRun(r);
  assert.equal(a.intended_slot, at(D, "13:17"));
  assert.equal(a.assignment, "LATE");
  assert.equal(a.delay_s, 70 * 60);
  const l = ledgerAt([r], at(D, "14:30"));
  assert.equal(l.get(at(D, "13:17")).state, "LATE");
  assert.equal(l.get(at(D, "14:17")).state, "PENDING");
  assert.equal(l.get(at(D, "14:17")).run_id, "");
});

test("T3: run A 70 min late, run B on time -> A to 13:17 LATE, B to 14:17 ON_TIME, no DUPLICATE", () => {
  const A = sched(S13, at(D, "14:27"), "A");
  const B = sched("17 14 * * *", at(D, "14:21"), "B");
  const m = assignRuns([A, B]);
  assert.deepEqual([m.get(runKey(A)).intended_slot, m.get(runKey(A)).assignment], [at(D, "13:17"), "LATE"]);
  assert.deepEqual([m.get(runKey(B)).intended_slot, m.get(runKey(B)).assignment], [at(D, "14:17"), "ON_TIME"]);
  assert.ok(![...m.values()].some((x) => x.assignment === "DUPLICATE"));
  const l = ledgerAt([A, B], at(D, "14:30"));
  assert.equal(l.get(at(D, "13:17")).run_id, "A");
  assert.equal(l.get(at(D, "14:17")).run_id, "B");
});

test("T4: 150 min late -> slot 13:17, LATE; 14:17 and 15:17 untouched", () => {
  const r = sched(S13, at(D, "15:47"));
  const a = assignRun(r);
  assert.equal(a.intended_slot, at(D, "13:17"));
  assert.equal(a.assignment, "LATE");
  assert.equal(a.delay_s, 150 * 60);
  const l = ledgerAt([r], at(D, "15:50"));
  assert.equal(l.get(at(D, "14:17")).state, "PENDING");
  assert.equal(l.get(at(D, "15:17")).state, "PENDING");
});

test("T5: late across midnight (83 min) -> slot 23:17 the previous day, LATE", () => {
  const a = assignRun(sched("17 23 * * *", at(N, "00:40")));
  assert.equal(a.intended_slot, at(D, "23:17"));
  assert.equal(a.assignment, "LATE");
  assert.equal(a.delay_s, 83 * 60);
});

test("T6: 12 h or more late -> UNASSIGNED; 13:17 becomes MISSING", () => {
  const r = sched(S13, at(N, "01:30"));
  const a = assignRun(r);
  assert.equal(a.assignment, "UNASSIGNED");
  assert.equal(a.reason, "delay_12h_or_more");
  const l = ledgerAt([r], at(N, "01:30"));
  assert.equal(l.get(at(D, "13:17")).state, "MISSING");
});

test("T7: created_at before its slot -> maps to 13:17 yesterday (23 h 53 min), UNASSIGNED", () => {
  const a = assignRun(sched(S13, at(D, "13:10")));
  assert.equal(a.intended_slot, at("2027-01-10", "13:17"));
  assert.equal(a.delay_s, 23 * 3600 + 53 * 60);
  assert.equal(a.assignment, "UNASSIGNED");
});

test("T8: manual run -> recovery, never credited", () => {
  const r = { run_id: "m1", run_attempt: "1", run_type: "recovery", schedule_string: "", created_at: at(D, "13:20") };
  const a = assignRun(r);
  assert.equal(a.assignment, "UNASSIGNED");
  assert.equal(a.intended_slot, "");
  assert.equal(a.reason, "not_scheduled:recovery");
  const l = ledgerAt([r], at(D, "13:30"));
  assert.equal(l.get(at(D, "13:17")).state, "PENDING");
  // Even a manual run carrying a schedule string is not credited.
  assert.equal(assignRun({ ...r, run_type: "test", schedule_string: S13 }).assignment, "UNASSIGNED");
});

test("T9: unknown string '17 * * * *' -> UNASSIGNED", () => {
  const a = assignRun(sched("17 * * * *", at(D, "13:20")));
  assert.equal(a.assignment, "UNASSIGNED");
  assert.equal(a.reason, "unknown_schedule_string");
  assert.equal(assignRun(sched("", at(D, "13:20"))).assignment, "UNASSIGNED");
  assert.equal(assignRun(sched("17 24 * * *", at(D, "13:20"))).assignment, "UNASSIGNED");
});

test("T10: duplicate -> first ON_TIME, second DUPLICATE", () => {
  const r1 = sched(S13, at(D, "13:20"), "r1");
  const r2 = sched(S13, at(D, "13:25"), "r2");
  const m = assignRuns([r2, r1]); // input order must not matter
  assert.equal(m.get(runKey(r1)).assignment, "ON_TIME");
  assert.equal(m.get(runKey(r2)).assignment, "DUPLICATE");
  assert.equal(ledgerAt([r1, r2], at(D, "13:30")).get(at(D, "13:17")).run_id, "r1");
});

test("T11: no run by 14:30 -> PENDING; then a run at 18:00 -> LATE and credited", () => {
  assert.equal(ledgerAt([], at(D, "14:30")).get(at(D, "13:17")).state, "PENDING");
  const r = sched(S13, at(D, "18:00"));
  assert.equal(assignRun(r).assignment, "LATE");
  const slot = ledgerAt([r], at(D, "18:01")).get(at(D, "13:17"));
  assert.equal(slot.state, "LATE");
  assert.equal(slot.delay_s, 4 * 3600 + 43 * 60);
  // and 17:17 is not credited by it
  assert.equal(ledgerAt([r], at(D, "18:01")).get(at(D, "17:17")).state, "PENDING");
});

test("T12: no run for 13:17 by 01:17 next day -> MISSING, final", () => {
  assert.equal(ledgerAt([], at(N, "01:16", "59")).get(at(D, "13:17")).state, "PENDING");
  assert.equal(ledgerAt([], at(N, "01:17")).get(at(D, "13:17")).state, "MISSING");
  // a run arriving after that is UNASSIGNED and the slot stays MISSING
  const late = sched(S13, at(N, "01:20"));
  assert.equal(assignRun(late).assignment, "UNASSIGNED");
  assert.equal(ledgerAt([late], at(N, "01:20")).get(at(D, "13:17")).state, "MISSING");
});

test("boundaries: 44:59 ON_TIME, 45:00 LATE, 11:59:59 LATE, 12:00:00 UNASSIGNED, exactly on time", () => {
  assert.equal(assignRun(sched(S13, at(D, "14:01", "59"))).assignment, "ON_TIME");
  assert.equal(assignRun(sched(S13, at(D, "14:02"))).assignment, "LATE");
  assert.equal(assignRun(sched(S13, at(N, "01:16", "59"))).assignment, "LATE");
  assert.equal(assignRun(sched(S13, at(N, "01:17"))).assignment, "UNASSIGNED");
  const a = assignRun(sched(S13, at(D, "13:17")));
  assert.deepEqual([a.assignment, a.delay_s], ["ON_TIME", 0]);
});

test("a re-run attempt of a credited run is a DUPLICATE", () => {
  const r1 = sched(S13, at(D, "13:20"), "x");
  const r2 = { ...r1, run_attempt: "2" };
  const m = assignRuns([r1, r2]);
  assert.equal(m.get(runKey(r1)).assignment, "ON_TIME");
  assert.equal(m.get(runKey(r2)).assignment, "DUPLICATE");
});

test("the 24 schedule strings and the 720-slot ledger", () => {
  assert.equal(SCHEDULE_STRINGS.length, 24);
  assert.equal(SCHEDULE_STRINGS[0], "17 0 * * *");
  assert.equal(SCHEDULE_STRINGS[23], "17 23 * * *");
  for (let h = 0; h < 24; h++) assert.equal(intendedSlot(SCHEDULE_STRINGS[h], at(D, "23:59")).getUTCHours(), h);
  const slots = expectedSlots("2027-01-11T09:00:00.000Z", 30);
  assert.equal(slots.length, 720);
  assert.equal(slots[0], "2027-01-11T09:17:00.000Z");
  assert.equal(slots[719], "2027-02-10T08:17:00.000Z");
  assert.equal(expectedSlots("2027-01-11T09:20:00.000Z", 1)[0], "2027-01-11T10:17:00.000Z");
  const states = buildLedger([], "2027-01-11T09:00:00.000Z", slots).map((s) => s.state);
  assert.ok(states.every((s) => s === "PENDING"));
});
