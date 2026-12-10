import test from "node:test";
import assert from "node:assert/strict";
import { morningMessages, eveningMessages, logMessages, overdueSummary } from "../netlify/lib/reminder-messages.mjs";
import { centralHour, normalizePhone } from "../netlify/lib/reminder-data.mjs";

const data = {
  crew: [
    { id: "a", name: "Ana Lopez", phone: "2055550101", preferred_lang: "es" },
    { id: "b", name: "Bo Smith", phone: "2055550102", preferred_lang: "en" },
    { id: "c", name: "Cy NoPhone", phone: null },
  ],
  checked_in_today: ["a"],
  jobs: [{ id: "j1", name: "Smith House, 12 Oak St" }],
  dispatch: [{ crew_id: "b", job_ids: ["j1"] }],
  due_tasks: [{ id: "t1", title: "Hang doors", due_date: "2026-12-09", assigned_to: ["b"] },
              { id: "t2", title: "Old punch", due_date: "2026-12-01", assigned_to: ["b"] }],
  open_checkins: [
    { id: "x1", crew_id: "a", job_id: "j1", check_in: "2026-12-09T13:00:00Z" },
    { id: "x2", crew_id: "a", job_id: "j1", check_in: "2026-12-09T14:00:00Z" },
  ],
  logged_today: ["b"],
};

test("9 AM text goes only to crew with a phone who haven't clocked in", () => {
  const out = morningMessages(data, "2026-12-09", "https://app");
  assert.deepEqual(out.map(m => m.crew_id), ["b"]);
  assert.match(out[0].body, /You haven't clocked in yet/);
  assert.match(out[0].body, /Today: Smith House/);
  assert.match(out[0].body, /Due today: Hang doors/);
  assert.match(out[0].body, /1 overdue task\./);
  assert.doesNotMatch(out[0].body, /not coming/i);
});

test("9 AM text links straight to the check-in page, 7 PM keeps its clock-out page", () => {
  const morning = morningMessages(data, "2026-12-09", "https://app");
  assert.match(morning[0].body, /https:\/\/app\/\?clockin=1$/);
  const evening = eveningMessages(data, "2026-12-10T01:00:00Z", "https://app");
  assert.match(evening[0].body, /https:\/\/app\/\?leave=1$/);
});

test("7 PM text links to entering the time they left, once per person", () => {
  const out = eveningMessages(data, "2026-12-10T01:00:00Z", "https://app");
  assert.equal(out.length, 1);
  assert.equal(out[0].crew_id, "a");
  assert.match(out[0].body, /https:\/\/app\/\?leave=1/);
  assert.match(out[0].body, /11\.0 hrs/);
});

test("log reminder skips people who already logged", () => {
  assert.deepEqual(logMessages(data, "https://app").map(m => m.crew_id), ["a"]);
});

test("overdue summary lists the overdue task", () => {
  assert.match(overdueSummary(data, "2026-12-09"), /Old punch \(Bo, due 12-01\)/);
});

test("Central hour handles winter and summer time", () => {
  assert.equal(centralHour(new Date("2026-12-09T15:00:00Z")), 9);   // CST
  assert.equal(centralHour(new Date("2026-07-09T14:00:00Z")), 9);   // CDT
  assert.equal(centralHour(new Date("2026-12-10T01:00:00Z")), 19);
  assert.equal(centralHour(new Date("2026-07-10T00:00:00Z")), 19);
  assert.equal(centralHour(new Date("2026-12-09T06:00:00Z")), 0);
});

test("phone numbers normalize or are refused", () => {
  assert.equal(normalizePhone("(205) 369-9710"), "+12053699710");
  assert.equal(normalizePhone("12053699710"), "+12053699710");
  assert.equal(normalizePhone("123"), null);
});
