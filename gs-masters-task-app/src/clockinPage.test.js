// Morning text link (?clockin=1) opens straight to the check-in page, and
// G.S. Masters crew can't clock in without location permission (Scott, Dec 9).
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
jest.mock("react-leaflet", () => ({ MapContainer: () => null, TileLayer: () => null, Marker: () => null, Popup: () => null }));
jest.mock("leaflet", () => ({ Icon: { Default: { prototype: {}, mergeOptions: () => {} } }, icon: () => ({}), divIcon: () => ({}) }));
jest.mock("leaflet/dist/leaflet.css", () => ({}));
import { CrewTasks } from "./App";
import { GPS_CONSENT_VERSION } from "./gpsConsent";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let profile, posts;
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  window.history.replaceState(null, "", "/?clockin=1");
  profile = { gps_consent_at: "2026-12-09T15:00:00Z", gps_consent_version: GPS_CONSENT_VERSION, gps_off: false };
  posts = [];
  global.fetch = jest.fn(async (url, opts = {}) => {
    const u = String(url); const method = opts.method || "GET";
    if (u.includes("/rest/v1/field_profiles")) {
      if (method === "PATCH") { Object.assign(profile, JSON.parse(opts.body)); return { ok: true, status: 204, json: async () => null, text: async () => "" }; }
      return { ok: true, status: 200, json: async () => [profile], text: async () => JSON.stringify([profile]) };
    }
    if (u.includes("job-reverse-geocode")) { posts.push({ url: u, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({ address: "285 Gould Road, Columbiana, AL 35051" }) }; }
    if (u.includes("rpc/field_crew_start_new_job")) { const b = JSON.parse(opts.body); posts.push({ url: u, body: b }); const row = { id: "n1", name: "New job: 285 Gould Road", address: b.p_address, lat: b.p_lat, lng: b.p_lng, status: "active", needs_setup: true }; return { ok: true, status: 200, json: async () => row, text: async () => JSON.stringify(row) }; }
    if (method === "POST") { posts.push({ url: u, body: JSON.parse(opts.body) }); const b = JSON.parse(opts.body); return { ok: true, status: 201, json: async () => [b], text: async () => JSON.stringify([b]) }; }
    return { ok: true, status: 200, json: async () => [], text: async () => "[]" };
  });
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: ok => ok({ coords: { latitude: 33.2, longitude: -86.8 } }),
  } });
  window.alert = jest.fn();
});

let container, root;
const jobs = [
  { id: "j1", name: "Sims House", address: "1 Main St", status: "active" },
  { id: "j2", name: "Mountain Lake Terrace", address: "", status: "active" },
];
const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();
function props(extra = {}) {
  return { user: { id: "c1", name: "Alex Crew", role: "crew" }, users: [], tasks: [], setTasks: () => {}, jobs, setJobs: () => {}, lang: "en",
    t: new Proxy({}, { get: (_, k) => String(k) }), settings: {}, photos: [], setPhotos: () => {}, receipts: [], setReceipts: () => {},
    logs: [], setLogs: () => {}, dispatches: [{ id: "d1", crewId: "c1", date: today, jobIds: ["j2"], customStops: [] }], setDispatches: () => {},
    mats: [], todayJobIds: new Set(), setTodayJobIds: () => {}, signoffs: [], setSignoffs: () => {}, submitCrewCheckout: async () => {}, pendingCheckoutIds: new Set(), ...extra };
}
async function mount(el) {
  container = document.createElement("div"); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(el); });
  await flush();
}
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); });
const q = sel => document.querySelector(sel);
const btn = text => [...document.querySelectorAll("button")].find(b => b.textContent.includes(text));

test("link opens the check-in page with today's job first; one tap checks in", async () => {
  await mount(<CrewTasks {...props()} />);
  expect(q('[data-testid="clockin-page"]')).not.toBeNull();
  expect(window.location.search).toBe(""); // the link isn't reused by "Add to Home Screen"
  expect(q('[data-testid="clockin-page"]').textContent).toMatch(/confirms you're on the job/);
  const first = q('[data-testid="clockin-page"] [data-testid^="clockin-"]');
  expect(first.dataset.testid).toBe("clockin-j2");
  expect(btn("A different job")).toBeTruthy();
  await act(async () => { first.click(); });
  await flush();
  const ci = posts.find(p => p.url.includes("field_checkins"));
  expect(ci.body).toMatchObject({ crew_id: "c1", job_id: "j2", loc_in_status: "ok" });
  expect(q('[data-testid="clockin-page"]').textContent).toMatch(/You're checked in/);
  await act(async () => { btn("Go to my tasks").click(); });
  expect(q('[data-testid="clockin-page"]')).toBeNull();
});

test("without the link, no check-in page", async () => {
  window.history.replaceState(null, "", "/");
  await mount(<CrewTasks {...props()} />);
  expect(q('[data-testid="clockin-page"]')).toBeNull();
});

test("location turned off: crew can't check in, gets steps, turning it on checks them in", async () => {
  profile.gps_off = true;
  await mount(<CrewTasks {...props()} />);
  await act(async () => { q('[data-testid="clockin-j2"]').click(); });
  await flush();
  expect(posts.filter(p => p.url.includes("field_checkins"))).toHaveLength(0);
  expect(q('[data-testid="loc-block"]').textContent).toMatch(/Location is needed to check in/);
  await act(async () => { btn("I agree, turn on location").click(); });
  await flush();
  expect(profile.gps_off).toBe(false);
  expect(posts.find(p => p.url.includes("field_checkins")).body).toMatchObject({ job_id: "j2", loc_in_status: "ok" });
  expect(q('[data-testid="loc-block"]')).toBeNull();
});

test("Not now on the consent screen blocks the check-in", async () => {
  profile.gps_consent_version = null; profile.gps_consent_at = null;
  await mount(<CrewTasks {...props()} />);
  await act(async () => { q('[data-testid="clockin-j2"]').click(); });
  await flush();
  await act(async () => { btn("Not now").click(); });
  await flush();
  expect(posts.filter(p => p.url.includes("field_checkins"))).toHaveLength(0);
  expect(q('[data-testid="loc-block"]')).not.toBeNull();
});

test("phone blocks location: no check-in, phone steps shown", async () => {
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: (ok, bad) => bad({ code: 1 }),
  } });
  await mount(<CrewTasks {...props()} />);
  await act(async () => { q('[data-testid="clockin-j2"]').click(); });
  await flush();
  expect(posts.filter(p => p.url.includes("field_checkins"))).toHaveLength(0);
  expect(q('[data-testid="loc-block"]').textContent).toMatch(/iPhone: Settings/);
  expect(btn("Try again")).toBeTruthy();
});

test("permission given but no signal still checks in", async () => {
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: (ok, bad) => bad({ code: 3 }),
  } });
  await mount(<CrewTasks {...props()} />);
  await act(async () => { q('[data-testid="clockin-j2"]').click(); });
  await flush();
  expect(posts.find(p => p.url.includes("field_checkins")).body).toMatchObject({ job_id: "j2", loc_in_status: "unavailable" });
});

// Check in only at a job (Scott, Dec 11 2026).
const mapped = [
  { id: "j1", name: "Sims House", address: "1 Main St", status: "active", lat: 33.5, lng: -86.5 },
  { id: "j2", name: "Mountain Lake Terrace", address: "", status: "active", lat: 33.6, lng: -86.9 },
];
const setVal = (el, value) => {
  const proto = el.tagName === "SELECT" ? window.HTMLSelectElement.prototype : window.HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
};
test("away from every job: running late means pick the job and no check-in (Dec 16)", async () => {
  await mount(<CrewTasks {...props({ jobs: mapped })} />);
  await act(async () => { q('[data-testid="clockin-j2"]').click(); });
  await flush();
  expect(posts.filter(p => p.url.includes("field_checkins"))).toHaveLength(0);
  const text = q('[data-testid="site-prompt"]').textContent;
  expect(text).toMatch(/check in only when you reach the jobsite/);
  expect(text).toMatch(/I'm on my way \/ running late to my job/);
  expect(text).toMatch(/Voy en camino \/ voy tarde a mi trabajo/);
  expect(text).toMatch(/The office sent me to a NEW job here/);
  await act(async () => { q('[data-testid="site-late"]').click(); });
  expect(q('[data-testid="site-late-ok"]').disabled).toBe(true);
  await act(async () => { setVal(q('[data-testid="site-late-job"]'), "j1"); });
  await act(async () => { q('[data-testid="site-late-ok"]').click(); });
  expect(q('[data-testid="site-late-blocked"]').textContent).toMatch(/can't check in until you're at Sims House/);
  expect(q('[data-testid="site-prompt"]').textContent).toMatch(/No puedes registrar tu entrada hasta que estés en Sims House/);
  expect(posts.filter(p => p.url.includes("field_checkins") || p.url.includes("rpc/"))).toHaveLength(0);
});

test("new job: confirm shows the GPS address, needs who sent them, then starts the job", async () => {
  const setJobs = jest.fn();
  await mount(<CrewTasks {...props({ jobs: mapped, setJobs })} />);
  await act(async () => { q('[data-testid="clockin-j2"]').click(); });
  await flush();
  await act(async () => { q('[data-testid="site-sent-new"]').click(); });
  await flush();
  expect(posts.find(p => p.url.includes("rpc/field_crew_start_new_job"))).toBeFalsy();
  expect(q('[data-testid="site-confirm-body"]').textContent).toMatch(/This starts a NEW job at 285 Gould Road, Columbiana, AL 35051/);
  expect(q('[data-testid="site-prompt"]').textContent).toMatch(/¿Estás seguro\?/);
  expect(q('[data-testid="site-new-yes"]').disabled).toBe(true);
  await act(async () => { setVal(q('[data-testid="site-new-reason"]'), "Juan me mandó, lavar la terraza"); });
  expect(q('[data-testid="site-new-yes"]').disabled).toBe(false);
  await act(async () => { q('[data-testid="site-new-yes"]').click(); });
  await flush();
  const rpc = posts.find(p => p.url.includes("rpc/field_crew_start_new_job"));
  expect(rpc.body).toEqual({ p_lat: 33.2, p_lng: -86.8, p_address: "285 Gould Road, Columbiana, AL 35051", p_note: "Juan me mandó, lavar la terraza" });
  expect(posts.find(p => p.url.includes("field_checkins")).body).toMatchObject({ crew_id: "c1", job_id: "n1", lat_in: 33.2, lng_in: -86.8, address_in: "285 Gould Road, Columbiana, AL 35051" });
  expect(setJobs).toHaveBeenCalled();
  expect(q('[data-testid="site-prompt"]')).toBeNull();
});

test("new job: Cancel on the confirm makes no job", async () => {
  await mount(<CrewTasks {...props({ jobs: mapped })} />);
  await act(async () => { q('[data-testid="clockin-j2"]').click(); });
  await flush();
  await act(async () => { q('[data-testid="site-sent-new"]').click(); });
  await flush();
  await act(async () => { q('[data-testid="site-new-cancel"]').click(); });
  expect(q('[data-testid="site-prompt"]')).toBeNull();
  expect(posts.filter(p => p.url.includes("field_checkins") || p.url.includes("rpc/"))).toHaveLength(0);
});

test("standing at another listed job checks in there, not at the tapped job (Dec 14)", async () => {
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: ok => ok({ coords: { latitude: 33.5001, longitude: -86.5001 } }),
  } });
  await mount(<CrewTasks {...props({ jobs: mapped })} />);
  await act(async () => { q('[data-testid="clockin-j2"]').click(); });
  await flush();
  expect(q('[data-testid="site-prompt"]')).toBeNull();
  expect(window.alert.mock.calls[0][0]).toMatch(/Your location shows you at Sims House/);
  expect(window.alert.mock.calls[0][0]).toMatch(/Tu ubicación muestra que estás en Sims House/);
  const ci = posts.filter(p => p.url.includes("field_checkins"));
  expect(ci).toHaveLength(1);
  expect(ci[0].body).toMatchObject({ job_id: "j1" });
});

test("two jobs on the same spot: the crew picks from just those", async () => {
  const twins = [{ ...mapped[0] }, { id: "j3", name: "Sims Barn", lat: 33.5002, lng: -86.5002, status: "active" }, mapped[1]];
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: ok => ok({ coords: { latitude: 33.5001, longitude: -86.5001 } }),
  } });
  await mount(<CrewTasks {...props({ jobs: twins })} />);
  await act(async () => { q('[data-testid="clockin-j2"]').click(); });
  await flush();
  expect(q('[data-testid="site-prompt"]').textContent).toMatch(/more than one job here/);
  expect(q('[data-testid="site-choose-j2"]')).toBeNull();
  await act(async () => { q('[data-testid="site-choose-j3"]').click(); });
  await flush();
  expect(posts.find(p => p.url.includes("field_checkins")).body).toMatchObject({ job_id: "j3" });
});

test("New job location button reminds and asks first; Yes adds the job (Dec 15)", async () => {
  await mount(<CrewTasks {...props({ jobs: mapped })} />);
  await act(async () => { q('[data-testid="clockin-new-job"]').click(); });
  await flush();
  expect(posts.find(p => p.url.includes("rpc/field_crew_start_new_job"))).toBeFalsy();
  expect(q('[data-testid="site-prompt"]').textContent).toMatch(/The office sent me to a NEW job here/);
  await act(async () => { q('[data-testid="site-sent-new"]').click(); });
  await flush();
  expect(posts.find(p => p.url.includes("rpc/field_crew_start_new_job"))).toBeFalsy();
  await act(async () => { setVal(q('[data-testid="site-new-reason"]'), "Office sent me, deck wash"); });
  await act(async () => { q('[data-testid="site-new-yes"]').click(); });
  await flush();
  expect(posts.find(p => p.url.includes("rpc/field_crew_start_new_job"))).toBeTruthy();
  expect(posts.find(p => p.url.includes("field_checkins")).body).toMatchObject({ job_id: "n1" });
});

test("driving away from every job: no new job, told to wait until parked (Dec 15)", async () => {
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: ok => ok({ coords: { latitude: 33.2, longitude: -86.8, speed: 20 } }),
  } });
  await mount(<CrewTasks {...props({ jobs: mapped })} />);
  await act(async () => { q('[data-testid="clockin-j2"]').click(); });
  await flush();
  expect(q('[data-testid="site-driving"]').textContent).toMatch(/Don't check in from the road/);
  expect(q('[data-testid="site-sent-new"]')).toBeNull();
  expect(posts.filter(p => p.url.includes("field_checkins") || p.url.includes("rpc/"))).toHaveLength(0);
});
