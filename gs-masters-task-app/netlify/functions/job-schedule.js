// Job schedule (Gantt) for field-app admins and supervisors. Passes the
// signed-in user's own session to the office app's job-schedule function,
// which checks who they are (field_profiles: admin or supervisor) and lets
// them see a job's schedule and mark steps started, done or delayed. Only the
// office sends texts to subs; this passes on no other action.
const BUILDER_URL = (process.env.GSM_BUILDER_URL || "https://app.gsmastersinc.com").replace(/\/$/, "");
const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const ACTIONS = new Set(["jobs", "get", "step"]);
const OPS = new Set(["start", "done", "undo", "delay"]);
const out = (statusCode, body) => ({ statusCode, headers: JSON_HEADERS, body: JSON.stringify(body) });

exports.handler = async (event, context, deps = {}) => {
  if (event.httpMethod !== "POST") return out(405, { error: "Method not allowed" });
  const auth = String(event.headers.authorization || event.headers.Authorization || "");
  if (!/^Bearer\s+\S+/i.test(auth)) return out(401, { error: "Sign-in required" });
  let input;
  try { input = JSON.parse(event.body || "{}"); } catch { return out(400, { error: "Invalid request" }); }
  if (!input || typeof input !== "object" || !ACTIONS.has(String(input.action))) return out(400, { error: "Invalid request" });
  if (input.action === "step" && !OPS.has(String(input.op))) return out(400, { error: "Invalid request" });
  const body = {
    action: input.action, jobId: input.jobId, updatedAt: input.updatedAt, op: input.op, stepId: input.stepId,
    date: input.date, days: input.days, reason: input.reason,
  };
  try {
    const res = await (deps.fetch || fetch)(`${BUILDER_URL}/.netlify/functions/job-schedule`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: auth.slice(0, 3100) }, body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return out(res.status, { error: data.error || "Schedule request failed" });
    return out(200, data);
  } catch (error) {
    console.error("job-schedule:", error.message);
    return out(502, { error: "The schedule could not be reached. Try again." });
  }
};
