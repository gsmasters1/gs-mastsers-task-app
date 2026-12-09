// GPS consent and the clock-in / clock-out location snapshot (Scott, 2026-12-09).
//
// What the crew agrees to: one location snapshot when they clock in and one
// when they clock out, checked against the job address. Never in between,
// never after hours, no live or background tracking (crews and contractors
// must never look like W-2 employees). They agree once; the app saves the
// date and the wording version, and from then on the snapshot is taken
// automatically. They can turn it off from the Location button on their
// screen, but (Scott, 2026-12-09 evening) G.S. Masters' own crew can't clock
// in while it's off: the location is what confirms they're on the job.
// Consent is asked again only if GPS_CONSENT_VERSION changes.

// Bump this only when the consent wording below changes: everyone is then
// asked once more.
export const GPS_CONSENT_VERSION = "2026-12-09b";

// What happens to a clock-in when there is no location (turned off, not
// agreed, phone blocked it, or no signal):
//   "allow" -> the clock-in goes through, counted in full, and nothing is
//              flagged (Scott, 2026-12-09: "Don't flag them. Just let them
//              go. Assume they were on the job.")
//   "flag"  -> the clock-in goes through and the office sees it flagged.
//   "block" -> no location, no clock-in.
// Clock-out is never blocked, so nobody is left clocked in.
// This "allow" rule is for subcontractors (Scott, 2026-12-09: "that was more
// for subcontractor than it was our workers"). Subs check in on the QR page's
// subcontractor form, which never goes through clockInDecision.
export const NO_LOCATION_RULE = "allow";

// G.S. Masters' own crew (anyone signed in to the field app): no location
// permission, no clock-in (Scott, 2026-12-09: "they're not allowed to check
// in unless they do"). Permission given but no signal (indoors, slow fix)
// still goes through, since they did give permission.
export const CREW_NO_PERMISSION = ["off", "not_agreed", "denied"];

export const CONSENT_TEXT = {
  en: {
    title: "Location at clock-in and clock-out",
    body: "We take one location snapshot when you clock in and one when you clock out, and check it against the job address. Never in between, never after hours, no tracking.",
    needed: "Your location confirms you're on the job, so you need it on to clock in.",
    once: "You only agree once. You can turn it off with the Location button on your screen, but you can't clock in while it's off.",
    agree: "I agree",
    notNow: "Not now",
  },
  es: {
    title: "Ubicación al entrar y al salir",
    body: "Tomamos una sola ubicación cuando registras tu entrada y otra cuando registras tu salida, y la comparamos con la dirección del trabajo. Nunca en medio, nunca fuera de horario, sin rastreo.",
    needed: "Tu ubicación confirma que estás en el trabajo, así que la necesitas encendida para registrar tu entrada.",
    once: "Solo aceptas una vez. Puedes apagarla con el botón Ubicación en tu pantalla, pero no puedes registrar tu entrada mientras esté apagada.",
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

// The crew rule: no permission, no clock-in. Returns { allow, flagged, needsPermission }.
export function crewClockInDecision(status) {
  if (CREW_NO_PERMISSION.includes(status)) return { allow: false, flagged: true, needsPermission: true };
  return { allow: true, flagged: false, needsPermission: false };
}

// Plain steps to turn location on, by why it's missing.
export function turnOnSteps(status, lang = "en") {
  const es = lang === "es";
  if (status === "denied") return es
    ? ["iPhone: Ajustes → Privacidad y seguridad → Localización → Safari (o la app) → Mientras se usa.",
       "Android: toca el candado junto a la dirección (o mantén presionado el ícono de la app → Info) → Permisos → Ubicación → Permitir.",
       "Vuelve aquí y toca Intentar otra vez."]
    : ["iPhone: Settings → Privacy & Security → Location Services → Safari Websites (or the app) → While Using.",
       "Android: tap the lock next to the address (or press and hold the app icon → App info) → Permissions → Location → Allow.",
       "Come back here and tap Try again."];
  return es
    ? ["Toca Acepto, encender ubicación aquí abajo.", "Si tu teléfono pregunta, toca Permitir."]
    : ["Tap I agree, turn on location below.", "If your phone asks, tap Allow."];
}

// Does the office see a missing location as a warning?
export function flagsMissingLocation(rule = NO_LOCATION_RULE) {
  return rule === "flag" || rule === "block";
}

export function blockedMessage(status, lang = "en") {
  if (lang === "es") return `No se puede registrar la entrada sin ubicación (${locStatusLabel(status, "es")}). Tu ubicación confirma que estás en el trabajo. ${turnOnSteps(status, "es").join(" ")}`;
  return `Can't clock in without location (${locStatusLabel(status, "en")}). Your location confirms you're on the job. ${turnOnSteps(status, "en").join(" ")}`;
}

// The patch that records consent (turning location on also counts, since the
// same wording is shown on that screen).
export function consentPatch(now = new Date()) {
  return { gps_consent_at: now.toISOString(), gps_consent_version: GPS_CONSENT_VERSION, gps_off: false };
}
