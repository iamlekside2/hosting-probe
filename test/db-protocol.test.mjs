// The database protocol against a real local Postgres. Runs only when TEST_DATABASE_URL is set.
// The local server has no TLS, so these use tls "off", which the code allows only with
// PROBE_ALLOW_PLAINTEXT=1. A separate test proves TLS is otherwise required. The URL is never printed.
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { runDbProtocol, classifyDbError, countPriorInserts, idleSeconds } from "../lib/db-protocol.mjs";

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : "TEST_DATABASE_URL not set";

async function sql(q) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const r = await c.query(q);
  await c.end();
  return r;
}

test("classifyDbError: outcome classes, and the message never kept", () => {
  const e = (code, message = "x") => Object.assign(new Error(message), { code });
  assert.deepEqual(classifyDbError(e("28P01")), { outcome: "auth_error", error_class: "28P01" });
  assert.deepEqual(classifyDbError(e("3D000")), { outcome: "not_found", error_class: "3D000" });
  assert.deepEqual(classifyDbError(e("ENOTFOUND")), { outcome: "not_found", error_class: "ENOTFOUND" });
  assert.equal(classifyDbError(new Error("Connection terminated due to connection timeout")).outcome, "timeout");
  assert.equal(classifyDbError(new Error("Query read timeout")).outcome, "timeout");
  assert.equal(classifyDbError(e("XX000", "project has been paused")).outcome, "paused");
  assert.equal(classifyDbError(e("XX000", "Endpoint is disabled")).outcome, "paused");
  const other = classifyDbError(e("XX000", "postgres://u:secret@h/db broke"));
  assert.deepEqual(other, { outcome: "other", error_class: "XX000" });
  assert.ok(!JSON.stringify(other).includes("secret"));
});

test("hourly protocol: steps 1-4, timings apart, reuse flags, persistence check, connections closed", { skip }, async () => {
  process.env.PROBE_ALLOW_PLAINTEXT = "1";
  await sql("DROP TABLE IF EXISTS pings; CREATE TABLE pings (id serial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), source text)");
  const rows = await runDbProtocol({ id: "local", mode: "hourly", connectionString: url, tls: "off", idle_s: 3600, prior_inserts: 0 });
  assert.deepEqual(rows.map((r) => r.step), ["1_first_connect", "2_first_queries", "3_reuse_queries", "4_new_connection"]);
  assert.ok(rows.every((r) => r.outcome === "ok"));
  const [s1, s2, s3, s4] = rows;
  assert.equal(s1.idle_tag, "after_idle");
  assert.ok(s1.connect_ms > 0 && s1.insert_ms === "");
  assert.ok(s2.insert_ms >= 0 && s2.count_ms >= 0 && s2.connect_ms === "");
  assert.equal(s2.reused, "false");
  assert.equal(s3.reused, "true");
  assert.equal(s4.reused, "false");
  assert.ok(s4.connect_ms > 0 && s4.select1_ms >= 0);
  assert.deepEqual([s2.rows, s2.rows_expected, s2.rows_match], [1, 1, "yes"]);
  assert.deepEqual([s3.rows, s3.rows_expected, s3.rows_match], [2, 2, "yes"]);
  assert.equal(s1.tls_used, false);

  // a second run continues the count from the log
  const again = await runDbProtocol({ id: "local", mode: "hourly", connectionString: url, tls: "off", idle_s: 30, prior_inserts: countPriorInserts(rows, "local") });
  assert.equal(again[0].idle_tag, "not_idle");
  assert.deepEqual([again[1].rows, again[1].rows_match], [3, "yes"]);

  // a row lost behind our back is flagged, not explained away
  await sql("DELETE FROM pings WHERE id = 1");
  const after = await runDbProtocol({ id: "local", mode: "hourly", connectionString: url, tls: "off", prior_inserts: 4 });
  assert.equal(after[0].idle_tag, "unknown");
  assert.deepEqual([after[1].rows, after[1].rows_expected, after[1].rows_match], [4, 5, "no"]);

  await new Promise((r) => setTimeout(r, 100));
  const open = await sql("select count(*)::int n from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()");
  assert.equal(open.rows[0].n, 0);
});

test("idle databases: day0 creates the table and inserts one row; day30 runs steps 1, 2, 4 expecting rows = 2", { skip }, async () => {
  process.env.PROBE_ALLOW_PLAINTEXT = "1";
  await sql("DROP TABLE IF EXISTS pings");
  const d0 = await runDbProtocol({ id: "idle", mode: "day0", connectionString: url, tls: "off" });
  assert.equal(d0.length, 1);
  assert.deepEqual([d0[0].step, d0[0].outcome, d0[0].rows, d0[0].rows_match], ["day0_create_insert", "ok", 1, "yes"]);
  const d30 = await runDbProtocol({ id: "idle", mode: "day30", connectionString: url, tls: "off", prior_inserts: 1 });
  assert.deepEqual(d30.map((r) => r.step), ["1_first_connect", "2_first_queries", "4_new_connection"]);
  assert.deepEqual([d30[1].rows, d30[1].rows_expected, d30[1].rows_match], [2, 2, "yes"]);
});

test("app-db warm-up: one SELECT 1, logged apart", { skip }, async () => {
  process.env.PROBE_ALLOW_PLAINTEXT = "1";
  const [w] = await runDbProtocol({ id: "app-db", mode: "warmup", connectionString: url, tls: "off" });
  assert.deepEqual([w.db, w.step, w.outcome], ["app-db", "warmup", "ok"]);
  assert.ok(w.select1_ms >= 0);
});

test("TLS is required: plaintext is refused unless explicitly allowed for local tests", { skip }, async () => {
  delete process.env.PROBE_ALLOW_PLAINTEXT;
  const [w] = await runDbProtocol({ id: "x", mode: "warmup", connectionString: url, tls: "off" });
  assert.equal(w.outcome, "other");
  assert.equal(w.error_class, "tls_required");
  // tls "require" against a server without TLS fails at connect, before any query
  const rows = await runDbProtocol({ id: "x", mode: "hourly", connectionString: url, tls: "require" });
  assert.notEqual(rows[0].outcome, "ok");
  assert.ok(!rows.some((r) => r.step === "2_first_queries"));
});

test("a wrong password is auth_error; a closed port is other; no secret in any row", { skip }, async () => {
  process.env.PROBE_ALLOW_PLAINTEXT = "1";
  const bad = new URL(url);
  bad.password = "definitely-wrong";
  const rows = await runDbProtocol({ id: "x", mode: "hourly", connectionString: bad.toString(), tls: "off" });
  assert.equal(rows[0].outcome, "auth_error");
  assert.equal(rows[0].error_class, "28P01");
  const s = JSON.stringify(rows);
  assert.ok(!s.includes("definitely-wrong") && !s.includes(new URL(url).password));
  const closed = await runDbProtocol({ id: "x", mode: "warmup", connectionString: "postgres://u:p@127.0.0.1:1/x", tls: "off" });
  assert.deepEqual([closed[0].outcome, closed[0].error_class], ["other", "ECONNREFUSED"]);
});

test("idle seconds and prior inserts come from the log", () => {
  const log = [
    { db: "a", step: "2_first_queries", outcome: "ok", at: "2027-01-11T12:17:10.000Z" },
    { db: "a", step: "3_reuse_queries", outcome: "ok", at: "2027-01-11T12:17:11.000Z" },
    { db: "a", step: "2_first_queries", outcome: "timeout", at: "2027-01-11T13:17:10.000Z" },
    { db: "b", step: "2_first_queries", outcome: "ok", at: "2027-01-11T13:17:10.000Z" },
  ];
  assert.equal(countPriorInserts(log, "a"), 2);
  assert.equal(idleSeconds(log, "a", "2027-01-11T14:17:11.000Z"), 7200);
  assert.equal(idleSeconds(log, "zzz", "2027-01-11T14:17:11.000Z"), null);
});
