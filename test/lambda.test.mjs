import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReportLine, parseReports, lambdaLabel, labelInvocations } from "../lib/lambda.mjs";
import { labelLambda } from "../label-lambda.mjs";

const COLD =
  "REPORT RequestId: 8f507cfc-a1b2-4c3d-9e8f-0123456789ab\tDuration: 3.91 ms\tBilled Duration: 4 ms\tMemory Size: 128 MB\tMax Memory Used: 71 MB\tInit Duration: 168.42 ms\t";
const WARM =
  "REPORT RequestId: 11111111-2222-3333-4444-555555555555\tDuration: 1.27 ms\tBilled Duration: 2 ms\tMemory Size: 128 MB\tMax Memory Used: 71 MB\t";

test("REPORT line parsing, with and without Init Duration", () => {
  const c = parseReportLine(COLD);
  assert.equal(c.requestId, "8f507cfc-a1b2-4c3d-9e8f-0123456789ab");
  assert.equal(c.durationMs, 3.91);
  assert.equal(c.billedMs, 4);
  assert.equal(c.memorySizeMb, 128);
  assert.equal(c.maxMemoryMb, 71);
  assert.equal(c.initMs, 168.42);
  const w = parseReportLine(WARM);
  assert.equal(w.durationMs, 1.27);
  assert.equal(w.initMs, null);
  assert.equal(parseReportLine("START RequestId: x Version: $LATEST"), null);
  const m = parseReports(`START RequestId: a\n${COLD}\nEND RequestId: a\n${WARM}\n`);
  assert.equal(m.size, 2);
});

const seen = new Set(["inst-A"]);

test("init_reported: Init Duration present", () => {
  assert.equal(lambdaLabel({ report: parseReportLine(COLD), instanceId: "inst-A", seenInstanceIds: seen, previousFailed: false }), "init_reported");
});

test("reused_environment: no Init Duration and the same instanceId (the only 'warm' label)", () => {
  assert.equal(lambdaLabel({ report: parseReportLine(WARM), instanceId: "inst-A", seenInstanceIds: seen, previousFailed: false }), "reused_environment");
});

test("new_env_init_not_reported: no Init Duration but a new instanceId", () => {
  assert.equal(lambdaLabel({ report: parseReportLine(WARM), instanceId: "inst-B", seenInstanceIds: seen, previousFailed: false }), "new_env_init_not_reported");
});

test("possible_suppressed_init: no Init Duration, new instanceId, previous invocation failed", () => {
  assert.equal(lambdaLabel({ report: parseReportLine(WARM), instanceId: "inst-B", seenInstanceIds: seen, previousFailed: true }), "possible_suppressed_init");
});

test("log_missing: no REPORT line for the request ID", () => {
  assert.equal(lambdaLabel({ report: undefined, instanceId: "inst-A", seenInstanceIds: seen, previousFailed: false }), "log_missing");
});

test("labelInvocations walks the sequence: seen set and previous failure carried forward", () => {
  const reports = parseReports(
    [
      "REPORT RequestId: r1\tDuration: 2 ms\tBilled Duration: 2 ms\tMemory Size: 128 MB\tMax Memory Used: 70 MB\tInit Duration: 150 ms",
      "REPORT RequestId: r2\tDuration: 1 ms\tBilled Duration: 1 ms\tMemory Size: 128 MB\tMax Memory Used: 70 MB",
      "REPORT RequestId: r4\tDuration: 9 ms\tBilled Duration: 9 ms\tMemory Size: 128 MB\tMax Memory Used: 70 MB",
      "REPORT RequestId: r5\tDuration: 1 ms\tBilled Duration: 1 ms\tMemory Size: 128 MB\tMax Memory Used: 70 MB",
    ].join("\n").replace(/RequestId: (r\d)/g, (_, id) => `RequestId: 0000000${id.slice(1)}-0000-0000-0000-000000000000`),
  );
  const id = (n) => `0000000${n}-0000-0000-0000-000000000000`;
  const reqs = [
    { request_id: id(1), instance_id: "A", outcome: "ok" },
    { request_id: id(2), instance_id: "A", outcome: "ok" },
    { request_id: id(3), instance_id: "", outcome: "timeout" },
    { request_id: id(4), instance_id: "B", outcome: "ok" },
    { request_id: id(5), instance_id: "C", outcome: "ok" },
  ];
  const labels = labelInvocations(reqs, reports).map((r) => r.label);
  assert.deepEqual(labels, ["init_reported", "reused_environment", "log_missing", "possible_suppressed_init", "new_env_init_not_reported"]);
});

test("label-lambda matches probe.csv rows by platform request ID, /health only", () => {
  const rows = [
    { target: "aws-lambda", route: "/health", position: "first", request_sent_at: "2027-01-11T13:17:05.000Z", platform_request_id: "8f507cfc-a1b2-4c3d-9e8f-0123456789ab", instance_id: "A", outcome: "ok" },
    { target: "aws-lambda", route: "/health", position: "follow-up", request_sent_at: "2027-01-11T13:17:06.000Z", platform_request_id: "11111111-2222-3333-4444-555555555555", instance_id: "A", outcome: "ok" },
    { target: "aws-lambda", route: "/db", position: "first", request_sent_at: "2027-01-11T13:17:07.000Z", platform_request_id: "x", instance_id: "A", outcome: "ok" },
    { target: "render", route: "/health", position: "first", request_sent_at: "2027-01-11T13:17:01.000Z", platform_request_id: "", instance_id: "R", outcome: "ok" },
  ];
  const out = labelLambda(`${COLD}\n${WARM}\n`, rows);
  assert.deepEqual(out.map((r) => [r.position, r.label, r.init_ms]), [["first", "init_reported", 168.42], ["follow-up", "reused_environment", ""]]);
});
