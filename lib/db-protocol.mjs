// The database protocol (plan section 7). One function per mode; every step is one db.csv row.
// Same client and limits for every database: this package's pg, 30 s connect, 30 s query, TLS required.
// Errors are recorded as an outcome plus a short class; never the URL or the message.
//
// hourly (active databases):
//   1 first_connect   new connection                -> connect_ms, idle tag (after_idle if idle_s >= 600)
//   2 first_queries   INSERT ... RETURNING id, then SELECT count(*), each timed -> insert_ms, count_ms, rows
//   3 reuse_queries   the same two again, same connection -> reused = true
//   4 new_connection  close, open a new one, SELECT 1, close -> connect_ms, select1_ms, reused = false
// day0 (idle databases): connect, create pings, insert one row, disconnect.
// day30 (idle databases): steps 1, 2 and 4 once (expected rows = 2).
// warmup (app-db only): connect, SELECT 1, close. Logged as app-db warm-up, belongs to no result.

import fs from "node:fs";
import pg from "pg";

export const TIMEOUT_MS = 30000;
export const AFTER_IDLE_S = 600;
const PINGS_SQL = fs.readFileSync(new URL("../sql/pings.sql", import.meta.url), "utf8");

const now = () => performance.now();
const ms = (a, b) => Math.round((b - a) * 10) / 10;

/** ok | timeout | auth_error | paused | not_found | other. The message is read here and then dropped. */
export function classifyDbError(err) {
  const code = typeof err?.code === "string" ? err.code : "";
  const msg = String(err?.message ?? "");
  let outcome = "other";
  if (code === "ETIMEDOUT" || /timeout|timed out/i.test(msg)) outcome = "timeout";
  else if (code === "28P01" || code === "28000") outcome = "auth_error";
  else if (/paused|suspended|is disabled|inactive|restor/i.test(msg)) outcome = "paused";
  else if (code === "3D000" || code === "ENOTFOUND" || code === "EAI_AGAIN") outcome = "not_found";
  else if (code === "tls_not_used") outcome = "other";
  const error_class = /^[A-Z0-9_]{2,40}$/i.test(code) ? code : typeof err?.name === "string" ? err.name.slice(0, 40) : "unknown";
  return { outcome, error_class };
}

function sslOption(tls) {
  if (tls === "off") {
    if (process.env.PROBE_ALLOW_PLAINTEXT !== "1") throw Object.assign(new Error("plaintext refused"), { code: "tls_required" });
    return false;
  }
  return { rejectUnauthorized: tls !== "no-verify" };
}

async function open(connectionString, tls) {
  const client = new pg.Client({
    connectionString,
    ssl: sslOption(tls),
    connectionTimeoutMillis: TIMEOUT_MS,
    query_timeout: TIMEOUT_MS,
  });
  client.on("error", () => {});
  const t0 = now();
  await client.connect();
  const t1 = now();
  // TLS is required: refuse to send a query over a plaintext connection.
  const encrypted = !!client.connection?.stream?.encrypted;
  if (tls !== "off" && !encrypted) {
    await client.end().catch(() => {});
    throw Object.assign(new Error("connection is not encrypted"), { code: "tls_not_used" });
  }
  return { client, connect_ms: ms(t0, t1), tls_used: encrypted };
}

async function timed(fn) {
  const t0 = now();
  const r = await fn();
  return { r, ms: ms(t0, now()) };
}

const base = (ctx, step) => ({
  at: new Date().toISOString(),
  db: ctx.id,
  mode: ctx.mode,
  step,
  connection_path: ctx.connection_path ?? "direct",
  idle_s: ctx.idle_s ?? "",
  idle_tag: "",
  connect_ms: "",
  insert_ms: "",
  count_ms: "",
  select1_ms: "",
  rows: "",
  rows_expected: "",
  rows_match: "",
  reused: "",
  tls_used: "",
  outcome: "ok",
  error_class: "",
});

const fail = (row, err) => ({ ...row, ...classifyDbError(err) });

async function insertAndCount(client, source) {
  const ins = await timed(() => client.query("INSERT INTO pings (at, source) VALUES (now(), $1) RETURNING id", [source]));
  const cnt = await timed(() => client.query("SELECT count(*)::int AS n FROM pings"));
  return { insert_ms: ins.ms, count_ms: cnt.ms, rows: cnt.r.rows[0].n };
}

function persistence(row, expected) {
  if (!Number.isFinite(expected)) return row;
  return { ...row, rows_expected: expected, rows_match: row.rows === expected ? "yes" : "no" };
}

/**
 * @param {object} ctx
 * @param {string} ctx.id                 e.g. "neon-active"
 * @param {"hourly"|"day0"|"day30"|"warmup"} ctx.mode
 * @param {string} ctx.connectionString   never logged
 * @param {string} [ctx.connection_path]  "direct" or "session_pooler"
 * @param {"require"|"no-verify"|"off"} [ctx.tls]  "off" only for local tests (PROBE_ALLOW_PLAINTEXT=1)
 * @param {number|null} [ctx.idle_s]
 * @param {number|null} [ctx.prior_inserts]  our successful inserts so far, from the log
 * @param {string} [ctx.source]
 * @returns {Promise<object[]>} one row per step
 */
export async function runDbProtocol(ctx) {
  const tls = ctx.tls ?? "require";
  const source = ctx.source ?? "probe";
  const rows = [];
  let inserts = Number.isFinite(ctx.prior_inserts) ? ctx.prior_inserts : null;

  if (ctx.mode === "warmup") {
    let row = base(ctx, "warmup");
    let c;
    try {
      c = await open(ctx.connectionString, tls);
      const s = await timed(() => c.client.query("SELECT 1"));
      row = { ...row, connect_ms: c.connect_ms, select1_ms: s.ms, tls_used: c.tls_used };
    } catch (err) {
      row = fail(row, err);
    } finally {
      await c?.client.end().catch(() => {});
    }
    return [row];
  }

  if (ctx.mode === "day0") {
    let row = base(ctx, "day0_create_insert");
    let c;
    try {
      c = await open(ctx.connectionString, tls);
      await c.client.query(PINGS_SQL);
      const r = await insertAndCount(c.client, source);
      row = persistence({ ...row, connect_ms: c.connect_ms, tls_used: c.tls_used, ...r }, 1);
    } catch (err) {
      row = fail(row, err);
    } finally {
      await c?.client.end().catch(() => {});
    }
    return [row];
  }

  // hourly and day30: steps 1 and 2 (and 3 for hourly) on one connection, then step 4.
  let first;
  let row1 = base(ctx, "1_first_connect");
  row1.idle_tag = Number.isFinite(ctx.idle_s) ? (ctx.idle_s >= AFTER_IDLE_S ? "after_idle" : "not_idle") : "unknown";
  try {
    first = await open(ctx.connectionString, tls);
    row1 = { ...row1, connect_ms: first.connect_ms, tls_used: first.tls_used };
  } catch (err) {
    row1 = fail(row1, err);
  }
  rows.push(row1);

  if (first) {
    let row2 = { ...base(ctx, "2_first_queries"), reused: "false" };
    try {
      const r = await insertAndCount(first.client, source);
      if (inserts !== null) inserts += 1;
      row2 = persistence({ ...row2, ...r }, inserts);
    } catch (err) {
      row2 = fail(row2, err);
    }
    rows.push(row2);

    if (ctx.mode === "hourly" && row2.outcome === "ok") {
      let row3 = { ...base(ctx, "3_reuse_queries"), reused: "true" };
      try {
        const r = await insertAndCount(first.client, source);
        if (inserts !== null) inserts += 1;
        row3 = persistence({ ...row3, ...r }, inserts);
      } catch (err) {
        row3 = fail(row3, err);
      }
      rows.push(row3);
    }
    await first.client.end().catch(() => {});
  }

  let row4 = { ...base(ctx, "4_new_connection"), reused: "false" };
  let c4;
  try {
    c4 = await open(ctx.connectionString, tls);
    const s = await timed(() => c4.client.query("SELECT 1"));
    row4 = { ...row4, connect_ms: c4.connect_ms, select1_ms: s.ms, tls_used: c4.tls_used };
  } catch (err) {
    row4 = fail(row4, err);
  } finally {
    await c4?.client.end().catch(() => {});
  }
  rows.push(row4);
  return rows;
}

/** Our successful inserts into one database, counted from earlier db.csv rows. */
export function countPriorInserts(dbRows, id) {
  let n = 0;
  for (const r of dbRows) {
    if (r.db !== id || r.outcome !== "ok") continue;
    if (r.step === "2_first_queries" || r.step === "3_reuse_queries" || r.step === "day0_create_insert") n += 1;
  }
  return n;
}

/** Seconds since our last successful operation on this database, from earlier db.csv rows. */
export function idleSeconds(dbRows, id, nowIso) {
  let last = null;
  for (const r of dbRows) if (r.db === id && r.outcome === "ok" && r.at) last = !last || r.at > last ? r.at : last;
  return last ? Math.round((Date.parse(nowIso) - Date.parse(last)) / 1000) : null;
}
