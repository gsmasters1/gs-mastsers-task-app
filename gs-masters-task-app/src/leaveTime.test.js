// Check-out after 5 PM asks what time they left (Scott, Dec 14 2026: "Day ends at 5.").
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
jest.mock("react-leaflet", () => ({ MapContainer: () => null, TileLayer: () => null, Marker: () => null, Popup: () => null }), { virtual: true });
jest.mock("leaflet", () => ({ Icon: { Default: { prototype: {}, mergeOptions: () => {} } }, icon: () => ({}), divIcon: () => ({}) }), { virtual: true });
jest.mock("leaflet/dist/leaflet.css", () => ({}), { virtual: true });
for (const img of ["marker-icon-2x", "marker-icon", "marker-shadow"]) jest.mock(`leaflet/dist/images/${img}.png`, () => "", { virtual: true });
jest.mock("@supabase/supabase-js", () => {
  const ch = { on: () => ch, subscribe: () => ch, unsubscribe: () => {} };
  return { createClient: () => ({ realtime: { setAuth: () => {} }, channel: () => ch, removeChannel: () => {} }) };
}, { virtual: true });
import { Crew, CrewTasks } from "./App";
import { askLeaveTime, leaveTimeCheck, enteredCheckoutPatch, clock } from "./leaveTime";
import { GPS_CONSENT_VERSION } from "./gpsConsent";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const pad = n => String(n).padStart(2, "0");
const localDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const realNow = clock.now;

describe("when to ask", () => {
  afterEach(() => { clock.now = realNow; });
  test("after 5 PM Central on the shift's own day asks; 5:00 sharp, earlier, or the next day does not", () => {
    expect(askLeaveTime("2026-12-11", null, new Date("2026-12-12T01:04:00Z"))).toBe(true);   // 7:04 PM CT Dec 11
    expect(askLeaveTime("2026-12-11", null, new Date("2026-12-11T23:01:00Z"))).toBe(true);   // 5:01 PM CT
    expect(askLeaveTime("2026-12-11", null, new Date("2026-12-11T23:00:30Z"))).toBe(false);  // 5:00 PM CT
    expect(askLeaveTime("2026-12-11", null, new Date("2026-12-11T22:30:00Z"))).toBe(false);  // 4:30 PM CT
    expect(askLeaveTime("2026-12-11", null, new Date("2026-12-12T15:00:00Z"))).toBe(false);  // next morning
    expect(askLeaveTime(null, "2026-12-11T14:48:00Z", new Date("2026-12-12T02:12:00Z"))).toBe(true); // from check-in day
  });
  test("typed time is checked and saved as the check-out, flagged", () => {
    const now = new Date("2026-12-12T01:04:00Z");
    const ci = "2026-12-11T14:48:00Z";
    expect(leaveTimeCheck("2026-12-11", "", ci, now).bad).toBe("time");
    const ok = leaveTimeCheck("2026-12-11", "17:30", ci, new Date(new Date("2026-12-11T17:30:00").getTime() + 3600000));
    expect(ok.bad).toBe(null);
    const p = enteredCheckoutPatch(ok.dt, ci, now);
    expect(p).toMatchObject({ check_out: ok.dt.toISOString(), checkout_after_reminder: true, checkout_entered_at: now.toISOString() });
    expect(p.lat_out).toBeUndefined();
  });
});

// ── screens ────────────────────────────────────────────────────────────
let calls, open, today;
const ok = (body, status = 200) => ({ ok: true, status, json: async () => body, text: async () => JSON.stringify(body) });
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  // An evening at 7:40 PM, phone's own clock; check-in that morning at 8:00.
  const evening = new Date(); evening.setHours(19, 40, 0, 0);
  clock.now = () => evening;
  today = localDay(evening);
  const morning = new Date(evening); morning.setHours(8, 0, 0, 0);
  calls = [];
  open = [{ id: "ci1", crew_id: "c1", job_id: "j1", check_in: morning.toISOString(), check_out: null, work_date: today }];
  const profile = { gps_consent_at: "2026-12-09T15:00:00Z", gps_consent_version: GPS_CONSENT_VERSION, gps_off: false, active: true };
  global.fetch = jest.fn(async (url, opts = {}) => {
    const u = decodeURIComponent(String(url)); const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ u, method, body });
    if (u.includes("/rest/v1/field_profiles")) return ok(method === "GET" ? [{ id: "c1", name: "Alex Crew", ...profile }] : null, method === "GET" ? 200 : 204);
    if (u.includes("/rest/v1/field_jobs")) return ok([{ id: "j1", name: "Sims House", status: "active" }]);
    if (u.includes("/rest/v1/field_checkins") && method === "GET") {
      if (u.includes("check_out=is.null")) return ok(open.filter(r => !r.check_out && (!u.includes("job_id=eq.") || u.includes(`job_id=eq.${r.job_id}`))));
      return ok([]);
    }
    if (u.includes("/rest/v1/field_checkins") && method === "PATCH") {
      const id = /id=eq\.([^&]+)/.exec(u)[1]; const row = open.find(r => r.id === id);
      if (row && !row.check_out) { Object.assign(row, body); return ok([{ id }]); }
      return ok([]);
    }
    if (method === "GET") return ok([]);
    if (method === "POST") return ok([body], 201);
    return ok(null, 204);
  });
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: res => res({ coords: { latitude: 33.2, longitude: -86.8 } }),
  } });
  window.alert = jest.fn();
});
afterEach(() => { clock.now = realNow; });

let container, root;
async function mount(el) {
  container = document.createElement("div"); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(el); });
  await flush();
}
afterEach(async () => { if (root) await act(async () => root.unmount()); container?.remove(); root = null; });
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)); });
const q = sel => document.querySelector(sel);
const btn = text => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === text) || [...document.querySelectorAll("button")].find(b => b.textContent.includes(text));
const click = async el => { await act(async () => { el.click(); }); await flush(); };
const setVal = async (el, value) => {
  const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
  await flush();
};
const jobs = [{ id: "j1", name: "Sims House", status: "active" }];
function props(extra = {}) {
  return { user: { id: "c1", name: "Alex Crew", role: "crew" }, users: [], tasks: [], setTasks: () => {}, jobs, setJobs: () => {}, lang: "en",
    t: new Proxy({}, { get: (_, k) => String(k) }), settings: {}, photos: [], setPhotos: () => {}, receipts: [], setReceipts: () => {},
    logs: [], setLogs: () => {}, dispatches: [{ id: "d1", crewId: "c1", date: today, jobIds: ["j1"], customStops: [] }], setDispatches: () => {},
    mats: [], todayJobIds: new Set(["j1"]), setTodayJobIds: () => {}, signoffs: [], setSignoffs: () => {}, pendingCheckoutIds: new Set(),
    tab: "tasks", setTab: () => {}, canSupervise: false, officeCount: 0, ...extra };
}
const checkoutPatch = () => calls.filter(c => c.method === "PATCH" && c.u.includes("field_checkins")).map(c => c.body)[0];

test("Tasks tab: Check out after 5 PM asks what time they left and saves that time, flagged, with no GPS", async () => {
  const submitCrewCheckout = jest.fn(async () => {});
  await mount(<CrewTasks {...props({ submitCrewCheckout })} />);
  await click(q(".clock-hero-out") || btn("checkOut"));
  expect(q('[data-testid="leave-time-ask"]')).not.toBeNull();
  await setVal(q("#gate-note"), "Hung doors");
  expect(q('[data-testid="checkout-submit"]').disabled).toBe(true); // no time yet
  await setVal(q('[data-testid="gate-leave-time"]'), "07:00");
  expect(q('[data-testid="leave-time-ask"]').textContent).toMatch(/before you clocked in/);
  expect(q('[data-testid="checkout-submit"]').disabled).toBe(true);
  await setVal(q('[data-testid="gate-leave-time"]'), "17:30");
  expect(q('[data-testid="checkout-submit"]').disabled).toBe(false);
  await click(q('[data-testid="checkout-submit"]'));
  const { patch } = submitCrewCheckout.mock.calls[0][0];
  expect(patch).toMatchObject({ check_out: new Date(`${today}T17:30:00`).toISOString(), checkout_after_reminder: true, hours: 9.5 });
  expect(patch.checkout_entered_at).toBeTruthy();
  expect(patch.lat_out).toBeUndefined();
});

test("Tasks tab: at or before 5 PM, Check out saves the tap time as before", async () => {
  const noon = new Date(clock.now()); noon.setHours(16, 55, 0, 0);
  clock.now = () => noon;
  const submitCrewCheckout = jest.fn(async () => {});
  await mount(<CrewTasks {...props({ submitCrewCheckout })} />);
  await click(q(".clock-hero-out") || btn("checkOut"));
  expect(q('[data-testid="leave-time-ask"]')).toBeNull();
});

test("Crew banner: Check out after 5 PM asks the time and the database row gets it", async () => {
  await mount(<Crew {...props()} />);
  await click(q(".clock-hero-out") || btn("checkOut"));
  expect(q('[data-testid="leave-time-ask"]')).not.toBeNull();
  await setVal(q("#gate-note"), "Framing");
  await setVal(q('[data-testid="gate-leave-time"]'), "18:05");
  await click(q('[data-testid="checkout-submit"]'));
  await flush();
  expect(open[0].check_out).toBe(new Date(`${today}T18:05:00`).toISOString());
  expect(open[0].checkout_after_reminder).toBe(true);
  expect(checkoutPatch()).toMatchObject({ checkout_after_reminder: true });
});

test("7 PM text link opens 'What time did you leave?' with the time blank, and saves the typed time", async () => {
  window.history.replaceState(null, "", "/?leave=1");
  await mount(<Crew {...props()} />);
  const input = q("#leave-time");
  expect(input).not.toBeNull();
  expect(input.value).toBe("");
  expect(window.location.search).toBe("");
  await setVal(input, "16:45");
  await setVal(q("#leave-note"), "Trim");
  await click(btn("Save"));
  await flush();
  expect(open[0].check_out).toBe(new Date(`${today}T16:45:00`).toISOString());
  expect(open[0].checkout_after_reminder).toBe(true);
});

test("Check-out screen: English/Spanish switch, two buttons per task, notes kept together with the taps", async () => {
  const noon = new Date(clock.now()); noon.setHours(15, 0, 0, 0);
  clock.now = () => noon;
  const submitCrewCheckout = jest.fn(async () => {});
  const tasks = [
    { id: "t1", jobId: "j1", title: "Tile", titleEs: "Azulejo", status: "pending", assignedTo: ["c1"] },
    { id: "t2", jobId: "j1", title: "Grout", titleEs: "Lechada", status: "pending", assignedTo: ["c1"] },
  ];
  await mount(<CrewTasks {...props({ submitCrewCheckout, tasks })} />);
  await click(q(".clock-hero-out") || btn("checkOut"));
  const gate = () => q('[role="dialog"]');
  expect(gate().textContent).toMatch(/What did you work on today\?/);
  expect(q('[data-testid="co-task-t1"]').textContent).toMatch(/Worked on.*Complete/);
  await click(q('[data-testid="co-lang-es"]'));
  expect(gate().textContent).toMatch(/¿En qué trabajaste hoy\?/);
  expect(q('[data-testid="co-task-t1"]').textContent).toMatch(/Azulejo.*Trabajé en esto.*Terminada/);
  expect(q('[data-testid="checkout-submit"]').textContent).toBe("Salir del trabajo");
  await click(q('[data-testid="co-lang-en"]'));
  expect(q('[data-testid="co-task-t1"]').textContent).toMatch(/^Tile/);
  await click(q('[data-testid="co-task-t1"]').querySelectorAll("button")[0]); // Worked on
  await click(q('[data-testid="co-task-t2"]').querySelectorAll("button")[1]); // Complete
  await setVal(q("#gate-note"), "Cleaned gutters");
  await click(q('[data-testid="checkout-submit"]'));
  expect(submitCrewCheckout.mock.calls[0][0].note).toBe("Worked on: Tile. Completed: Grout. Notes: Cleaned gutters");
});
