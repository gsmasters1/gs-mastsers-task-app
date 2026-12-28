// Crew check-out work screen (Scott, Dec 12 2026).
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
jest.mock("react-leaflet", () => ({ MapContainer: () => null, TileLayer: () => null, Marker: () => null, Popup: () => null }));
jest.mock("leaflet", () => ({ Icon: { Default: { prototype: {}, mergeOptions: () => {} } }, icon: () => ({}), divIcon: () => ({}) }));
jest.mock("leaflet/dist/leaflet.css", () => ({}));
import { CrewTasks, QRClockIn } from "./App";
import { GPS_CONSENT_VERSION } from "./gpsConsent";
import { clock } from "./leaveTime";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();

let calls, open, dbTasks;
const ok = (body, status = 200) => ({ ok: true, status, json: async () => body, text: async () => JSON.stringify(body) });
beforeEach(() => {
  // Midday: after 5 PM, check-out asks what time they left (leaveTime.test.js).
  clock.now = () => { const d = new Date(); d.setHours(12, 0, 0, 0); return d; };
  localStorage.clear(); sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  calls = [];
  open = [{ id: "ci1", crew_id: "c1", job_id: "j1", check_in: new Date(Date.now() - 3 * 3600000).toISOString(), check_out: null, work_date: today }];
  dbTasks = [];
  const profile = { gps_consent_at: "2026-12-09T15:00:00Z", gps_consent_version: GPS_CONSENT_VERSION, gps_off: false, active: true };
  global.fetch = jest.fn(async (url, opts = {}) => {
    const u = decodeURIComponent(String(url)); const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ u, method, body });
    if (u.includes("auth-signin")) return ok({ status: "ok", session: { access_token: "a.b.c", refresh_token: "r", expires_in: 3600 } });
    if (u.includes("/rest/v1/field_profiles")) return ok(method === "GET" ? [{ id: "c1", name: "Alex Crew", ...profile }] : null, method === "GET" ? 200 : 204);
    if (u.includes("/rest/v1/field_jobs")) return ok([{ id: u.includes("eq.j2") ? "j2" : "j1", name: u.includes("eq.j2") ? "Mt Brook" : "Sims House", status: "active" }]);
    if (u.includes("/rest/v1/field_tasks") && method === "GET") return ok(dbTasks);
    if (u.includes("/rest/v1/field_photos") && method === "GET") return ok([]);
    if (u.includes("/rest/v1/field_checkins") && method === "GET") {
      if (u.includes("check_out=is.null")) return ok(open.filter(r => !r.check_out && (!u.includes("job_id=eq.") || u.includes(`job_id=eq.${r.job_id}`))));
      return ok([]);
    }
    if (u.includes("/rest/v1/field_checkins") && method === "PATCH") {
      const id = /id=eq\.([^&]+)/.exec(u)[1]; const row = open.find(r => r.id === id);
      if (row && !row.check_out) { Object.assign(row, body); return ok([{ id }]); }
      return ok([]);
    }
    if (u.includes("/rest/v1/field_logs") && method === "GET") return ok([]);
    if (method === "POST") return ok([body], 201);
    return ok(null, 204);
  });
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: res => res({ coords: { latitude: 33.2, longitude: -86.8 } }),
  } });
  window.alert = jest.fn();
});

let container, root;
async function mount(el) {
  container = document.createElement("div"); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(el); });
  await flush();
}
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0)); });
const q = sel => document.querySelector(sel);
const btn = text => [...document.querySelectorAll("button")].find(b => b.textContent.includes(text));
const click = async el => { await act(async () => { el.click(); }); await flush(); };
const type = async (el, value) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
};

const jobs = [{ id: "j1", name: "Sims House", status: "active" }, { id: "j2", name: "Mt Brook", status: "active" }];
const appTasks = [
  { id: "t1", jobId: "j1", title: "Frame wall", titleEs: "Armar pared", assignedTo: ["c1"], status: "pending", checklist: [] },
  { id: "t2", jobId: "j1", title: "Hang drywall", assignedTo: ["c9"], status: "pending", checklist: [] },
  { id: "t3", jobId: "j2", title: "Other job task", assignedTo: ["c1"], status: "pending", checklist: [] },
];
function props(extra = {}) {
  return { user: { id: "c1", name: "Alex Crew", role: "crew" }, users: [], tasks: appTasks, setTasks: () => {}, jobs, setJobs: () => {}, lang: "en",
    t: new Proxy({}, { get: (_, k) => String(k) }), settings: {}, photos: [], setPhotos: () => {}, receipts: [], setReceipts: () => {},
    logs: [], setLogs: () => {}, dispatches: [{ id: "d1", crewId: "c1", date: today, jobIds: ["j1", "j2"], customStops: [] }], setDispatches: () => {},
    mats: [], todayJobIds: new Set(["j1"]), setTodayJobIds: () => {}, signoffs: [], setSignoffs: () => {}, pendingCheckoutIds: new Set(), ...extra };
}

test("Tasks tab check-out: only this job's tasks, can't check out until a task is tapped", async () => {
  const submitCrewCheckout = jest.fn(async () => {});
  await mount(<CrewTasks {...props({ submitCrewCheckout })} />);
  await click(btn("checkOut"));
  const gate = q('[data-testid="checkout-work"]');
  expect(gate).not.toBeNull();
  expect(q('[data-testid="co-task-t1"]')).not.toBeNull();
  expect(q('[data-testid="co-task-t2"]')).not.toBeNull();
  expect(q('[data-testid="co-task-t3"]')).toBeNull();
  expect(q('[data-testid="checkout-submit"]').disabled).toBe(true);
  await click(q('[data-testid="co-task-t1"]').querySelectorAll("button")[1]); // Complete
  await click(q('[data-testid="co-task-t2"]').querySelectorAll("button")[0]); // Worked on
  expect(q('[data-testid="checkout-submit"]').disabled).toBe(false);
  await click(q('[data-testid="checkout-submit"]'));
  expect(calls.find(c => c.method === "PATCH" && c.u.includes("field_tasks?id=eq.t1")).body).toMatchObject({ status: "done" });
  const logs = calls.filter(c => c.method === "POST" && c.u.includes("field_logs")).map(c => c.body);
  expect(logs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "done-ci1-t1", job_id: "j1", task_id: "t1", text_en: "Completed: Frame wall" }),
    expect.objectContaining({ id: "wk-ci1-t2", job_id: "j1", task_id: "t2", text_en: "Worked on: Hang drywall" }),
  ]));
  expect(submitCrewCheckout).toHaveBeenCalledWith(expect.objectContaining({ note: "Worked on: Hang drywall. Completed: Frame wall",
    shift: expect.objectContaining({ id: "ci1", jobId: "j1" }) }));
  expect(q('[data-testid="checkout-work"]')).toBeNull();
});

test("job with no tasks: a typed note is required", async () => {
  const submitCrewCheckout = jest.fn(async () => {});
  await mount(<CrewTasks {...props({ submitCrewCheckout, tasks: [] })} />);
  await click(btn("checkOut"));
  expect(q('[data-testid="checkout-work"]').textContent).toMatch(/What did you work on today\? \(required\)/);
  expect(q('[data-testid="checkout-submit"]').disabled).toBe(true);
  await type(q("#gate-note"), "Set cabinets in the kitchen");
  expect(q('[data-testid="checkout-submit"]').disabled).toBe(false);
  await click(q('[data-testid="checkout-submit"]'));
  expect(submitCrewCheckout).toHaveBeenCalledWith(expect.objectContaining({ note: "Set cabinets in the kitchen" }));
});

test("two places in one day: checking in at a second job first checks out of the first with its work screen", async () => {
  const submitCrewCheckout = jest.fn(async ({ shift }) => { open.find(r => r.id === shift.id).check_out = new Date().toISOString(); });
  await mount(<CrewTasks {...props({ submitCrewCheckout })} />);
  await click(btn("checkIn"));
  expect(calls.filter(c => c.method === "POST" && c.u.includes("field_checkins"))).toHaveLength(0);
  const dialog = q('[role="dialog"]');
  expect(dialog.textContent).toMatch(/still checked in at Sims House/);
  expect(q('[data-testid="co-task-t1"]')).not.toBeNull();
  await type(q("#gate-note"), "Framing");
  await click(q('[data-testid="checkout-submit"]'));
  expect(submitCrewCheckout).toHaveBeenCalledWith(expect.objectContaining({ note: "Framing", shift: expect.objectContaining({ jobId: "j1" }) }));
  expect(calls.find(c => c.method === "POST" && c.u.includes("field_checkins")).body).toMatchObject({ crew_id: "c1", job_id: "j2" });
});

test("QR page check-out shows the job's tasks and needs a tap or a note", async () => {
  dbTasks = [
    { id: "t1", job_id: "j1", title: "Frame wall", title_es: "Armar pared", assigned_to: ["c1"], status: "pending" },
  ];
  open[0].check_in = new Date(Date.now() - 5 * 3600000).toISOString();
  await mount(<QRClockIn jobId="j1" theme="dark" loggedInUser={{ id: "c1", name: "Alex Crew" }} />);
  for (const d of ["1", "2", "3", "4"]) await click([...document.querySelectorAll("button")].find(b => b.textContent === d));
  expect(q('[data-testid="checkout-work"]')).not.toBeNull();
  expect(q('[data-testid="co-task-t1"]').textContent).toMatch(/Frame wall \/ Armar pared/);
  const out = btn("Clock Out");
  expect(out.disabled).toBe(true);
  await click(q('[data-testid="co-task-t1"]').querySelectorAll("button")[0]);
  expect(btn("Clock Out").disabled).toBe(false);
  await click(btn("Clock Out"));
  const logs = calls.filter(c => c.method === "POST" && c.u.includes("field_logs")).map(c => c.body);
  expect(logs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "wk-ci1-t1", text_en: "Worked on: Frame wall" }),
    expect.objectContaining({ id: "checkout-ci1", job_id: "j1" }),
  ]));
  expect(open[0].check_out).toBeTruthy();
  expect(document.body.textContent).toMatch(/Clocked Out!/);
});

test("QR page at a second job: records the first job's work and checks out there, then checks in here", async () => {
  open[0].job_id = "j2";
  await mount(<QRClockIn jobId="j1" theme="dark" loggedInUser={{ id: "c1", name: "Alex Crew" }} />);
  for (const d of ["1", "2", "3", "4"]) await click([...document.querySelectorAll("button")].find(b => b.textContent === d));
  expect(document.body.textContent).toMatch(/still checked in at Mt Brook/);
  expect(calls.filter(c => c.method === "POST" && c.u.includes("field_checkins"))).toHaveLength(0);
  await type(q("#qr-checkout-note"), "Trim at Mt Brook");
  await click(btn("Clock Out"));
  expect(open[0].check_out).toBeTruthy();
  expect(calls.find(c => c.method === "POST" && c.u.includes("field_logs") && c.body.id === "checkout-ci1").body).toMatchObject({ job_id: "j2" });
  expect(calls.find(c => c.method === "POST" && c.u.includes("field_checkins")).body).toMatchObject({ crew_id: "c1", job_id: "j1" });
  expect(document.body.textContent).toMatch(/Clocked In!/);
});

test("a refused Complete at check-out is logged as Worked on, never Completed", async () => {
  const real = global.fetch;
  global.fetch = jest.fn((url, opts = {}) => opts.method === "PATCH" && String(url).includes("field_tasks") ? (calls.push({ u: String(url), method: "PATCH", body: JSON.parse(opts.body) }), Promise.resolve(ok([]))) : real(url, opts));
  const submitCrewCheckout = jest.fn(async () => {});
  await mount(<CrewTasks {...props({ submitCrewCheckout })} />);
  await click(btn("checkOut"));
  await click(q('[data-testid="co-task-t1"]').querySelectorAll("button")[1]);
  await click([...document.querySelectorAll('[role="dialog"] button')].filter(b => !b.disabled && /checkOut|Check out/i.test(b.textContent)).pop());
  const logs = calls.filter(c => c.method === "POST" && c.u.includes("field_logs")).map(c => c.body);
  expect(logs.map(l => l.text_en)).toEqual(["Worked on: Frame wall"]);
  expect(submitCrewCheckout).toHaveBeenCalledTimes(1);
  expect(window.alert).toHaveBeenCalledTimes(1);
});
