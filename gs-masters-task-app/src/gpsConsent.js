// GPS consent and the clock-in / clock-out location snapshot (Scott, 2026-12-09).
//
// What the crew agrees to: one location snapshot when they clock in and one
// when they clock out, checked against the job address. Never in between,
// never after hours, no live or background tracking (crews and contractors
// must never look like W-2 employees). They agree once; the app saves the
// date and the wording version, and from then on the snapshot is taken
// automatically. They can turn it off from the Location button on their
// screen. Consent is asked again only if GPS_CONSENT_VERSION changes.

// Bump this only when the consent wording below changes: everyone is then
// asked once more.
export const GPS_CONSENT_VERSION = "2026-12-09";

// What happens to a clock-in when there is no location (turned off, not
// agreed, phone blocked it, or no signal):
//   "allow" -> the clock-in goes through, counted in full, and nothing is
//              flagged (Scott, 2026-12-09: "Don't flag them. Just let them
//              go. Assume they were on the job.")
//   "flag"  -> the clock-in goes through and the office sees it flagged.
//   "block" -> no location, no clock-in.
// Clock-out is never blocked, so nobody is left clocked in.
export const NO_LOCATION_RULE = "allow";

export const CONSENT_TEXT = {
  en: {
    title: "Location at clock-in and clock-out",
    body: "We take one location snapshot when you clock in and one when you clock out, and check it against the job address. Never in between, never after hours, no tracking.",
    once: "You only agree once. You can turn it off any time with the Location button on your screen.",
    agree: "I agree",
    notNow: "Not now",
  },
  es: {
    title: "Ubicación al entrar y al salir",
    body: "Tomamos una sola ubicación cuando registras tu entrada y otra cuando registras tu salida, y la comparamos con la dirección del trabajo. Nunca en medio, nunca fuera de horario, sin rastreo.",
    once: "Solo aceptas una vez. Puedes apagarlo cuando quieras con el botón Ubicación en tu pantalla.",
    agree: "Acepto",
    notNow: "Ahora no",
  },
};

// Snapshot outcome codes saved on field_checkins.loc_in_status / loc_out_status.
//   ok          location saved
//   off         crew turned location off in their settings
//   not_agreed  crew tapped "Not now" on the consent screen
//   denied      the phone/browser blocked location for this app
//   unavailable no fix in time (indoors, weak signal) or no GPS on the device
export const LOC_STATUS = ["ok", "off", "not_agreed", "denied", "unavailable"];

const STATUS_LABEL = {
  en: { off: "location turned off", not_agreed: "location not agreed", denied: "location blocked on phone", unavailable: "no location signal", missing: "no location" },
  es: { off: "ubicación apagada", not_agreed: "ubicación no aceptada", denied: "ubicación bloqueada en el teléfono", unavailable: "sin señal de ubicación", missing: "sin ubicación" },
};

export function locStatusLabel(status, lang = "en") {
  const l = STATUS_LABEL[lang === "es" ? "es" : "en"];
  return l[status] || l.missing;
}

// field_profiles row -> the crew member's GPS preference.
export function prefFromRow(row) {
  if (!row) return null;
  return {
    consentAt: row.gps_consent_at || null,
    consentVersion: row.gps_consent_version || null,
    off: row.gps_off === true,
  };
}

// "on"  -> agreed to the current wording: take the snapshot, don't ask.
// "off" -> turned it off: no snapshot, don't ask.
// "ask" -> show the consent screen first.
export function consentState(pref) {
  if (!pref) return "ask";
  if (pref.off) return "off";
  if (pref.consentVersion === GPS_CONSENT_VERSION) return "on";
  return "ask";
}

// Browser geolocation error -> our status code.
export function statusFromGeoError(err) {
  if (err && err.code === 1) return "denied"; // PERMISSION_DENIED
  return "unavailable"; // POSITION_UNAVAILABLE (2), TIMEOUT (3), anything else
}

// Should this clock-in go ahead? Returns { allow, flagged }.
export function clockInDecision(status, rule = NO_LOCATION_RULE) {
  if (status === "ok" || status == null) return { allow: true, flagged: false };
  if (rule === "block") return { allow: false, flagged: true };
  if (rule === "flag") return { allow: true, flagged: true };
  return { allow: true, flagged: false };
}

// Does the office see a missing location as a warning?
export function flagsMissingLocation(rule = NO_LOCATION_RULE) {
  return rule === "flag" || rule === "block";
}

export function blockedMessage(status, lang = "en") {
  if (lang === "es") return `No se puede registrar la entrada sin ubicación (${locStatusLabel(status, "es")}). Enciende la ubicación e intenta de nuevo.`;
  return `Can't clock in without a location (${locStatusLabel(status, "en")}). Turn location on and try again.`;
}

// The patch that records consent (turning location on also counts, since the
// same wording is shown on that screen).
export function consentPatch(now = new Date()) {
  return { gps_consent_at: now.toISOString(), gps_consent_version: GPS_CONSENT_VERSION, gps_off: false };
}
