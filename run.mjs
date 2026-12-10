#!/usr/bin/env node
// The hourly probe (plan section 6). One run = app-db warm-up, the database checks, then every
// active app copy one at a time in a random, logged order. Appends to the CSV logs and rebuilds
// slots.csv from runs.csv. Failures are data: the run exits 0 unless the probe itself breaks.
//
//   node run.mjs                         hourly check; run type from GitHub (schedule or clock dispatch -> scheduled)
//   node run.mjs --run-type recovery     manual diagnosis run, never credited
//   node run.mjs --run-type test         test run, never credited
//   node run.mjs --run-type lagos        the daily local check from Lagos (apps' /health only, own folder)
//   node run.mjs --idle <id> --day 0|30  one idle-copy check (app: one GET /health; db: day0/day30 protocol)
//   node run.mjs --rebuild-slots         only rebuild slots.csv
//
// Secrets (database URLs) come from environment variables named in targets.json. Nothing here prints
// a URL, a connection string or a token.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { readCsv, appendCsv, writeCsv } from "./lib/csv.mjs";
import { assignRuns, runKey, expectedSlots, buildLedger } from "./lib/slots.mjs";
import { classifyRestart, restartCause, slowFirstNoRestart, median } from "./lib/restart.mjs";
import { runDbProtocol, countPriorInserts, idleSeconds } from "./lib/db-protocol.mjs";
import { timedGet } from "./lib/http-check.mjs";

export const PROBE_VERSION = "1.1.0";
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const RUN_COLUMNS = [
  "run_id", "run_attempt", "trigger", "run_type", "phase", "location", "schedule_string",
  "created_at", "run_started_at", "runner_start", "intended_slot", "assignment", "reason",
  "delay_s", "queue_s", "target_order", "probe_version", "clock_fired_at",
];
export const PROBE_COLUMNS = [
  "run_id", "run_attempt", "run_type", "location", "slot", "assignment", "seq", "target", "group",
  "provider", "route", "position", "request_sent_at", "response_at", "duration_ms", "outcome",
  "http_status", "error_class", "server_date", "booted_at", "instance_id", "platform_request_id",
  "version", "commit", "region", "connect_ms", "query_ms", "rows", "connection_path", "work_ms",
  "idle_s", "restarted", "restart_cause", "cause_detail", "slow_first_no_restart", "median_followup_ms",
];
export const DB_COLUMNS = [
  "run_id", "run_attempt", "run_type", "slot", "assignment", "at", "db", "mode", "step",
  "connection_path", "idle_s", "idle_tag", "connect_ms", "insert_ms", "count_ms", "select1_ms",
  "rows", "rows_expected", "rows_match", "reused", "tls_used", "outcome", "error_class",
];
export const SLOT_COLUMNS = ["slot", "state", "run_id", "run_attempt", "delay_s"];
export const IDLE_COLUMNS = ["kind", "day", ...new Set([...PROBE_COLUMNS, ...DB_COLUMNS])];

const RUN_TYPES = new Set(["scheduled", "recovery", "test", "lagos"]);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    out[k] = v;
  }
  return out;
}

function shuffle(list, rand = crypto.randomInt) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const num = (v) => (v === "" || v === null || v === undefined ? NaN : Number(v));
const secs = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 1000);

/** GitHub's own run record: created_at and run_started_at (REST API with the built-in token). */
async function githubRunTimes(env, fetchImpl) {
  const { GITHUB_API_URL = "https://api.github.com", GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_TOKEN } = env;
  if (!GITHUB_REPOSITORY || !GITHUB_RUN_ID || !GITHUB_TOKEN) return null;
  const res = await fetchImpl(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`, {
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`GitHub run lookup failed: HTTP ${res.status}`);
  const j = await res.json();
  return { created_at: j.created_at, run_started_at: j.run_started_at };
}

export function loadConfig(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Where a run type's logs go. The Lagos check and the dry run never mix with the results. */
export function dataDirFor(config, runType, baseDir) {
  if (runType === "lagos") return path.join(baseDir, "lagos");
  if (config.phase === "dryrun") return path.join(baseDir, "dryrun");
  if (runType === "test") return path.join(baseDir, "test");
  return baseDir;
}

/**
 * Every db.csv row we have logged, from the data folder and each folder under it.
 * The databases keep their rows across phases (dry runs, tests, the experiment), so the
 * expected row count and the idle time come from all of them, not just this run's folder.
 */
export function allDbHistory(baseDir) {
  const files = [path.join(baseDir, "db.csv")];
  if (fs.existsSync(baseDir)) {
    for (const e of fs.readdirSync(baseDir, { withFileTypes: true })) if (e.isDirectory()) files.push(path.join(baseDir, e.name, "db.csv"));
  }
  return files.flatMap((f) => readCsv(f)).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

function ledgerWindow(config) {
  if (config.phase === "dryrun") return config.dryrun?.start_utc ? [config.dryrun.start_utc, config.dryrun.days ?? 2] : null;
  return config.experiment?.day0_utc ? [config.experiment.day0_utc, config.experiment.days ?? 30] : null;
}

export function rebuildSlots(config, dir, now = new Date()) {
  const w = ledgerWindow(config);
  if (!w) return null;
  const runs = readCsv(path.join(dir, "runs.csv"));
  const ledger = buildLedger(runs, now, expectedSlots(w[0], w[1]));
  writeCsv(path.join(dir, "slots.csv"), SLOT_COLUMNS, ledger);
  return ledger;
}

function bodyFields(body) {
  const b = body ?? {};
  return {
    booted_at: b.bootedAt ?? "",
    instance_id: b.instanceId ?? "",
    platform_request_id: b.requestId ?? "",
    version: b.version ?? "",
    commit: b.commit ?? "",
    region: b.region ?? "",
    connect_ms: b.connect_ms ?? "",
    query_ms: b.query_ms ?? "",
    rows: b.rows ?? "",
    connection_path: b.connection_path ?? "",
    work_ms: b.duration_ms ?? "",
  };
}

const toCheck = (row) =>
  row ? { outcome: row.outcome, body: { bootedAt: row.booted_at || undefined, instanceId: row.instance_id || undefined } } : null;

/** Events hand-entered from the providers' event and deploy lists: target, from, to, type. */
function eventsFor(events, target, fromIso, toIso) {
  return events.filter(
    (e) => e.target === target && (!fromIso || (e.to || e.from) >= fromIso) && e.from <= toIso,
  );
}

/**
 * One probe run.
 * @param {object} o
 * @param {string[]} [o.argv]
 * @param {Record<string,string|undefined>} [o.env]
 * @param {typeof fetch} [o.fetchImpl]
 * @param {string} [o.configFile]
 * @param {string} [o.dataDir]       base data folder (default ./data)
 * @param {(n:number)=>number} [o.rand]
 * @param {(s:string)=>void} [o.log]
 */
export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = fetch,
  configFile = path.join(HERE, "targets.json"),
  dataDir = path.join(HERE, "data"),
  rand,
  log = (s) => console.log(s),
} = {}) {
  const args = parseArgs(argv);
  const config = loadConfig(args.targets ? path.resolve(args.targets) : configFile);

  if (args["rebuild-slots"]) {
    const dir = dataDirFor(config, "scheduled", dataDir);
    const l = rebuildSlots(config, dir);
    log(l ? `slots.csv rebuilt: ${l.length} slots` : "no ledger window configured (experiment.day0_utc / dryrun.start_utc)");
    return { ledger: l };
  }

  // ---- run identity -------------------------------------------------------------------------
  const runner_start = new Date().toISOString();
  const isSchedule = env.GITHUB_EVENT_NAME === "schedule";
  // The clock: a Cloudflare Worker cron dispatches the workflow each hour with the schedule string
  // of the hour it fired for (GitHub's own schedule ran 8-15 h late in the first dry run).
  const isClock = env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.PROBE_CLOCK === "1" && !!env.PROBE_SCHEDULE;
  const timed = isSchedule || isClock;
  let runType = args["run-type"] || env.PROBE_RUN_TYPE || (timed ? "scheduled" : "test");
  if (!RUN_TYPES.has(runType)) throw new Error(`unknown run type: ${runType}`);
  // Only a schedule event, a clock dispatch (or an explicit local simulation for tests) can be a scheduled run.
  if (runType === "scheduled" && !timed && env.PROBE_SIMULATE !== "1") runType = "test";
  if (timed) runType = "scheduled";

  const gh = env.PROBE_SIMULATE === "1" ? null : await githubRunTimes(env, fetchImpl);
  // A scheduled run's delay must come from GitHub's created_at, never from the runner clock.
  if (timed && !gh && env.PROBE_SIMULATE !== "1") throw new Error("scheduled run without GitHub's run record (GITHUB_TOKEN missing?)");
  const created_at = env.PROBE_CREATED_AT || gh?.created_at || runner_start;
  const run_started_at = env.PROBE_RUN_STARTED_AT || gh?.run_started_at || runner_start;
  const run = {
    run_id: env.GITHUB_RUN_ID || `local-${runner_start.replace(/[-:.TZ]/g, "")}-${crypto.randomBytes(3).toString("hex")}`,
    run_attempt: env.GITHUB_RUN_ATTEMPT || "1",
    trigger: isClock ? "clock" : env.GITHUB_EVENT_NAME || "local",
    run_type: runType,
    phase: config.phase ?? "experiment",
    location: runType === "lagos" ? "lagos" : env.GITHUB_ACTIONS === "true" ? "github-us" : "local",
    schedule_string: runType === "scheduled" ? env.PROBE_SCHEDULE ?? "" : "",
    created_at,
    run_started_at,
    runner_start,
    probe_version: PROBE_VERSION,
    // when the clock Worker fired (its own clock), so Cloudflare's lag and GitHub's lag can be told apart
    clock_fired_at: isClock ? env.PROBE_CLOCK_FIRED_AT ?? "" : "",
  };

  const dir = dataDirFor(config, runType, dataDir);
  const files = {
    runs: path.join(dir, "runs.csv"),
    probe: path.join(dir, "probe.csv"),
    db: path.join(dir, "db.csv"),
    idle: path.join(dir, "idle.csv"),
    events: path.join(dir, "events.csv"),
  };

  // ---- idle-copy check: one request or one protocol run, nothing else -------------------------
  if (args.idle) return idleCheck({ args, config, env, fetchImpl, run, files, log });

  // ---- assignment (recomputed with every earlier run, so DUPLICATE is decided in order) --------
  const priorRuns = readCsv(files.runs);
  const assigned = assignRuns([...priorRuns, run]).get(runKey(run));
  Object.assign(run, assigned, {
    queue_s: secs(created_at, run_started_at),
  });
  const credited = run.assignment === "ON_TIME" || run.assignment === "LATE";
  const slot = credited ? run.intended_slot : "";
  const stamp = { run_id: run.run_id, run_attempt: run.run_attempt, run_type: run.run_type, slot, assignment: run.assignment };
  log(`run ${run.run_id} type=${run.run_type} assignment=${run.assignment}${run.intended_slot ? ` slot=${run.intended_slot}` : ""}`);

  // ---- 1. app-db warm-up, then 2. database checks (not from Lagos) ----------------------------
  const dbHistory = allDbHistory(dataDir);
  const dbRows = [];
  if (runType !== "lagos") {
    const appDb = config.app_db;
    if (appDb) {
      const url = env[appDb.env];
      const rows = url
        ? await runDbProtocol({ id: "app-db", mode: "warmup", connectionString: url, tls: appDb.tls, connection_path: "direct" })
        : [{ at: new Date().toISOString(), db: "app-db", mode: "warmup", step: "warmup", outcome: "not_configured" }];
      dbRows.push(...rows);
      log(`app-db warm-up: ${rows[0].outcome}`);
    }
    for (const d of (config.databases ?? []).filter((x) => x.mode === "active" && x.enabled !== false)) {
      const url = env[d.env];
      if (!url) {
        dbRows.push({ at: new Date().toISOString(), db: d.id, mode: "hourly", step: "1_first_connect", outcome: "not_configured" });
        log(`${d.id}: not_configured`);
        continue;
      }
      const at = new Date().toISOString();
      const rows = await runDbProtocol({
        id: d.id,
        mode: "hourly",
        connectionString: url,
        tls: d.tls,
        connection_path: d.connection_path,
        idle_s: idleSeconds(dbHistory, d.id, at),
        prior_inserts: countPriorInserts(dbHistory, d.id),
        source: `probe-${runType}`,
      });
      dbRows.push(...rows);
      log(`${d.id}: ${rows.map((r) => `${r.step}=${r.outcome}`).join(" ")}`);
    }
  }
  appendCsv(files.db, DB_COLUMNS, dbRows.map((r) => ({ ...stamp, ...r })));

  // ---- 3. app copies, one at a time, random logged order ---------------------------------------
  const history = readCsv(files.probe);
  const events = readCsv(files.events);
  const apps = (config.apps ?? []).filter((a) => a.mode === "active" && a.enabled !== false);
  const order = shuffle(apps, rand);
  run.target_order = order.map((a) => a.id).join(" ");
  const out = [];
  let seq = 0;
  const comparable = (r) => (runType === "scheduled" || runType === "recovery" ? r.run_type === "scheduled" : r.run_type === runType);

  for (const app of order) {
    const base = env[app.base_url_env];
    if (!base) {
      out.push({ ...stamp, seq: ++seq, target: app.id, group: app.group, provider: app.provider, route: "/health", position: "first", outcome: "not_configured" });
      log(`${app.id}: not_configured`);
      continue;
    }
    const mine = history.filter((r) => r.target === app.id);
    const lastAny = mine.filter((r) => r.response_at).at(-1);
    const prevHealth = mine.filter((r) => r.route === "/health" && comparable(r)).at(-1);
    const followups = mine
      .filter((r) => r.route === "/health" && r.position === "follow-up" && r.outcome === "ok")
      .map((r) => num(r.duration_ms));
    const medianFollow = median(followups);

    const routes = runType === "lagos" ? ["/health", "/health"] : app.routes ?? ["/health", "/health", "/", "/db", "/work"];
    let firstHealth = null;
    const seenRoute = new Set();
    for (const route of routes) {
      const position = route === "/health" && firstHealth ? "follow-up" : "first";
      if (route !== "/health" && seenRoute.has(route)) continue;
      seenRoute.add(route);
      const r = await timedGet(new URL(route, base).toString(), { fetchImpl });
      const row = {
        ...stamp,
        seq: ++seq,
        target: app.id,
        group: app.group,
        provider: app.provider,
        route,
        position,
        request_sent_at: r.request_sent_at,
        response_at: r.response_at,
        duration_ms: r.duration_ms,
        outcome: r.outcome,
        http_status: r.http_status,
        error_class: r.error_class,
        server_date: r.server_date,
        ...bodyFields(r.body),
      };
      if (route === "/health" && position === "first") {
        row.idle_s = lastAny ? secs(lastAny.response_at, r.request_sent_at) : "";
        row.median_followup_ms = medianFollow ?? "";
        row.restarted = classifyRestart(toCheck(prevHealth), toCheck(row));
        if (app.group === "A") {
          const ev = eventsFor(events, app.id, lastAny?.response_at, r.response_at);
          Object.assign(
            row,
            restartCause({
              restarted: row.restarted,
              provider: app.provider,
              idle_s: num(row.idle_s),
              first_ms: r.duration_ms,
              median_followup_ms: medianFollow,
              events: ev,
            }),
          );
        }
        row.slow_first_no_restart = slowFirstNoRestart({ restarted: row.restarted, first_ms: r.duration_ms, median_followup_ms: medianFollow }) ? "yes" : "";
        firstHealth = row;
      } else if (route === "/health") {
        row.restarted = classifyRestart(toCheck(firstHealth), toCheck(row));
      }
      out.push(row);
    }
    const f = out.filter((r) => r.target === app.id && r.route === "/health");
    log(`${app.id}: ${f.map((r) => `${r.position} ${r.outcome} ${r.duration_ms}ms`).join(", ")} restarted=${f[0]?.restarted ?? ""}`);
  }
  appendCsv(files.probe, PROBE_COLUMNS, out);

  // ---- run record, then the ledger ---------------------------------------------------------------
  appendCsv(files.runs, RUN_COLUMNS, [run]);
  const ledger = runType === "lagos" ? null : rebuildSlots(config, dir);
  return { run, requests: out, dbRows, ledger, dir };
}

async function idleCheck({ args, config, env, fetchImpl, run, files, log }) {
  const id = String(args.idle);
  const day = String(args.day ?? "");
  if (!["0", "30"].includes(day)) throw new Error("--day must be 0 or 30");
  const stamp = { run_id: run.run_id, run_attempt: run.run_attempt, run_type: "idle", day };
  const app = (config.apps ?? []).find((a) => a.id === id && a.mode === "idle");
  const db = (config.databases ?? []).find((d) => d.id === id && d.mode === "idle");
  if (app) {
    const base = env[app.base_url_env];
    if (!base) throw new Error(`${app.base_url_env} is not set`);
    // Exactly one request: one GET /health.
    const r = await timedGet(new URL("/health", base).toString(), { fetchImpl });
    const row = { kind: "app", ...stamp, target: app.id, group: app.group, provider: app.provider, route: "/health", position: "first", ...r, ...bodyFields(r.body) };
    delete row.body;
    appendCsv(files.idle, IDLE_COLUMNS, [row]);
    log(`idle ${app.id} day ${day}: ${r.outcome} ${r.duration_ms}ms version=${row.version} commit=${row.commit}`);
    return { idle: [row] };
  }
  if (db) {
    const url = env[db.env];
    if (!url) throw new Error(`${db.env} is not set`);
    const rows = await runDbProtocol({
      id: db.id,
      mode: day === "0" ? "day0" : "day30",
      connectionString: url,
      tls: db.tls,
      connection_path: db.connection_path,
      idle_s: null,
      prior_inserts: day === "0" ? 0 : 1, // Day 30 expects rows = 2: the Day 0 row plus this insert
      source: `idle-day${day}`,
    });
    appendCsv(files.idle, IDLE_COLUMNS, rows.map((r) => ({ kind: "db", ...stamp, ...r })));
    log(`idle ${db.id} day ${day}: ${rows.map((r) => `${r.step}=${r.outcome}`).join(" ")}`);
    return { idle: rows };
  }
  throw new Error(`no idle copy named ${id} in targets.json`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    // The probe itself broke (not a target failure). Print the class only.
    console.error(`probe error: ${err?.code ?? err?.name ?? "unknown"}: ${String(err?.message ?? "").replace(/\w+:\/\/\S+/g, "<url>")}`);
    process.exit(1);
  });
}
