// Slot assignment and the slot ledger (plan section 6). Pure functions, no I/O, all times UTC.
//
// A run is credited to the slot whose schedule fired it (github.event.schedule), never to the slot
// nearest its start. The intended slot is the most recent HH:17 UTC, in the hour the schedule string
// names, at or before created_at. delay = created_at - slot.
//   ON_TIME     delay < 45 min
//   LATE        45 min <= delay < 12 h   (credited, flagged)
//   UNASSIGNED  delay >= 12 h; empty or unknown string; created_at before its slot (maps to the
//               previous day, so delay > 12 h); and every non-scheduled run (recovery / test / lagos)
//   DUPLICATE   a second credited run for a slot that already has one
// Ledger states: PENDING (no credited run, slot < 12 h old), ON_TIME, LATE, MISSING (none after 12 h).

export const SLOT_MINUTE = 17;
export const ON_TIME_LIMIT_S = 45 * 60;
export const CREDIT_LIMIT_S = 12 * 3600;
export const SLOTS_PER_DAY = 24;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const SCHEDULE_STRINGS = Array.from({ length: 24 }, (_, h) => `17 ${h} * * *`);

/** The UTC hour a schedule string names, or null if it is not one of the 24. */
export function scheduleHour(schedule) {
  const s = typeof schedule === "string" ? schedule.trim() : "";
  const i = SCHEDULE_STRINGS.indexOf(s);
  return i === -1 ? null : i;
}

const toDate = (t) => (t instanceof Date ? t : new Date(t));

/** Most recent HH:17 UTC (HH from the string) at or before createdAt. Null for an unknown string. */
export function intendedSlot(schedule, createdAt) {
  const hour = scheduleHour(schedule);
  if (hour === null) return null;
  const c = toDate(createdAt);
  let slot = Date.UTC(c.getUTCFullYear(), c.getUTCMonth(), c.getUTCDate(), hour, SLOT_MINUTE, 0, 0);
  if (slot > c.getTime()) slot -= DAY_MS;
  return new Date(slot);
}

/**
 * Assign ONE run, ignoring duplicates (see assignRuns for those).
 * @param {{run_type: string, schedule_string?: string, created_at: string|Date}} run
 * @returns {{intended_slot: string, assignment: string, delay_s: number|null, reason: string}}
 */
export function assignRun(run) {
  if (run.run_type !== "scheduled") {
    return { intended_slot: "", assignment: "UNASSIGNED", delay_s: null, reason: `not_scheduled:${run.run_type}` };
  }
  const slot = intendedSlot(run.schedule_string, run.created_at);
  if (!slot) return { intended_slot: "", assignment: "UNASSIGNED", delay_s: null, reason: "unknown_schedule_string" };
  const delay_s = Math.round((toDate(run.created_at).getTime() - slot.getTime()) / 1000);
  const intended_slot = slot.toISOString();
  if (delay_s >= CREDIT_LIMIT_S) return { intended_slot, assignment: "UNASSIGNED", delay_s, reason: "delay_12h_or_more" };
  if (delay_s < ON_TIME_LIMIT_S) return { intended_slot, assignment: "ON_TIME", delay_s, reason: "" };
  return { intended_slot, assignment: "LATE", delay_s, reason: "" };
}

const runKey = (r) => `${r.run_id}#${r.run_attempt ?? 1}`;

/**
 * Assign every run, in created_at order (ties: run_id, run_attempt), marking DUPLICATEs.
 * @returns {Map<string, ReturnType<typeof assignRun>>} keyed by "run_id#run_attempt"
 */
export function assignRuns(runs) {
  const ordered = [...runs].sort(
    (a, b) =>
      toDate(a.created_at) - toDate(b.created_at) ||
      String(a.run_id).localeCompare(String(b.run_id)) ||
      Number(a.run_attempt ?? 1) - Number(b.run_attempt ?? 1),
  );
  const credited = new Set();
  const out = new Map();
  for (const r of ordered) {
    const a = assignRun(r);
    if (a.assignment === "ON_TIME" || a.assignment === "LATE") {
      if (credited.has(a.intended_slot)) {
        out.set(runKey(r), { ...a, assignment: "DUPLICATE", reason: "slot_already_credited" });
        continue;
      }
      credited.add(a.intended_slot);
    }
    out.set(runKey(r), a);
  }
  return out;
}

export { runKey };

/** The 720 expected slots: Day 0's first HH:17 at or after day0Start, then hourly. */
export function expectedSlots(day0Start, days = 30) {
  const s = toDate(day0Start);
  let first = Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate(), s.getUTCHours(), SLOT_MINUTE, 0, 0);
  if (first < s.getTime()) first += HOUR_MS;
  return Array.from({ length: days * SLOTS_PER_DAY }, (_, i) => new Date(first + i * HOUR_MS).toISOString());
}

/**
 * Rebuild the ledger from runs (never edited by hand).
 * @param {object[]} runs   rows of runs.csv (raw fields; assignments are recomputed)
 * @param {Date|string} now
 * @param {string[]} slots  from expectedSlots
 * @returns {{slot: string, state: string, run_id: string, run_attempt: string, delay_s: number|string}[]}
 */
export function buildLedger(runs, now, slots) {
  const assigned = assignRuns(runs);
  const bySlot = new Map();
  for (const r of runs) {
    const a = assigned.get(runKey(r));
    if (a && (a.assignment === "ON_TIME" || a.assignment === "LATE")) bySlot.set(a.intended_slot, { r, a });
  }
  const nowMs = toDate(now).getTime();
  return slots.map((slot) => {
    const hit = bySlot.get(slot);
    if (hit) return { slot, state: hit.a.assignment, run_id: String(hit.r.run_id), run_attempt: String(hit.r.run_attempt ?? 1), delay_s: hit.a.delay_s };
    const age = nowMs - Date.parse(slot);
    return { slot, state: age >= CREDIT_LIMIT_S * 1000 ? "MISSING" : "PENDING", run_id: "", run_attempt: "", delay_s: "" };
  });
}
