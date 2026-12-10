// Clock-in consent gate, end to end in the DOM: asks once, saves the yes,
// then takes the snapshot automatically; off / not now / old database.
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
jest.mock("react-leaflet", () => ({ MapContainer: () => null, TileLayer: () => null, Marker: () => null, Popup: () => null }));
jest.mock("leaflet", () => ({ Icon: { Default: { prototype: {}, mergeOptions: () => {} } }, icon: () => ({}), divIcon: () => ({}) }));
jest.mock("leaflet/dist/leaflet.css", () => ({}));
import { useGpsGate, GpsSettingRow, locSummary } from "./App";
import { GPS_CONSENT_VERSION } from "./gpsConsent";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let profile, calls, geoCalls, geoResult, columnsExist;
function mockFetch() {
  global.fetch = jest.fn(async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    const u = String(url);
    if (u.includes("/rest/v1/field_profiles")) {
      if (!columnsExist) return { ok: false, status: 400, text: async () => '{"message":"column field_profiles.gps_off does not exist"}' };
      if ((opts.method || "GET") === "PATCH") { Object.assign(profile, JSON.parse(opts.body)); return { ok: true, status: 204, json: async () => null }; }
      return { ok: true, status: 200, json: async () => [profile] };
    }
    return { ok: true, status: 200, json: async () => [] };
  });
}
beforeEach(() => {
  localStorage.clear();
  profile = { gps_consent_at: null, gps_consent_version: null, gps_off: false };
  calls = []; geoCalls = 0; columnsExist = true;
  geoResult = { coords: { latitude: 33.2, longitude: -86.8 } };
  mockFetch();
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: (ok, bad) => { geoCalls++; geoResult.code ? bad(geoResult) : ok(geoResult); },
  } });
});

let gate, container, root;
function Harness() { gate = useGpsGate("en"); return <div>{gate.consentModal}</div>; }
async function mount(el) {
  container = document.createElement("div"); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(el); });
}
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const btn = text => [...document.querySelectorAll("button")].find(b => b.textContent.includes(text));

test("first clock-in asks, saves the yes, takes the snapshot; second clock-in doesn't ask", async () => {
  await mount(<Harness />);
  let result;
  await act(async () => { gate.clockInSnapshot("p1").then(r => { result = r; }); });
  await flush();
  expect(document.querySelector('[data-testid="gps-consent"]')).not.toBeNull();
  expect(geoCalls).toBe(0); // nothing taken before they agree
  await act(async () => { btn("I agree").click(); });
  await flush();
  expect(document.querySelector('[data-testid="gps-consent"]')).toBeNull();
  const patch = calls.find(c => c.method === "PATCH");
  expect(patch.body.gps_consent_version).toBe(GPS_CONSENT_VERSION);
  expect(patch.body.gps_off).toBe(false);
  expect(result).toEqual({ lat: 33.2, lng: -86.8, status: "ok", track: true });

  let second;
  await act(async () => { second = await gate.clockInSnapshot("p1"); });
  expect(document.querySelector('[data-testid="gps-consent"]')).toBeNull();
  expect(second.status).toBe("ok");
  expect(geoCalls).toBe(2);
});

test("app open asks once per session; after a yes it never asks again", async () => {
  sessionStorage.clear();
  await mount(<Harness />);
  let agreed;
  await act(async () => { gate.askOnOpen("p1").then(r => { agreed = r; }); });
  await flush();
  expect(document.querySelector('[data-testid="gps-consent"]')).not.toBeNull();
  await act(async () => { btn("I agree").click(); });
  await flush();
  expect(agreed).toBe(true);
  expect(profile.gps_consent_version).toBe(GPS_CONSENT_VERSION);
  sessionStorage.clear();
  let again;
  await act(async () => { again = await gate.askOnOpen("p1"); });
  expect(again).toBe(false);
  expect(document.querySelector('[data-testid="gps-consent"]')).toBeNull();
});

test("app open: Not now isn't asked again in the same session, but is next time", async () => {
  sessionStorage.clear();
  await mount(<Harness />);
  await act(async () => { gate.askOnOpen("p1"); });
  await flush();
  await act(async () => { btn("Not now").click(); });
  await flush();
  let r;
  await act(async () => { r = await gate.askOnOpen("p1"); });
  expect(r).toBe(false);
  expect(document.querySelector('[data-testid="gps-consent"]')).toBeNull();
  sessionStorage.clear(); // next app session
  await act(async () => { gate.askOnOpen("p1"); });
  await flush();
  expect(document.querySelector('[data-testid="gps-consent"]')).not.toBeNull();
  await act(async () => { btn("Not now").click(); });
  await flush();
});

test("app open with the old database: never asks", async () => {
  sessionStorage.clear(); columnsExist = false;
  await mount(<Harness />);
  let r;
  await act(async () => { r = await gate.askOnOpen("p1"); });
  expect(r).toBe(false);
  expect(document.querySelector('[data-testid="gps-consent"]')).toBeNull();
});

test("Not now: no location taken, nothing saved, asked again next time", async () => {
  await mount(<Harness />);
  let result;
  await act(async () => { gate.clockInSnapshot("p1").then(r => { result = r; }); });
  await flush();
  await act(async () => { btn("Not now").click(); });
  await flush();
  expect(result).toEqual({ lat: null, lng: null, status: "not_agreed", track: true });
  expect(geoCalls).toBe(0);
  expect(calls.some(c => c.method === "PATCH")).toBe(false);
});

test("turned off: never asks and never reads location, at clock-in or clock-out", async () => {
  profile.gps_off = true; profile.gps_consent_version = GPS_CONSENT_VERSION;
  await mount(<Harness />);
  let a, b;
  await act(async () => { a = await gate.clockInSnapshot("p1"); b = await gate.clockOutSnapshot("p1"); });
  expect(a.status).toBe("off"); expect(b.status).toBe("off");
  expect(geoCalls).toBe(0);
  expect(document.querySelector('[data-testid="gps-consent"]')).toBeNull();
});

test("clock-out never shows the consent screen", async () => {
  await mount(<Harness />);
  let r;
  await act(async () => { r = await gate.clockOutSnapshot("p1"); });
  expect(r.status).toBe("not_agreed");
  expect(document.querySelector('[data-testid="gps-consent"]')).toBeNull();
});

test("phone blocks location: reason recorded", async () => {
  profile.gps_consent_version = GPS_CONSENT_VERSION;
  geoResult = { code: 1 };
  await mount(<Harness />);
  let r;
  await act(async () => { r = await gate.clockInSnapshot("p1"); });
  expect(r).toEqual({ lat: null, lng: null, status: "denied", track: true });
});

test("database not updated yet: behaves exactly as before (snapshot, no screen, no status saved)", async () => {
  columnsExist = false;
  await mount(<Harness />);
  let r;
  await act(async () => { r = await gate.clockInSnapshot("p1"); });
  expect(r).toEqual({ lat: 33.2, lng: -86.8, status: "ok", track: false });
  expect(document.querySelector('[data-testid="gps-consent"]')).toBeNull();
});

test("crew setting turns location off and back on", async () => {
  profile.gps_consent_version = GPS_CONSENT_VERSION; profile.gps_consent_at = "2026-12-09T15:00:00Z";
  await mount(<GpsSettingRow user={{ id: "p1" }} lang="en" />);
  await flush();
  const row = document.querySelector('[data-testid="gps-setting"]');
  expect(row.textContent).toMatch(/On/);
  await act(async () => { row.click(); });
  await act(async () => { btn("Turn off").click(); });
  await flush();
  expect(profile.gps_off).toBe(true);
  expect(document.querySelector('[data-testid="gps-setting"]').textContent).toMatch(/Off/);
  await act(async () => { document.querySelector('[data-testid="gps-setting"]').click(); });
  await act(async () => { btn("I agree, turn on").click(); });
  await flush();
  expect(profile.gps_off).toBe(false);
  expect(document.querySelector('[data-testid="gps-setting"]').textContent).toMatch(/On/);
});

test("crew setting is hidden until the database has the columns", async () => {
  columnsExist = false;
  await mount(<GpsSettingRow user={{ id: "p1" }} lang="en" />);
  await flush();
  expect(document.querySelector('[data-testid="gps-setting"]')).toBeNull();
});

test("office summary: distance from the job, or why there's no location", () => {
  const job = { lat: 33.2, lng: -86.8 };
  expect(locSummary({ latIn: 33.2005, lngIn: -86.8, locIn: "ok" }, job)).toEqual({ text: "In: at job", warn: false });
  expect(locSummary({ latIn: 33.25, lngIn: -86.8 }, job).warn).toBe(true);
  // No location is not flagged: the line is left off (counted as on the job).
  expect(locSummary({ latIn: null, lngIn: null, locIn: "off" }, job)).toEqual({ text: "", warn: false });
  expect(locSummary({ latIn: 33.2, lngIn: -86.8 }, {})).toEqual({ text: "In: location saved", warn: false });
  const out = locSummary({ latIn: 33.2, lngIn: -86.8, checkOut: "x", latOut: null, lngOut: null, locOut: "unavailable" }, job);
  expect(out).toEqual({ text: "In: at job", warn: false });
});
