// Field app job schedule: passes the user's own sign-in to the office app's
// job-schedule function, and only the read / step actions (no texts to subs).
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { handler } = require("../netlify/functions/job-schedule.js");

const event = (body, auth = "Bearer user-token") => ({ httpMethod: "POST", headers: auth ? { authorization: auth } : {}, body: JSON.stringify(body) });

test("forwards get with the user's own sign-in", async () => {
  const calls = [];
  const fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 200, json: async () => ({ schedule: null }) }; };
  const r = await handler(event({ action: "get", jobId: "JOB-1", extra: "x" }), null, { fetch });
  assert.equal(r.statusCode, 200);
  assert.equal(calls[0].url, "https://app.gsmastersinc.com/.netlify/functions/job-schedule");
  assert.equal(calls[0].opts.headers.Authorization, "Bearer user-token");
  assert.deepEqual(Object.keys(JSON.parse(calls[0].opts.body)).filter(k => JSON.parse(calls[0].opts.body)[k] !== undefined), ["action", "jobId"]);
});

test("no sign-in, no texts, no edits", async () => {
  const fetch = async () => { throw new Error("should not be called"); };
  assert.equal((await handler(event({ action: "get", jobId: "JOB-1" }, ""), null, { fetch })).statusCode, 401);
  for (const action of ["send", "dismiss", "ask", "save", "lock", "create"])
    assert.equal((await handler(event({ action, jobId: "JOB-1" }), null, { fetch })).statusCode, 400, action);
  assert.equal((await handler(event({ action: "step", op: "confirm", jobId: "JOB-1" }), null, { fetch })).statusCode, 400);
});

test("passes on the office app's refusal", async () => {
  const fetch = async () => ({ ok: false, status: 403, json: async () => ({ error: "Office or superintendent access required." }) });
  const r = await handler(event({ action: "jobs" }), null, { fetch });
  assert.equal(r.statusCode, 403);
  assert.equal(JSON.parse(r.body).error, "Office or superintendent access required.");
});
