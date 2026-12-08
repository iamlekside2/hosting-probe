#!/usr/bin/env node
// Weekly: label every Lambda /health invocation from an exported CloudWatch log (plan section 4).
//   node label-lambda.mjs <exported-log.txt> [dataDir]
// Reads probe.csv (Lambda rows, in sent order), matches each request ID to its REPORT line and
// writes lambda-labels.csv. Logs can take 5-10 min to appear, so run it well after the checks.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readCsv, writeCsv } from "./lib/csv.mjs";
import { parseReports, labelInvocations } from "./lib/lambda.mjs";

export const LABEL_COLUMNS = [
  "run_id", "slot", "route", "position", "request_sent_at", "duration_ms", "outcome",
  "request_id", "instance_id", "label", "init_ms", "report_duration_ms",
];

export function labelLambda(logText, probeRows, target = "aws-lambda") {
  const requests = probeRows
    .filter((r) => r.target === target && r.outcome !== "not_configured")
    .sort((a, b) => (a.request_sent_at < b.request_sent_at ? -1 : a.request_sent_at > b.request_sent_at ? 1 : 0))
    .map((r) => ({ ...r, request_id: r.platform_request_id, instance_id: r.instance_id }));
  return labelInvocations(requests, parseReports(logText)).filter((r) => r.route === "/health");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [logFile, dataDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "data")] = process.argv.slice(2);
  if (!logFile) {
    console.error("usage: node label-lambda.mjs <exported-log.txt> [dataDir]");
    process.exit(2);
  }
  const rows = labelLambda(fs.readFileSync(logFile, "utf8"), readCsv(path.join(dataDir, "probe.csv")));
  writeCsv(path.join(dataDir, "lambda-labels.csv"), LABEL_COLUMNS, rows);
  const counts = rows.reduce((m, r) => ((m[r.label] = (m[r.label] ?? 0) + 1), m), {});
  console.log(`lambda-labels.csv: ${rows.length} invocations`, counts);
}
