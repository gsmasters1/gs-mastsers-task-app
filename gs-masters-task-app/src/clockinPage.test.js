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
