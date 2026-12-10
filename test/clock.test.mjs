// The clock Worker's logic, without Cloudflare or GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { dispatchFor, dispatch } from "../clock/src/index.js";

test("each firing asks for its own hour's schedule string; skipped hours ask for nothing", () => {
  const b = dispatchFor(Date.parse("2026-12-11T05:17:00Z"), Date.parse("2026-12-11T05:17:03Z"), "3");
  assert.deepEqual(b, { ref: "main", inputs: { run_type: "test", clock_schedule: "17 5 * * *", clock_fired_at: "2026-12-11T05:17:03.000Z" } });
  assert.equal(dispatchFor(Date.parse("2026-12-11T03:17:00Z"), Date.now(), "3"), null);
  assert.equal(dispatchFor(Date.parse("2026-12-11T03:17:00Z"), Date.now(), "").inputs.clock_schedule, "17 3 * * *");
  assert.equal(dispatchFor(Date.parse("2026-12-11T00:17:00Z"), Date.now(), " 3, 4 ").inputs.clock_schedule, "17 0 * * *");
});

test("dispatch posts once on success, retries server errors, stops on a bad token", async () => {
  const env = { REPO: "o/r", WORKFLOW: "probe.yml", REF: "main", GITHUB_TOKEN: "t" };
  const body = dispatchFor(Date.parse("2026-12-11T05:17:00Z"), Date.now());
  const calls = [];
  const seq = (codes) => async (url, init) => (calls.push({ url, init }), { status: codes.shift(), ok: false });
  const noWait = async () => {};

  let r = await dispatch(env, body, seq([204]), noWait);
  assert.deepEqual([r.ok, r.attempt, calls.length], [true, 1, 1]);
  assert.equal(calls[0].url, "https://api.github.com/repos/o/r/actions/workflows/probe.yml/dispatches");
  assert.equal(JSON.parse(calls[0].init.body).inputs.clock_schedule, "17 5 * * *");

  calls.length = 0;
  r = await dispatch(env, body, seq([502, 500, 204]), noWait);
  assert.deepEqual([r.ok, r.attempt, calls.length], [true, 3, 3]);

  calls.length = 0;
  r = await dispatch(env, body, seq([401, 204]), noWait);
  assert.deepEqual([r.ok, r.error, calls.length], [false, "HTTP 401", 1]);
});

test("the Worker refuses to run without its token and has no web page", async () => {
  await assert.rejects(worker.scheduled({ scheduledTime: Date.now() }, {}), /GITHUB_TOKEN/);
  assert.equal((await worker.fetch()).status, 404);
});
