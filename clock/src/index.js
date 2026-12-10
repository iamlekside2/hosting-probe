// The probe's clock. A Cloudflare cron fires at :17 every hour (UTC) and asks GitHub to run the
// probe workflow for that hour, passing the hour's schedule string. GitHub's own schedule ran the
// first dry run 8 to 15 hours late, so it is no longer used.
//
// Secret: GITHUB_TOKEN, a fine-grained token for this one repository with "Actions: read and write".
// It is set with `npx wrangler secret put GITHUB_TOKEN` and never printed.
// Vars (wrangler.toml): REPO, WORKFLOW, REF, SKIP_HOURS (comma-separated UTC hours not to fire;
// "3" during the dry run so the ledger must show 03:17 as MISSING, empty from Day 0).

/** The schedule string and dispatch body for one cron firing, or null when the hour is skipped. */
export function dispatchFor(scheduledTime, firedAt, skipHours = "") {
  const hour = new Date(scheduledTime).getUTCHours();
  const skip = String(skipHours).split(",").map((s) => s.trim()).filter(Boolean).map(Number);
  if (skip.includes(hour)) return null;
  return {
    ref: "main",
    inputs: {
      run_type: "test",
      clock_schedule: `17 ${hour} * * *`,
      clock_fired_at: new Date(firedAt).toISOString(),
    },
  };
}

export async function dispatch(env, body, fetchImpl = fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const url = `https://api.github.com/repos/${env.REPO}/actions/workflows/${env.WORKFLOW}/dispatches`;
  let last = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "hosting-probe-clock",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...body, ref: env.REF || body.ref }),
    });
    if (res.status === 204 || res.ok) return { ok: true, attempt, status: res.status };
    last = `HTTP ${res.status}`;
    // 4xx other than rate limits will not get better by retrying
    if (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 403) break;
    if (attempt < 3) await wait(20_000 * attempt);
  }
  return { ok: false, error: last };
}

export default {
  async scheduled(controller, env) {
    if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN secret is not set");
    const body = dispatchFor(controller.scheduledTime, Date.now(), env.SKIP_HOURS);
    if (!body) {
      console.log(`skipped hour ${new Date(controller.scheduledTime).getUTCHours()} (SKIP_HOURS)`);
      return;
    }
    const r = await dispatch(env, body);
    console.log(`dispatch ${body.inputs.clock_schedule}: ${r.ok ? `ok (attempt ${r.attempt})` : r.error}`);
    if (!r.ok) throw new Error(`dispatch failed: ${r.error}`);
  },
  async fetch() {
    return new Response("not found\n", { status: 404 });
  },
};
