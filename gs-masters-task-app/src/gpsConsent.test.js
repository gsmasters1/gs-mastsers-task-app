import { GPS_CONSENT_VERSION, NO_LOCATION_RULE, crewClockInDecision, turnOnSteps, prefFromRow, consentState, statusFromGeoError, clockInDecision, flagsMissingLocation, consentPatch, locStatusLabel, blockedMessage, CONSENT_TEXT } from "./gpsConsent";

test("asks once, then never again for the same wording", () => {
  expect(consentState(null)).toBe("ask");
  expect(consentState(prefFromRow({ gps_consent_at: null, gps_consent_version: null, gps_off: false }))).toBe("ask");
  const agreed = prefFromRow(consentPatch(new Date("2026-12-09T15:00:00Z")));
  expect(agreed.consentAt).toBe("2026-12-09T15:00:00.000Z");
  expect(consentState(agreed)).toBe("on");
});

test("asks again only when the consent wording version changes", () => {
  expect(consentState({ consentVersion: "2020-01-01", off: false })).toBe("ask");
  expect(consentState({ consentVersion: GPS_CONSENT_VERSION, off: false })).toBe("on");
});

test("turned off wins over an earlier yes, and is never asked about", () => {
  expect(consentState({ consentVersion: GPS_CONSENT_VERSION, off: true })).toBe("off");
  expect(consentState({ consentVersion: null, off: true })).toBe("off");
});

test("turning location back on records consent and clears off", () => {
  const p = consentPatch();
  expect(p.gps_off).toBe(false);
  expect(p.gps_consent_version).toBe(GPS_CONSENT_VERSION);
});

test("phone errors map to a reason the office can read", () => {
  expect(statusFromGeoError({ code: 1 })).toBe("denied");
  expect(statusFromGeoError({ code: 2 })).toBe("unavailable");
  expect(statusFromGeoError({ code: 3 })).toBe("unavailable");
  expect(locStatusLabel("off")).toBe("location turned off");
  expect(locStatusLabel(null)).toBe("no location");
  expect(locStatusLabel("denied", "es")).toMatch(/bloqueada/);
});

test("subcontractor rule: no-location clock-ins go through with no flag (Scott, Dec 9)", () => {
  expect(NO_LOCATION_RULE).toBe("allow");
  expect(flagsMissingLocation()).toBe(false);
  for (const s of ["off", "not_agreed", "denied", "unavailable", "ok"]) {
    expect(clockInDecision(s)).toEqual({ allow: true, flagged: false });
  }
});

test("flag rule lets the clock-in through and flags it; block rule stops it", () => {
  expect(flagsMissingLocation("flag")).toBe(true);
  expect(clockInDecision("ok")).toEqual({ allow: true, flagged: false });
  for (const s of ["off", "not_agreed", "denied", "unavailable"]) {
    expect(clockInDecision(s, "flag")).toEqual({ allow: true, flagged: true });
    expect(clockInDecision(s, "block")).toEqual({ allow: false, flagged: true });
  }
  expect(blockedMessage("off")).toMatch(/Can't clock in/);
});

test("crew rule: no location permission, no clock-in; permission with no signal still goes", () => {
  for (const s of ["off", "not_agreed", "denied"]) {
    expect(crewClockInDecision(s)).toEqual({ allow: false, flagged: true, needsPermission: true });
  }
  for (const s of ["ok", "unavailable", null, undefined]) {
    expect(crewClockInDecision(s).allow).toBe(true);
  }
  expect(blockedMessage("denied")).toMatch(/confirms you're on the job/);
  expect(turnOnSteps("denied").join(" ")).toMatch(/iPhone: Settings/);
  expect(turnOnSteps("denied").join(" ")).toMatch(/Android/);
  expect(turnOnSteps("off").join(" ")).toMatch(/I agree, turn on location/);
  expect(turnOnSteps("not_agreed", "es").join(" ")).toMatch(/Permitir/);
  expect(CONSENT_TEXT.en.needed).toMatch(/confirms you're on the job/);
  expect(CONSENT_TEXT.en.once).toMatch(/can't clock in while it's off/);
});

test("consent wording promises clock-in/out only, no tracking, in both languages", () => {
  expect(CONSENT_TEXT.en.body).toMatch(/clock in/);
  expect(CONSENT_TEXT.en.body).toMatch(/Never in between, never after hours, no tracking/);
  expect(CONSENT_TEXT.es.body).toMatch(/sin rastreo/);
});
