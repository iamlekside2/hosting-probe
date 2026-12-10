# hosting-probe

The hourly probe for the OS Techs free-hosting experiment. It has a slot ledger, so a late, dropped or duplicate run can never count as a success.

This folder is the root of the public repository github.com/iamlekside2/hosting-probe (since CP3, 8 Dec 2026).

## The clock

The hourly runs are started by a Cloudflare Worker (`clock/`), not by GitHub's schedule. Its cron fires at :17 UTC every hour and dispatches `probe.yml` with `clock_schedule` set to that hour's string (for example `17 5 * * *`) and `clock_fired_at` set to when it fired. GitHub's own schedule was removed on 10 Dec 2026: in the first dry run it ran every entry 8 to 15 hours late (data in `data/dryrun-1-github-schedule`). The Worker's only secret is a fine-grained GitHub token for this repository with Actions read and write. `SKIP_HOURS` in `clock/wrangler.toml` holds the dry run's deliberate 03:17 skip and must be emptied before Day 0.

## What one run does

1. **Run record.** It reads the clock's schedule string and GitHub's own `created_at` and `run_started_at`. It works out the intended slot and the assignment (see below).
2. **App-db warm-up.** One `SELECT 1` to the shared app database. This is logged as app-db warm-up and belongs to no result.
3. **Database checks.** Every active database gets the protocol in `lib/db-protocol.mjs` (plan section 7). Its pg version, Node version and runner are the same for all, with 30 s timeouts and TLS required.
4. **App copies.** It checks them one at a time, in a random order that is logged. For each copy it sends:
   - a first `GET /health`;
   - an immediate follow-up `GET /health`;
   - then `/`, `/db` and `/work`. Cloudflare has no `/work`.

   Every request has a 120 s timeout, and every latency up to 120 s is kept.
5. **Restarts.** It works out `restarted`, plus `restart_cause` for Group A, from the previous scheduled check of that copy.
6. **Logs.** It appends to the CSV logs and rebuilds `slots.csv` from `runs.csv`. Nobody edits `slots.csv` by hand.

Failures are data, so a run exits with an error only when the probe itself breaks.

## Slot assignment

The logic is in `lib/slots.mjs`, tested by T1–T12 and the boundaries in `test/slots.test.mjs`.

- **Intended slot:** the most recent HH:17 UTC, in the hour the schedule string names, at or before `created_at`.
- **ON_TIME:** delay under 45 min.
- **LATE:** delay from 45 min up to 12 h. It is credited to its slot.
- **UNASSIGNED:** a delay of 12 h or more, an empty or unknown string, or `created_at` before its slot. It is never credited.
- **DUPLICATE:** a second credited run for the same slot. A re-run attempt of a credited run is one too.
- **Recovery, test and Lagos runs:** these are recorded as UNASSIGNED, with `reason = not_scheduled:<type>`. They are never credited.
- **Who can be "scheduled":** only a clock dispatch (a `workflow_dispatch` with `clock_schedule` set, which sets `PROBE_CLOCK=1`) or a real `schedule` event can be a scheduled run. Its `trigger` is logged as `clock` or `schedule`. A run that claims to be scheduled without one becomes `test`. Anyone with write access to the repository could dispatch with `clock_schedule` by hand, so only the Worker should.
- **Ledger states:** PENDING (under 12 h old with no run), ON_TIME, LATE, or MISSING (no credited run after 12 h). A slot still in the future is PENDING.

## Files

The main results are in `data/`.

| File | One row per | Used for |
|---|---|---|
| `runs.csv` | Run | Assignment, delay and queue time, and the order the copies were checked in |
| `slots.csv` | Expected slot (720) | Scheduled-check success. Rebuilt on every run. |
| `probe.csv` | Request | Latency, outcome, server Date header, body fields, `idle_s`, `restarted`, `restart_cause`, and `slow_first_no_restart` |
| `db.csv` | Database protocol step | Connect, insert, count and `SELECT 1` timings, kept apart; persistence check; outcome and error class |
| `idle.csv` | Idle-copy check | The Day 0 and Day 30 checks |
| `events.csv` | Provider event, hand-entered | Columns `target,from,to,type`, where type is one of sleep, spin_down, wake, deploy, crash, oom, maintenance or allowance_stop. Read weekly from the event lists. |
| `lambda-labels.csv` | Lambda invocation | Written by `label-lambda.mjs` from an exported CloudWatch log |

The other runs are kept apart:

- the dry run (`"phase": "dryrun"`) writes to `data/dryrun/`;
- test runs write to `data/test/`;
- the Lagos check writes to `data/lagos/`.

## Commands

```
node run.mjs                          # hourly check (the workflow runs this)
node run.mjs --run-type recovery      # manual diagnosis run, never credited
node run.mjs --run-type lagos         # daily local check from Lagos: apps' /health only
node run.mjs --idle render-idle --day 0     # one GET /health to an idle copy
node run.mjs --idle neon-idle --day 30      # Day 30 database protocol (expects rows = 2)
node run.mjs --rebuild-slots
node label-lambda.mjs <exported-cloudwatch-log.txt>
npm test                              # TEST_DATABASE_URL=<throwaway local db> also runs the database tests
```

## Configuration

`targets.json` holds no secrets. Every URL comes from the environment variable it names. In Actions, database URLs are secrets and app URLs are variables. `phase` and the ledger start times (`dryrun.start_utc`, `experiment.day0_utc`) are set at CP3 and Day 0.

## Limits worth knowing

- **Dropped pending runs.** GitHub keeps at most one pending run per concurrency group. A pending run that a newer one replaces is cancelled, and its slot shows as MISSING.
- **Lagos traffic is invisible here.** The Lagos check runs on a PC, so the hourly probe can't see those requests. The first hourly check after a Lagos check can overstate `idle_s` for the copies it touched.
- **GitHub's schedule is not fit for hourly slots.** In dry run 1 (8 to 10 Dec 2026) every entry ran, in order, but 8.4 to 15.2 hours late, so most slots fell past the 12-hour limit. That is why the clock exists. How fast GitHub starts a dispatched run is measured in dry run 2 (`created_at` minus `clock_fired_at`).
- **Lambda labels need the logs.** They depend on CloudWatch logs being exported. A request with no REPORT line is `log_missing`, never "warm".
