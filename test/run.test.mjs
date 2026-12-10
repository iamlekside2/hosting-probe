// A whole probe run against local stand-ins: two fake app copies on localhost (one restarts between
// runs), the local Postgres as app-db and as one Group C database. Nothing leaves this PC.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main, allDbHistory } from "../run.mjs";
import { readCsv } from "../lib/csv.mjs";

const url = process.env.TEST_DATABASE_URL;
let tmp;
let servers = [];
let bootB = "2027-01-11T00:00:00.000Z";

function fakeApp(name, getBoot, { slowFirst = 0 } = {}) {
  let n = 0;
  const s = http.createServer(async (req, res) => {
    n++;
    if (slowFirst && n === 1) await new Promise((r) => setTimeout(r, slowFirst));
    const p = req.url.split("?")[0];
    res.setHeader("content-type", "application/json");
    if (p === "/health") return res.end(JSON.stringify({ ok: true, bootedAt: getBoot(), uptimeSec: 1, instanceId: `${name}-${getBoot()}`, provider: name, region: "local", version: "1.1.0", commit: "abc", requestId: null }));
    if (p === "/db") return res.end(JSON.stringify({ ok: true, connect_ms: 5, query_ms: 2, rows: 9, connection_path: "direct" }));
    if (p === "/work") return res.end(JSON.stringify({ ok: true, duration_ms: 123, rounds: 200 }));
    if (p === "/") {
      res.setHeader("content-type", "text/plain");
      return res.end("hosting-wake-test fixture\n");
    }
    res.statusCode = 404;
    res.end("{}");
  });
  return new Promise((r) => s.listen(0, "127.0.0.1", () => (servers.push(s), r(`http://127.0.0.1:${s.address().port}`))));
}

let baseA, baseB;
before(async () => {
  if (url) {
    // start from an empty table, so the persistence check (log vs count(*)) can be asserted
    const pg = (await import("pg")).default;
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("DROP TABLE IF EXISTS pings; CREATE TABLE pings (id serial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), source text)");
    await c.end();
  }
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "probe-test-"));
  baseA = await fakeApp("render", () => "2027-01-01T00:00:00.000Z");
  baseB = await fakeApp("railway", () => bootB);
  const cfg = {
    phase: "experiment",
    experiment: { day0_utc: "2027-01-11T00:00:00.000Z", days: 30 },
    app_db: { env: "APP_DB_URL", tls: "off" },
    apps: [
      { id: "render", group: "A", provider: "render", mode: "active", base_url_env: "T_A" },
      { id: "railway", group: "A", provider: "railway", mode: "active", base_url_env: "T_B" },
      { id: "vercel", group: "B", provider: "vercel", mode: "active", base_url_env: "T_MISSING" },
      { id: "render-idle", group: "A", provider: "render", mode: "idle", base_url_env: "T_A" },
    ],
    databases: [
      { id: "local-active", mode: "active", env: "DB_LOCAL", connection_path: "direct", tls: "off" },
      { id: "local-idle", mode: "idle", env: "DB_LOCAL", connection_path: "direct", tls: "off" },
      { id: "unset", mode: "active", env: "DB_UNSET", connection_path: "direct", tls: "off" },
    ],
  };
  fs.writeFileSync(path.join(tmp, "targets.json"), JSON.stringify(cfg));
});
after(() => {
  for (const s of servers) s.close();
});

const envFor = (extra = {}) => ({
  PROBE_SIMULATE: "1",
  PROBE_ALLOW_PLAINTEXT: "1",
  T_A: baseA,
  T_B: baseB,
  APP_DB_URL: url,
  DB_LOCAL: url,
  ...extra,
});

const run = (env, argv = []) =>
  main({ argv, env, configFile: path.join(tmp, "targets.json"), dataDir: path.join(tmp, "data"), log: () => {} });

test("two scheduled runs, a duplicate, a recovery run, the ledger and the restart rules", { skip: url ? false : "TEST_DATABASE_URL not set" }, async () => {
  process.env.PROBE_ALLOW_PLAINTEXT = "1";
  const r1 = await run(envFor({ PROBE_RUN_TYPE: "scheduled", PROBE_SCHEDULE: "17 13 * * *", PROBE_CREATED_AT: "2027-01-11T13:21:00.000Z", GITHUB_RUN_ID: "1001" }));
  assert.equal(r1.run.assignment, "ON_TIME");
  assert.equal(r1.run.intended_slot, "2027-01-11T13:17:00.000Z");

  // the railway copy restarts between checks; the render copy does not
  bootB = "2027-01-11T14:00:00.000Z";
  // late across midnight: credited to 23:17 the day before
  const r2 = await run(envFor({ PROBE_RUN_TYPE: "scheduled", PROBE_SCHEDULE: "17 23 * * *", PROBE_CREATED_AT: "2027-01-12T00:40:00.000Z", GITHUB_RUN_ID: "1002" }));
  assert.equal(r2.run.assignment, "LATE");
  assert.equal(r2.run.intended_slot, "2027-01-11T23:17:00.000Z");
  const r3 = await run(envFor({ PROBE_RUN_TYPE: "scheduled", PROBE_SCHEDULE: "17 14 * * *", PROBE_CREATED_AT: "2027-01-11T14:20:00.000Z", GITHUB_RUN_ID: "1003" }));
  assert.equal(r3.run.assignment, "ON_TIME");
  const r4 = await run(envFor({ PROBE_RUN_TYPE: "scheduled", PROBE_SCHEDULE: "17 14 * * *", PROBE_CREATED_AT: "2027-01-11T14:25:00.000Z", GITHUB_RUN_ID: "1004" }));
  assert.equal(r4.run.assignment, "DUPLICATE");
  const r5 = await run(envFor({ PROBE_RUN_TYPE: "recovery", GITHUB_RUN_ID: "1005" }));
  assert.equal(r5.run.assignment, "UNASSIGNED");
  assert.equal(r5.run.run_type, "recovery");

  const dir = path.join(tmp, "data");
  const runs = readCsv(path.join(dir, "runs.csv"));
  assert.equal(runs.length, 5);
  assert.ok(runs.every((r) => r.target_order.split(" ").length === 3));

  const slots = readCsv(path.join(dir, "slots.csv"));
  assert.equal(slots.length, 720);
  const s13 = slots.find((s) => s.slot === "2027-01-11T13:17:00.000Z");
  assert.deepEqual([s13.state, s13.run_id], ["ON_TIME", "1001"]);
  const s23 = slots.find((s) => s.slot === "2027-01-11T23:17:00.000Z");
  assert.deepEqual([s23.state, s23.run_id], ["LATE", "1002"]);
  const s14 = slots.find((s) => s.slot === "2027-01-11T14:17:00.000Z");
  assert.deepEqual([s14.state, s14.run_id], ["ON_TIME", "1003"]);

  const probe = readCsv(path.join(dir, "probe.csv"));
  const firsts = (target) => probe.filter((r) => r.target === target && r.route === "/health" && r.position === "first");
  assert.deepEqual(firsts("render").map((r) => r.restarted), ["UNKNOWN", "NO", "NO", "NO", "NO"]);
  assert.deepEqual(firsts("railway").map((r) => r.restarted), ["UNKNOWN", "CONFIRMED", "NO", "NO", "NO"]);
  // a short idle before the restart: never idle_consistent
  assert.equal(firsts("railway")[1].restart_cause, "unexplained");
  assert.ok(probe.filter((r) => r.position === "follow-up").every((r) => r.restarted === "NO"));
  // every route of a configured copy was called, credited rows carry the slot, others don't
  const r1rows = probe.filter((r) => r.run_id === "1001" && r.target === "render").map((r) => `${r.route}:${r.position}`);
  assert.deepEqual(r1rows, ["/health:first", "/health:follow-up", "/:first", "/db:first", "/work:first"]);
  assert.ok(probe.filter((r) => r.run_id === "1001").every((r) => r.slot === "2027-01-11T13:17:00.000Z"));
  assert.ok(probe.filter((r) => r.run_id === "1004").every((r) => r.slot === "" && r.assignment === "DUPLICATE"));
  assert.ok(probe.filter((r) => r.target === "vercel").every((r) => r.outcome === "not_configured"));
  const work = probe.find((r) => r.route === "/work");
  assert.equal(work.work_ms, "123");

  const db = readCsv(path.join(dir, "db.csv"));
  const firstRun = db.filter((r) => r.run_id === "1001").map((r) => `${r.db}:${r.step}:${r.outcome}`);
  assert.deepEqual(firstRun, [
    "app-db:warmup:ok",
    "local-active:1_first_connect:ok",
    "local-active:2_first_queries:ok",
    "local-active:3_reuse_queries:ok",
    "local-active:4_new_connection:ok",
    "unset:1_first_connect:not_configured",
  ]);
  // persistence check uses our own earlier inserts from the log
  const lastCount = db.filter((r) => r.db === "local-active" && r.step === "3_reuse_queries").at(-1);
  assert.equal(lastCount.rows_match, "yes");

  // nothing secret in any file
  const all = ["runs.csv", "probe.csv", "db.csv", "slots.csv"].map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
  assert.ok(!all.includes(new URL(url).password));
  assert.ok(!all.includes("postgres://"));
});

test("a clock dispatch is a scheduled run; a dispatch without the clock flag is not", { skip: url ? false : "TEST_DATABASE_URL not set" }, async () => {
  const clock = await run(envFor({
    GITHUB_EVENT_NAME: "workflow_dispatch", PROBE_CLOCK: "1", PROBE_RUN_TYPE: "scheduled", PROBE_SCHEDULE: "17 15 * * *",
    PROBE_CLOCK_FIRED_AT: "2027-01-11T15:17:02.000Z", PROBE_CREATED_AT: "2027-01-11T15:17:04.000Z", GITHUB_RUN_ID: "2001",
  }));
  assert.equal(clock.run.run_type, "scheduled");
  assert.equal(clock.run.trigger, "clock");
  assert.equal(clock.run.assignment, "ON_TIME");
  assert.equal(clock.run.intended_slot, "2027-01-11T15:17:00.000Z");
  const row = readCsv(path.join(tmp, "data", "runs.csv")).find((r) => r.run_id === "2001");
  assert.equal(row.clock_fired_at, "2027-01-11T15:17:02.000Z");

  // a hand-made dispatch asking for "scheduled" without the clock flag is only a test
  const hand = await run({ ...envFor(), PROBE_SIMULATE: "", GITHUB_EVENT_NAME: "workflow_dispatch", PROBE_RUN_TYPE: "scheduled", PROBE_SCHEDULE: "17 16 * * *" });
  assert.equal(hand.run.run_type, "test");
  assert.equal(hand.run.assignment, "UNASSIGNED");
  // a clock dispatch must have GitHub's run record for its delay
  await assert.rejects(run({ ...envFor(), PROBE_SIMULATE: "", GITHUB_EVENT_NAME: "workflow_dispatch", PROBE_CLOCK: "1", PROBE_SCHEDULE: "17 16 * * *" }), /run record/);
});

test("a run that is not a schedule event can never be scheduled; Lagos and idle checks go elsewhere", { skip: url ? false : "TEST_DATABASE_URL not set" }, async () => {
  const fake = await run({ ...envFor(), PROBE_SIMULATE: "", PROBE_RUN_TYPE: "scheduled", PROBE_SCHEDULE: "17 13 * * *" });
  assert.equal(fake.run.run_type, "test");
  assert.equal(fake.run.assignment, "UNASSIGNED");
  assert.equal(fake.dir, path.join(tmp, "data", "test"));

  const lagos = await run(envFor({ PROBE_RUN_TYPE: "lagos" }));
  assert.equal(lagos.dir, path.join(tmp, "data", "lagos"));
  assert.equal(lagos.dbRows.length, 0); // no database checks from Lagos
  assert.ok(lagos.requests.filter((r) => r.outcome !== "not_configured").every((r) => r.route === "/health"));
  assert.equal(lagos.ledger, null);

  const idle = await run(envFor(), ["--idle", "render-idle", "--day", "0"]);
  assert.equal(idle.idle.length, 1); // exactly one request
  const idleDb = await run(envFor(), ["--idle", "local-idle", "--day", "0"]);
  assert.equal(idleDb.idle[0].step, "day0_create_insert");
  const rows = readCsv(path.join(tmp, "data", "test", "idle.csv"));
  assert.deepEqual(rows.map((r) => r.kind), ["app", "db"]);
});

test("row counts and idle time read db.csv from every data folder (the table outlives a folder)", async () => {
  const { countPriorInserts, idleSeconds } = await import("../lib/db-protocol.mjs");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "probe-hist-"));
  const head = "at,db,step,outcome\n";
  fs.mkdirSync(path.join(base, "dryrun-1-github-schedule"));
  fs.writeFileSync(path.join(base, "dryrun-1-github-schedule", "db.csv"), head + "2026-12-09T10:18:00Z,neon-active,2_first_queries,ok\n2026-12-09T10:18:01Z,neon-active,3_reuse_queries,ok\n");
  fs.mkdirSync(path.join(base, "dryrun"));
  fs.writeFileSync(path.join(base, "dryrun", "db.csv"), head + "2026-12-10T16:18:00Z,neon-active,2_first_queries,ok\n");
  fs.mkdirSync(path.join(base, "lagos"));
  const rows = allDbHistory(base);
  assert.equal(rows.length, 3);
  assert.equal(countPriorInserts(rows, "neon-active"), 3);
  assert.equal(idleSeconds(rows, "neon-active", "2026-12-10T17:18:00Z"), 3600);
  assert.deepEqual(allDbHistory(path.join(base, "missing")), []);
  fs.rmSync(base, { recursive: true, force: true });
});
