import { useState, useEffect, useRef, useCallback, Fragment } from "react";
import { createClient } from "@supabase/supabase-js";
import { saveCheckinOrQueue, checkinSaveMessage, recentCheckinSameJob, tooSoonMessage } from "./checkinSave";
import { withLoginTimeout, loginErrorMessage } from "./loginNetwork";
import { api as signinApi, runDeviceCheck, runForgotPin, PromptWatcher } from "./signInSecurity";
import { pendingCheckouts, queueCheckout, removeCheckout } from "./checkoutOutbox";
import { siteDecision, hereDecision, isDriving, NEW_JOB_TEXT } from "./siteCheck";
import { askLeaveTime, leaveTimeCheck, enteredCheckoutPatch, LEAVE_TEXT } from "./leaveTime";
import { checkoutTasksFor, checkoutReady, checkoutLogText, checkoutText, hasTaskAction, taskLogId } from "./checkoutWork";
import { CONSENT_TEXT, prefFromRow, consentState, statusFromGeoError, clockInDecision, crewClockInDecision, turnOnSteps, blockedMessage, consentPatch, locStatusLabel, flagsMissingLocation } from "./gpsConsent";
import { MapContainer, TileLayer, Marker, Popup } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

// Leaflet's default marker icon references image files by a path that
// webpack/CRA's bundling breaks -- markers render invisible without this,
// a well-known react-leaflet/CRA gotcha, not a coding mistake here.
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: require("leaflet/dist/images/marker-icon-2x.png"),
  iconUrl: require("leaflet/dist/images/marker-icon.png"),
  shadowUrl: require("leaflet/dist/images/marker-shadow.png"),
});

/* ════════════════════════════════════════════════════════════════════
   GS MASTERS FIELD APP — v2 "SUPERCHARGED"
   Superpowers: Supabase backend · Offline-first sync · GPS check-in
   · Cost roll-ups · Photo compression · Signature capture · Smart reminders
   ════════════════════════════════════════════════════════════════════ */

// ─── SUPABASE CONFIG ───────────────────────────────────────────────────
const SB_URL = "https://mkibgjnzbgfqjkhowafr.supabase.co";
const SB_KEY = "sb_publishable_zh5Soyi6iNGd8CLxPfD9Lg_dVdAwDe7";
const SB_JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1raWJnam56YmdmcWpraG93YWZyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzM1NDM3NDMsImV4cCI6MjA4OTExOTc0M30.dFNsD-3JkDCChaVlWlJY5Ff_HtkWvNU6m9nbkNWNkow";
const realtime = createClient(SB_URL, SB_JWT, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
});

// ─── AUTH TOKEN (set after Supabase Auth login) ────────────────────────
let _authToken = null;
let _refreshToken = null;
let _tokenRefreshTimer = null;
let _refreshPromise = null;

function setSession(accessToken, refreshToken) {
  _authToken = accessToken;
  _refreshToken = refreshToken;
  if (accessToken) {
    realtime.realtime.setAuth(accessToken);
    sessionStorage.setItem("gsm_tok", accessToken);
    sessionStorage.setItem("gsm_rtok", refreshToken || "");
  } else {
    sessionStorage.removeItem("gsm_tok");
    sessionStorage.removeItem("gsm_rtok");
  }
}

function restoreSession() {
  _authToken   = sessionStorage.getItem("gsm_tok")  || null;
  _refreshToken = sessionStorage.getItem("gsm_rtok") || null;
  // Fresh login (sbAuthSignIn -> setSession) re-arms the realtime client's
  // auth; this path -- reload or PWA relaunch -- restores the token
  // variables but was never re-arming it. The channel would still report
  // "SUBSCRIBED" (that doesn't require auth), but RLS would silently reject
  // every event since the client stayed authenticated as anon underneath --
  // no error, just tasks/photos/receipts never updating until the 10-minute
  // poll catches up. Same failure class already documented and fixed once
  // in the sibling gsm-builder app; fixing it here before it repeats.
  if (_authToken) realtime.realtime.setAuth(_authToken);
}

function scheduleTokenRefresh(expiresInSec) {
  if (_tokenRefreshTimer) clearTimeout(_tokenRefreshTimer);
  const delay = Math.max((expiresInSec - 120) * 1000, 30000);
  _tokenRefreshTimer = setTimeout(refreshSession, delay);
}

// Sign-ins go through the office app's sign-in check (Scott, 2026-12-09), so a
// new phone gets "Is this you?" on a phone the crew member already uses, or a
// code, before it's let in. Returns the session, or { deviceCheck } when this
// phone needs that check first (finishSignIn runs it, outside the 12-second
// login timeout). If the check server can't be reached, the old direct sign-in
// is tried; once the check is switched on, the database turns that away.
async function directSignIn(profileId, pin, signal) {
  const res = await fetch(`${SB_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    signal,
    headers: { apikey: SB_JWT, "Content-Type": "application/json" },
    body: JSON.stringify({ email: `${profileId}@gsm.internal`, password: pin }),
  });
  if (!res.ok) throw new Error("auth_failed");
  return res.json();
}

function applySession(data) {
  setSession(data.access_token, data.refresh_token);
  scheduleTokenRefresh(data.expires_in || 3600);
  return data;
}

async function sbAuthSignIn(profileId, pin, signal) {
  let d;
  try {
    d = await signinApi("auth-signin", { action: "password", app: "field", profileId, password: pin }, { signal });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    if (e.network || e.status >= 500 || e.status === 404) return applySession(await directSignIn(profileId, pin, signal));
    if (e.status === 401) throw new Error("auth_failed");
    throw Object.assign(new Error("signin_refused"), { status: e.status, userMessage: e.userMessage });
  }
  if (d.status === "ok") return applySession(d.session);
  if (d.status === "check") return { deviceCheck: d };
  throw new Error("auth_failed");
}

async function finishSignIn(result, lang) {
  if (result?.deviceCheck) return applySession(await runDeviceCheck(result.deviceCheck, lang));
  return result;
}

async function refreshSession() {
  if (!_refreshToken) return false;
  if (_refreshPromise) return _refreshPromise;
  _refreshPromise = (async () => {
    try {
      const res = await fetch(`${SB_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        headers: { apikey: SB_JWT, "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: _refreshToken }),
      });
      if (!res.ok) { setSession(null, null); return false; }
      const data = await res.json();
      setSession(data.access_token, data.refresh_token);
      scheduleTokenRefresh(data.expires_in || 3600);
      return true;
    } catch { return false; }
    finally { _refreshPromise = null; }
  })();
  return _refreshPromise;
}

async function sbFetch(path, opts = {}, retried = false) {
  const token = _authToken || SB_JWT;
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: SB_JWT,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Prefer: opts.prefer || "return=representation",
      ...opts.headers,
    },
  });
  if (res.status === 401 && !retried && _refreshToken) {
    await refreshSession();
    return sbFetch(path, opts, true);
  }
  if (!res.ok) throw Object.assign(new Error(await res.text()), { status: res.status });
  return res.status === 204 ? null : res.json();
}
// Calls to our own Netlify functions that require a signed-in session
// (send-sms, scan-receipt). Refreshes once on 401, same as sbFetch.
async function fnFetch(url, opts = {}, retried = false) {
  const res = await fetch(url, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${_authToken || ""}` } });
  if (res.status === 401 && !retried && _refreshToken && await refreshSession()) return fnFetch(url, opts, true);
  return res;
}
const sbGet    = (t, q = "", options = {}) => sbFetch(`${t}?${q}`, { method: "GET", ...options });
const sbPost   = (t, d)        => sbFetch(t, { method: "POST", body: JSON.stringify(d) });
const sbPatch  = (t, id, d)    => sbFetch(`${t}?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(d), prefer: "return=minimal" });
const sbDelete = (t, id)       => sbFetch(`${t}?id=eq.${id}`, { method: "DELETE", prefer: "return=minimal" });

// Photos and receipt images are stored in Google Drive (15GB free, so this
// never forces a paid Supabase tier). The upload goes through GSM Builder's
// field-media-upload function, which checks this crew session and holds the
// Drive secret; the file lands in the linked GSM job's Drive folder. The row
// keeps storage_path = "drive:<fileId>" and the link-shared thumbnail URL in
// data_url (GSM Builder reads data_url directly). Before this, uploads went to
// a private bucket with the publishable key and never once succeeded, so every
// image sat base64 inside the row -- 6.7MB for 25 receipts, timing out loads.
// If an upload fails (offline) the row keeps base64 and migrateInlineMedia
// moves it later.
const MEDIA_BUCKET = "field-media";
const DRIVE_UPLOAD_FN = "https://app.gsmastersinc.com/.netlify/functions/field-media-upload";
const mediaUrl = path => !path ? null
  : path.startsWith("drive:") ? `https://drive.google.com/thumbnail?id=${encodeURIComponent(path.slice(6))}&sz=w2000`
  : `${SB_URL}/storage/v1/object/public/${MEDIA_BUCKET}/${path}`;
// Short-lived SIGNED URLs for field-media objects so that bucket can be private.
// Cached ~23h. drive:/data: paths are not field-media and are returned as-is
// (they keep their existing url). On any failure the caller keeps the public
// url already in dataUrl, so this is harmless while the bucket is still public.
const MEDIA_SIGN_FN = "https://app.gsmastersinc.com/.netlify/functions/field-media-sign";
const _signCache = new Map(); // storage_path -> { url, exp }
async function signFieldMedia(paths) {
  const now = Date.now(), out = {}, missing = [];
  for (const p of new Set(paths)) {
    if (!p || p.startsWith("drive:") || p.startsWith("data:")) continue;
    const c = _signCache.get(p);
    if (c && c.exp > now) out[p] = c.url; else missing.push(p);
  }
  if (missing.length && _authToken) {
    try {
      const res = await fnFetch(MEDIA_SIGN_FN, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: missing }),
      });
      if (res.ok) {
        const urls = (await res.json()).urls || {};
        const exp = now + 23 * 3600 * 1000;
        for (const [p, u] of Object.entries(urls)) { _signCache.set(p, { url: u, exp }); out[p] = u; }
      }
    } catch (e) { /* keep existing public url */ }
  }
  return out;
}
// After loading photo/receipt rows, upgrade their dataUrl to a signed URL.
async function upgradeRowsSigned(rows, setter) {
  try {
    const urls = await signFieldMedia((rows || []).map(r => r.storagePath).filter(Boolean));
    if (!Object.keys(urls).length) return;
    setter(prev => prev.map(r => (r.storagePath && urls[r.storagePath]) ? { ...r, dataUrl: urls[r.storagePath] } : r));
  } catch (e) { /* keep existing urls */ }
}
async function uploadToStorage(dataUrl, path, jobId = null, kind = "photo") {
  if (!_authToken) throw new Error("Not signed in");
  const name = String(path || "").replace(/\//g, "_");
  const res = await fnFetch(DRIVE_UPLOAD_FN, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataUrl, fieldJobId: jobId || null, kind, name }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.fileId) throw new Error("Drive upload failed: " + (data.error || res.status));
  return "drive:" + data.fileId;
}
async function deleteFromStorage(path) {
  if (!path || !_authToken || path.startsWith("drive:")) return;
  await fetch(`${SB_URL}/storage/v1/object/${MEDIA_BUCKET}`, {
    method: "DELETE",
    headers: { apikey: SB_JWT, Authorization: `Bearer ${_authToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prefixes: [path] }),
  });
}
// One-time move of images still stored inline (base64) into field-media.
// Runs in the background on an admin device only (admin RLS can patch every
// row), one image at a time, never blocking the app. Also catches rows
// saved offline later.
let _mediaMigrating = false;
async function migrateInlineMedia(photoRows, receiptRows) {
  if (_mediaMigrating) return;
  _mediaMigrating = true;
  let moved = 0, failed = 0;
  try {
    const todo = [
      ...(photoRows || []).filter(r => typeof r.data_url === "string" && r.data_url.startsWith("data:")).map(r => ["field_photos", r]),
      ...(receiptRows || []).filter(r => typeof r.data_url === "string" && r.data_url.startsWith("data:")).map(r => ["field_receipts", r]),
    ];
    for (const [table, r] of todo) {
      try {
        const path = await uploadToStorage(r.data_url, `${r.crew_id || "misc"}/${r.id}.jpg`, r.job_id, table === "field_receipts" ? "receipt" : "photo");
        await sbPatch(table, r.id, { data_url: mediaUrl(path), storage_path: path });
        moved++;
      } catch (e) { failed++; console.error("Media migrate", table, r.id, e.message); }
    }
  } finally { _mediaMigrating = false; }
  if (moved || failed) console.info(`Media migration: ${moved} moved, ${failed} failed`);
  return { moved, failed };
}

// ─── SNAKE ↔ CAMEL TRANSFORMS ──────────────────────────────────────────
const fromProfile = r => ({ id: r.id, name: r.name, role: r.role, email: r.email, phone: r.phone || "", pin: r.pin, active: r.active !== false, archived: r.archived === true, is1099: r.is_1099 === true, isSupervisor: r.is_supervisor === true });
const fromJob     = r => ({ id: r.id, name: r.name, address: r.address || "", lat: r.lat, lng: r.lng, budget: r.budget, status: r.status, closedAt: r.closed_at, gsmJobId: r.gsm_job_id, gsmSync: r.gsm_sync || false });
const fromTask    = r => ({ id: r.id, jobId: r.job_id, title: r.title, titleEs: r.title_es || "", notes: r.notes || "", notesEs: r.notes_es || "", assignedTo: Array.isArray(r.assigned_to) ? r.assigned_to : (r.assigned_to ? [r.assigned_to] : []), status: r.status, dueDate: r.due_date || "", createdAt: (r.created_at || "").slice(0, 10), createdTs: r.created_at || null, completedAt: r.completed_at || null, completedBy: r.completed_by || null, priority: r.priority === 1 ? "urgent" : "normal", recurring: r.recurring || false, photoRequired: r.photo_required === true, checklist: Array.isArray(r.checklist) ? r.checklist : [] });
const fromSignoff = r => ({ id: r.id, taskId: r.task_id, jobId: r.job_id, name: r.signed_name, date: r.created_at });

// Crew task suggestions ride on field_logs with this prefix (job set, so
// they never land in GSM Builder's job-less classification queue).
const SUGGEST_PREFIX = "💡 Task suggestion: ";
const isSuggestion = l => (l?.en || "").startsWith(SUGGEST_PREFIX);
// One step per line; keeps done state for lines that didn't change.
const checklistFromText = (text, prev = []) => String(text || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean)
  .map((line, i) => (prev || []).find(c => c.text === line) || { id: "c" + Date.now().toString(36) + i, text: line, done: false });
const taskSignoff = (signoffs, taskId) => (signoffs || []).find(x => x.taskId === taskId) || null;
const toPriority  = p => p === "urgent" ? 1 : 3;
const fromLog     = r => ({ id: r.id, taskId: r.task_id, jobId: r.job_id, crewId: r.crew_id, en: r.text_en, es: r.text_es, weather: r.weather, date: r.log_date, adminReply: r.admin_reply || null, resolved: r.resolved || false });
const fromPhoto   = r => ({ id: r.id, taskId: r.task_id, jobId: r.job_id, crewId: r.crew_id, dataUrl: r.data_url || mediaUrl(r.storage_path), storagePath: r.storage_path || null, type: r.photo_type, sizeKB: r.size_kb, note: r.note || "", date: r.created_at });
const fromReceipt = r => ({ id: r.id, taskId: r.task_id, jobId: r.job_id, category: r.category || null, crewId: r.crew_id, dataUrl: r.data_url || mediaUrl(r.storage_path), storagePath: r.storage_path || null, store: r.store, amount: r.amount, note: r.note, paidBy: r.paid_by || "crew", reimbursementStatus: r.reimbursement_status || "pending", reimbursementDate: r.reimbursement_date || null, billStatus: r.bill_status || "pending_review", createdAt: (r.created_at || "").slice(0, 10), integrationSentAt: r.integration_sent_at || null, paymentMethod: r.payment_method || "" });
const fromMat     = r => ({ id: r.id, taskId: r.task_id, jobId: r.job_id, crewId: r.crew_id, en: r.text_en, es: r.text_es, fulfilled: r.fulfilled });
const fromCheckin  = r => ({ id: r.id, crewId: r.crew_id, jobId: r.job_id, checkIn: r.check_in, checkOut: r.check_out, hours: r.hours, date: r.work_date, latIn: r.lat_in, lngIn: r.lng_in, latOut: r.lat_out, lngOut: r.lng_out, locIn: r.loc_in_status || null, locOut: r.loc_out_status || null, method: r.method || "qr", autoClosed: r.auto_closed === true,
  enteredLate: r.checkout_after_reminder === true, enteredAt: r.checkout_entered_at || null });
// Shown beside a check-out time that was typed in after the reminder text.
const lateTag = ci => ci.enteredLate ? ` (entered later${ci.enteredAt ? " " + new Date(ci.enteredAt).toLocaleString([], { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }) : ""})` : "";

// ─── WEATHER AUTO-TAG ────────────────────────────────────────────────────
// field_jobs already stores lat/lng (no geocoding needed). Open-Meteo needs
// no API key/signup -- fits the "free infra always preferred" rule. Best
// effort only: a log must never fail or block on this, and it's cached per
// job+day so multiple logs at the same job don't refetch. Feeds the delay-
// reason data the phase-schedule design (earlier this session) wanted for
// its wait-time buffers, and gives office a passive "was it raining that
// day" record with zero extra crew effort.
const _weatherCache = {};
function weatherCodeToCategory(code, tempF) {
  if (tempF != null && tempF >= 90) return "hot";
  if ([0, 1].includes(code)) return "sunny";
  if ([2, 3, 45, 48].includes(code)) return "cloudy";
  return "rainy"; // drizzle/rain/showers/snow/thunderstorm all bucket here -- only 4 categories exist today
}
async function getTodaysWeather(job) {
  if (!job?.lat || !job?.lng) return "";
  const cacheKey = job.id + ":" + localDate();
  if (_weatherCache[cacheKey] !== undefined) return _weatherCache[cacheKey];
  try {
    // Every log save awaits this -- a hung request on one bar of signal
    // must not hold up the save itself.
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${job.lat}&longitude=${job.lng}&current=temperature_2m,weather_code&temperature_unit=fahrenheit&timezone=auto`, { signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined });
    if (!res.ok) throw new Error("weather fetch failed");
    const data = await res.json();
    const category = weatherCodeToCategory(data?.current?.weather_code, data?.current?.temperature_2m);
    _weatherCache[cacheKey] = category;
    return category;
  } catch {
    _weatherCache[cacheKey] = "";
    return "";
  }
}
const fromDispatch = r => ({ id: r.id, crewId: r.crew_id, date: r.date, jobIds: r.job_ids || [], customStops: r.custom_stops || [], createdBy: r.created_by, ackStatus: r.ack_status || null, ackAt: r.ack_at || null });
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (dateStr, n) => { const d = new Date(dateStr + "T12:00:00"); d.setDate(d.getDate() + n); return ymd(d); };
const fmtClock = ts => ts ? new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";

// Overhead receipt destinations — expenses not tied to a job: [key, button label, saved category]
const RC_OVERHEAD = [["office","🏢 Office","Office"],["auto","🚗 Auto","Auto"],["tools","🔧 Tools","Tools"],["side","💼 Side Job","Side Job"]];
const rcDestCategory = (dest, customCat) => dest === "job" ? null : dest === "custom" ? (customCat || "").trim() : (RC_OVERHEAD.find(([k]) => k === dest)?.[2] || null);

// ─── LOCAL DATE HELPERS (device timezone, not UTC) ──────────────────────
// Using UTC causes tasks to "reset" at 7 PM CDT because UTC midnight ≠ local midnight
const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
};
const localDateOf = iso => {
  if (!iso) return null;
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
};

// ─── AI RECEIPT READ (Groq vision, via scan-receipt.mjs) ───────────────
// Returns { ok: true, result: {vendor, amount, date, note, category} } or
// { ok: false, error }. Callers treat this as a best-effort autofill — never
// a blocker to saving — but surface the error string so a missing API key or
// a rate limit doesn't look identical to "AI just couldn't read it".
async function scanReceiptPhoto(dataUrl) {
  try {
    const res = await fnFetch("/.netlify/functions/scan-receipt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataUrl }),
    });
    const data = await res.json();
    if (!res.ok || data.error) return { ok: false, error: data.error || `HTTP ${res.status}` };
    return { ok: true, result: data.result || null };
  } catch (e) { return { ok: false, error: e.message || "network error" }; }
}
// Strips currency symbols/thousands separators so "$1,234.56" -> "1234.56"
const cleanScanAmount = v => v == null ? "" : String(v).replace(/[^0-9.]/g, "");

// "Scan receipt" buttons (home screen and the gold one on every admin page)
// open the camera straight away. On the Receipts page itself the button used
// to call pick("receipts") again, which did nothing. AdminReceipts registers
// its starter here while it is on screen; from any other page we switch to
// Receipts and it starts the camera as soon as it opens.
const receiptScan = { start: null, pendingAt: 0 };
function requestReceiptScan(goTo) {
  if (receiptScan.start) { receiptScan.start(); return; }
  receiptScan.pendingAt = Date.now();
  goTo("receipts");
}

// Office edits from inside the field app (task edits, reimbursements, who-
// paid changes) go through GSM Builder's field-app-actions function: the
// 2026-09-23 column lockdown blocks those columns for any direct field-app
// session. That function re-checks internal_users, so only office staff pass.
const OFFICE_ACTIONS_FN = "https://app.gsmastersinc.com/.netlify/functions/field-app-actions";
async function officeAction(action, body = {}) {
  const res = await fnFetch(OFFICE_ACTIONS_FN, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...body }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ── Receipt helpers: which card paid, duplicate check, AI auto-fill ──
const RC_CARD_DEFAULTS = ["Valley Bank card", "Central State Bank card", "Regions card", "Cash", "Home Depot account", "Lowe's account"];
const normStore = v => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
// Same amount (to the cent) + same store (when both known) within 14 days.
function findDupReceipt(receipts, store, amount, excludeId) {
  const cents = Math.round((parseFloat(amount) || 0) * 100);
  if (!cents) return null;
  const st = normStore(store);
  const cutoff = Date.now() - 14 * 86400000;
  return (receipts || []).find(r => r.id !== excludeId
    && Math.round((+r.amount || 0) * 100) === cents
    && (!st || !normStore(r.store) || normStore(r.store) === st)
    && (!r.createdAt || new Date(r.createdAt + "T12:00:00").getTime() >= cutoff)) || null;
}
function confirmNotDuplicate(receipts, store, amount, lang, excludeId) {
  const d = findDupReceipt(receipts, store, amount, excludeId);
  if (!d) return true;
  return window.confirm(lang === "es"
    ? `⚠️ Posible duplicado: ya hay un recibo de ${d.store || "?"} por $${(+d.amount || 0).toFixed(2)} (${d.createdAt || ""}). ¿Guardar de todos modos?`
    : `⚠️ Possible duplicate: a ${d.store || "?"} receipt for $${(+d.amount || 0).toFixed(2)} was already entered (${d.createdAt || ""}). Save anyway?`);
}
// AI read of a receipt photo into a form -- only fills blanks, never
// overwrites what the person already typed. Returns a short status line.
async function scanIntoForm(dataUrl, setForm, lang) {
  const scan = await scanReceiptPhoto(dataUrl);
  const es = lang === "es";
  if (!scan.ok || !scan.result) return es ? "No se pudo leer el recibo — llénalo a mano" : `Couldn't read receipt${scan.error ? ` (${scan.error})` : ""} — fill in manually`;
  const r = scan.result;
  setForm(p => ({ ...p,
    store: p.store || r.vendor || "",
    amount: p.amount || cleanScanAmount(r.amount) || "",
    note: p.note || r.note || "" }));
  return (es ? "✓ IA llenó " : "✓ AI filled ") + (r.vendor || "") + (r.amount ? ` · $${Number(cleanScanAmount(r.amount) || 0).toFixed(2)}` : "") + (es ? " — revisa" : " — check it");
}
function CardField({ value, onChange, receipts, lang, compact }) {
  const opts = [...new Set([...RC_CARD_DEFAULTS, ...(receipts || []).map(r => r.paymentMethod).filter(Boolean)])];
  return (
    <div style={{ marginBottom: compact ? 8 : 12 }}>
      <label className="fl">{lang === "es" ? "¿Qué tarjeta o cuenta?" : "Which card / account?"}</label>
      <input className="fi" list="gsm-card-list" value={value || ""} onChange={e => onChange(e.target.value)}
        placeholder={lang === "es" ? "Ej: tarjeta Valley Bank" : "e.g. Valley Bank card"} style={compact ? { padding: "8px 12px" } : undefined} />
      <datalist id="gsm-card-list">{opts.map(o => <option key={o} value={o} />)}</datalist>
    </div>
  );
}

// ─── GSM BUILDER ─────────────────────────────────────────────────────────
// Receipts reach GSM Builder through its Bills > Field Receipts tab, which
// reads field_receipts directly and marks bill_status "posted". The old
// gsm-sync push (straight into gsm_expenses/gsm_logs) was retired 2026-09-28:
// it had been silently failing since July and would double-post if revived.

// ─── PUSH NOTIFICATIONS ─────────────────────────────────────────────────
function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  return new Uint8Array([...raw].map(c => c.charCodeAt(0)));
}

async function registerPush(crewId) {
  try {
    if (!("Notification" in window) || !("serviceWorker" in navigator)) return;
    const perm = await Notification.requestPermission();
    if (perm !== "granted") return;
    const configRes = await fetch("/.netlify/functions/send-push", { cache: "no-store" });
    if (!configRes.ok) return;
    const { publicKey } = await configRes.json();
    if (!publicKey) return;
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub?.options?.applicationServerKey) {
      const currentKey = btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      if (currentKey !== publicKey) { await sub.unsubscribe(); sub = null; }
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    const id = "ps_" + crewId + "_" + btoa(sub.endpoint).slice(-12).replace(/[^a-z0-9]/gi, "");
    await sbFetch("push_subscriptions", {
      method: "POST",
      body: JSON.stringify({ id, crew_id: crewId, subscription: sub.toJSON() }),
      headers: { Prefer: "resolution=merge-duplicates" },
    });
  } catch {}
}

async function officeMessageRequest(options = {}) {
  const response = await fetch("/.netlify/functions/office-messages", {
    ...options,
    headers: { Authorization: `Bearer ${_authToken}`, "Content-Type": "application/json", ...options.headers },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Message request failed");
  return data;
}

async function sendPush(crewIds, title, bodyText, url) {
  if (!crewIds?.length) return;
  fetch("/.netlify/functions/send-push", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${_authToken}` },
    body: JSON.stringify({ crewIds, title, bodyText, url: url || "/" }),
  }).catch(() => {});
}

// ─── OFFLINE QUEUE ──────────────────────────────────────────────────────
const QUEUE_KEY = "gsm_offline_queue";
const getQueue = () => JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
const setQueue = (q) => localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
const enqueue  = (action) => setQueue([...getQueue(), { ...action, ts: Date.now() }]);

// Items are POSTs by default; { method: "PATCH", id } replays an update
// (offline clock-outs). A network failure stops the flush and keeps the
// rest for next time. A server rejection (duplicate id = already saved,
// or a permission/validation error) used to stop it too -- forever, so one
// bad item blocked every save queued behind it. Now duplicates are dropped
// as done and other rejections move to a failed list the office can see.
const FAILED_KEY = "gsm_offline_failed";
let _flushing = false;
async function flushQueue() {
  if (!navigator.onLine || _flushing) return 0;
  _flushing = true;
  const q = getQueue();
  let handled = 0, done = 0;
  const failed = [];
  try {
    for (const action of q) {
      try {
        if (action.method === "PATCH") await sbPatch(action.table, action.id, action.payload);
        else await sbPost(action.table, action.payload);
        done++;
      } catch (e) {
        if (!e.status || e.status === 401 || e.status >= 500) break; // offline / signed out / server hiccup -- retry later, keep order
        if (e.status !== 409) failed.push({ ...action, error: String(e.message || e.status).slice(0, 300) });
      }
      handled++;
    }
  } finally {
    setQueue([...q.slice(handled), ...getQueue().slice(q.length)]);
    if (failed.length) {
      try { localStorage.setItem(FAILED_KEY, JSON.stringify([...JSON.parse(localStorage.getItem(FAILED_KEY) || "[]"), ...failed].slice(-50))); } catch {}
      alert(`${failed.length} offline save(s) were rejected by the server and not saved. Tell the office. / ${failed.length} registro(s) sin conexión no se guardaron. Avisa a la oficina.`);
    }
    _flushing = false;
  }
  return done;
}

// ─── PHOTO COMPRESSION ──────────────────────────────────────────────────
// Every "finished" tap goes through here (Dec 28 2026). A failed save used to
// be ignored: the task looked finished on the phone and "Completed" went into
// the log while the office still saw the task open.
//   true  = saved, or waiting on this phone for signal
//   false = the server refused it; the person has been told, put the tap back
async function saveTaskStatus(id, patch) {
  // The newest tap wins over an older one still waiting for signal.
  if (!_flushing) setQueue(getQueue().filter(a => !(a.method === "PATCH" && a.table === "field_tasks" && a.id === id && "completed_at" in (a.payload || {}))));
  try {
    const rows = await sbFetch(`field_tasks?id=eq.${id}&select=id`, { method: "PATCH", body: JSON.stringify(patch) });
    // A blocked update comes back as "no rows", not as an error.
    if (Array.isArray(rows) && !rows.length) throw Object.assign(new Error("No task was changed"), { status: 403 });
    return true;
  } catch (e) {
    if (!e?.status || e.status === 401 || e.status >= 500) {
      enqueue({ method: "PATCH", table: "field_tasks", id, payload: patch });
      return true;
    }
    console.error("Task status:", e);
    alert("This task did not save, so it is still open. Try again or tell the office. / La tarea no se guardó y sigue abierta. Intenta de nuevo o avisa a la oficina.");
    return false;
  }
}

function compressImage(file, maxW = 1280, quality = 0.7) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let objUrl;
    try { objUrl = URL.createObjectURL(file); } catch { /* fall through to FileReader */ }

    const readRaw = () => {
      if (file.size > 500 * 1024) { reject(new Error("Image too large to process")); return; }
      const fr2 = new FileReader();
      fr2.onerror = () => reject(new Error("FileReader fallback failed"));
      fr2.onload = ev => resolve({ blob: file, dataUrl: ev.target.result, sizeKB: Math.round(file.size / 1024) });
      fr2.readAsDataURL(file);
    };

    const onImgLoad = () => {
      try {
        const scale = Math.min(1, maxW / img.width);
        const canvas = document.createElement("canvas");
        canvas.width  = Math.round(img.width  * scale) || 1;
        canvas.height = Math.round(img.height * scale) || 1;
        const ctx = canvas.getContext("2d");
        if (!ctx) { if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; } readRaw(); return; }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; }
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        if (!dataUrl || dataUrl === "data:,") { readRaw(); return; }
        resolve({ blob: file, dataUrl, sizeKB: Math.round(dataUrl.length * 0.75 / 1024) });
      } catch {
        if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; }
        readRaw();
      }
    };

    img.onerror = () => {
      if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; }
      reject(new Error("Image load failed"));
    };
    img.onload = onImgLoad;

    if (objUrl) {
      img.src = objUrl;
    } else {
      const fr = new FileReader();
      fr.onerror = () => reject(new Error("FileReader failed"));
      fr.onload = (e) => { img.src = e.target.result; };
      fr.readAsDataURL(file);
    }
  });
}

// iOS PWA file-from-gallery helper — dynamic element bypasses iOS capture cache bug
function openGallery(onChange) {
  const inp = document.createElement("input");
  inp.type = "file";
  inp.accept = "image/jpeg,image/png,image/gif,image/webp,image/heic,image/heif";
  inp.style.cssText = "position:fixed;top:-200vh;left:-200vw;opacity:0";
  document.body.appendChild(inp);
  inp.addEventListener("change", (e) => { onChange(e); inp.remove(); });
  inp.addEventListener("cancel", () => inp.remove());
  inp.click();
}

// ─── TAP-TO-NAVIGATE ADDRESS ─────────────────────────────────────────────
const MapAddr = ({ addr, cls = "jobaddr" }) => {
  if (!addr) return null;
  const url = "https://maps.google.com/?q=" + encodeURIComponent(addr);
  return (
    <a href={url} target="_blank" rel="noreferrer" className={cls}
      style={{ display:"inline-flex", alignItems:"center", gap:4, textDecoration:"none", color:"inherit" }}
      onClick={e => e.stopPropagation()}>
      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="var(--sky2)" strokeWidth="2.5"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z M12 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/></svg>
      {addr}
    </a>
  );
};

// ─── GPS HELPER ─────────────────────────────────────────────────────────
function getLocation() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => resolve(null),
      { timeout: 8000 }
    );
  });
}
function distanceMi(a, b) {
  if (!a || !b) return null;
  const R = 3959, dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
  const x = Math.sin(dLat/2)**2 + Math.cos(a.lat*Math.PI/180)*Math.cos(b.lat*Math.PI/180)*Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1-x));
}

// ─── GPS CONSENT + CLOCK-IN/OUT SNAPSHOT (Scott, 2026-12-09) ─────────────
// One location snapshot at clock-in and one at clock-out, nothing in
// between and no background tracking (see src/gpsConsent.js). The crew
// agrees once; after that it's automatic. They can turn it off from the
// Location button on their screen.
function takeSnapshot() {
  return new Promise(resolve => {
    if (!navigator.geolocation) return resolve({ lat: null, lng: null, status: "unavailable" });
    navigator.geolocation.getCurrentPosition(
      pos => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, status: "ok", ...(typeof pos.coords.speed === "number" ? { speed: pos.coords.speed } : {}) }),
      err => resolve({ lat: null, lng: null, status: statusFromGeoError(err) }),
      { timeout: 10000, maximumAge: 60000 }
    );
  });
}
const gpsPrefKey = id => "gsm_gps_" + id;
// { ready:false } means the database doesn't have the consent columns yet:
// the app then behaves exactly as before (snapshot, no consent screen).
async function readGpsPref(userId) {
  try {
    const rows = await sbGet("field_profiles", `id=eq.${encodeURIComponent(userId)}&select=gps_consent_at,gps_consent_version,gps_off`);
    const pref = prefFromRow(rows?.[0]) || { consentAt: null, consentVersion: null, off: false };
    try { localStorage.setItem(gpsPrefKey(userId), JSON.stringify(pref)); } catch {}
    return { ready: true, pref };
  } catch (e) {
    if (e?.status) return { ready: false, pref: null };
    // Offline: use the last answer this phone saw for this person.
    try { const c = JSON.parse(localStorage.getItem(gpsPrefKey(userId)) || "null"); if (c) return { ready: true, pref: c }; } catch {}
    return { ready: true, pref: null };
  }
}
async function saveGpsPref(userId, patch) {
  await sbFetch(`field_profiles?id=eq.${encodeURIComponent(userId)}`, { method: "PATCH", body: JSON.stringify(patch), prefer: "return=minimal" });
  const pref = { consentAt: patch.gps_consent_at || null, consentVersion: patch.gps_consent_version || null, off: patch.gps_off === true };
  try {
    const old = JSON.parse(localStorage.getItem(gpsPrefKey(userId)) || "null") || {};
    localStorage.setItem(gpsPrefKey(userId), JSON.stringify(patch.gps_off === true ? { ...old, off: true } : pref));
  } catch {}
}
const locInFields  = s => ({ lat_in:  s.lat ?? null, lng_in:  s.lng ?? null, ...(s.track ? { loc_in_status:  s.status } : {}) });
const locOutFields = s => ({ lat_out: s.lat ?? null, lng_out: s.lng ?? null, ...(s.track ? { loc_out_status: s.status } : {}) });

function GpsConsentText({ lang }) {
  const langs = lang === "both" ? ["en", "es"] : [lang === "es" ? "es" : "en"];
  return langs.map((l, i) => (
    <div key={l} style={{ marginTop: i ? 12 : 0, paddingTop: i ? 12 : 0, borderTop: i ? "1px solid var(--border)" : "none" }}>
      <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 18, fontWeight: 800, marginBottom: 6 }}>📍 {CONSENT_TEXT[l].title}</div>
      <p style={{ fontSize: 14, lineHeight: 1.45, marginBottom: 6 }}>{CONSENT_TEXT[l].body}</p>
      <p style={{ fontSize: 14, lineHeight: 1.45, marginBottom: 6, fontWeight: 700 }}>{CONSENT_TEXT[l].needed}</p>
      <p className="muted" style={{ fontSize: 12, lineHeight: 1.4 }}>{CONSENT_TEXT[l].once}</p>
    </div>
  ));
}
function GpsConsentModal({ lang, onAgree, onNotNow }) {
  const both = lang === "both";
  const t = CONSENT_TEXT[lang === "es" ? "es" : "en"];
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.75)", zIndex: 6000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div role="dialog" aria-label="Location consent" data-testid="gps-consent"
        style={{ background: "var(--steel)", border: "2px solid var(--sky)", borderRadius: 16, padding: 22, maxWidth: 380, width: "100%", maxHeight: "90vh", overflowY: "auto" }}>
        <GpsConsentText lang={lang} />
        <div style={{ display: "flex", gap: 10, marginTop: 18 }}>
          <button className="btn btn-s" style={{ flex: 1 }} onClick={onNotNow}>{both ? `${CONSENT_TEXT.en.notNow} / ${CONSENT_TEXT.es.notNow}` : t.notNow}</button>
          <button className="btn btn-p" style={{ flex: 1.4 }} onClick={onAgree}>{both ? `${CONSENT_TEXT.en.agree} / ${CONSENT_TEXT.es.agree}` : t.agree}</button>
        </div>
      </div>
    </div>
  );
}
// Clock-in shows the consent screen once (if needed) and then takes the
// snapshot; clock-out never asks and never blocks. Each returns
// { lat, lng, status, track } where track says the database can store status.
function useGpsGate(lang) {
  const [asking, setAsking] = useState(false);
  const pending = useRef(null);
  const clockInSnapshot = useCallback(async (userId) => {
    const { ready, pref } = await readGpsPref(userId);
    if (!ready) return { ...(await takeSnapshot()), track: false };
    let state = consentState(pref);
    if (state === "ask") {
      const agreed = await new Promise(res => { pending.current = { res, userId }; setAsking(true); });
      state = agreed ? "on" : "not_agreed";
    }
    if (state !== "on") return { lat: null, lng: null, status: state, track: true };
    return { ...(await takeSnapshot()), track: true };
  }, []);
  const clockOutSnapshot = useCallback(async (userId) => {
    const { ready, pref } = await readGpsPref(userId);
    if (!ready) return { ...(await takeSnapshot()), track: false };
    const state = consentState(pref);
    if (state === "off") return { lat: null, lng: null, status: "off", track: true };
    if (state === "ask") return { lat: null, lng: null, status: "not_agreed", track: true };
    return { ...(await takeSnapshot()), track: true };
  }, []);
  // When the crew screen opens: ask once per app session if they haven't
  // agreed yet (or the wording changed). Resolves true if they agreed now.
  const askOnOpen = useCallback(async (userId) => {
    const key = "gsm_gps_asked_" + userId;
    try { if (sessionStorage.getItem(key)) return false; } catch {}
    const { ready, pref } = await readGpsPref(userId);
    if (!ready || consentState(pref) !== "ask") return false;
    try { sessionStorage.setItem(key, "1"); } catch {}
    return new Promise(res => { pending.current = { res, userId }; setAsking(true); });
  }, []);
  const answer = async agreed => {
    const p = pending.current; pending.current = null; setAsking(false);
    if (!p) return;
    if (agreed) { try { await saveGpsPref(p.userId, consentPatch()); } catch {} }
    p.res(agreed);
  };
  const consentModal = asking ? <GpsConsentModal lang={lang} onAgree={() => answer(true)} onNotNow={() => answer(false)} /> : null;
  return { clockInSnapshot, clockOutSnapshot, askOnOpen, consentModal };
}
// Crew-side switch: "Location at clock-in/out: On / Off".
function GpsSettingRow({ user, lang }) {
  const [pref, setPref] = useState(undefined); // undefined = loading, null = not set up
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    const load = () => readGpsPref(user.id).then(r => { if (live) setPref(r.ready ? (r.pref || { off: false, consentVersion: null }) : null); });
    load();
    window.addEventListener("gsm-gps-changed", load);
    return () => { live = false; window.removeEventListener("gsm-gps-changed", load); };
  }, [user.id]);
  if (!pref) return null;
  const state = consentState(pref);
  const es = lang === "es";
  const label = state === "on" ? (es ? "Encendida" : "On") : state === "off" ? (es ? "Apagada" : "Off") : (es ? "No aceptada" : "Not agreed yet");
  const save = async on => {
    setBusy(true); setErr("");
    const patch = on ? consentPatch() : { gps_off: true };
    try { await saveGpsPref(user.id, patch); setPref(on ? prefFromRow(patch) : { ...pref, off: true }); setOpen(false); }
    catch { setErr(es ? "No se guardó. Intenta de nuevo." : "Didn't save. Try again."); }
    setBusy(false);
  };
  return (
    <>
      <button data-testid="gps-setting" onClick={() => setOpen(true)}
        style={{ width: "100%", padding: "9px 12px", border: "none", borderBottom: "1px solid var(--border)", background: "transparent", cursor: "pointer",
          display: "flex", alignItems: "center", justifyContent: "center", gap: 6, fontSize: 12, color: "var(--silver)" }}>
        📍 {es ? "Ubicación al entrar/salir" : "Location at clock-in/out"}:
        <b style={{ color: state === "on" ? "var(--green)" : "var(--orange)" }}>{label}</b>
        <span style={{ color: "var(--sky2)", fontWeight: 700 }}>{es ? "Cambiar" : "Change"}</span>
      </button>
      {open && (
        <div className="modal-bg" onClick={e => e.target === e.currentTarget && setOpen(false)}>
          <div className="modal">
            <GpsConsentText lang={es ? "es" : "en"} />
            <p style={{ fontSize: 13, marginTop: 12 }}>
              {es ? "Ahora: " : "Right now: "}<b style={{ color: state === "on" ? "var(--green)" : "var(--orange)" }}>{label}</b>
            </p>
            {err && <p style={{ color: "var(--red)", fontSize: 12, marginTop: 6 }}>{err}</p>}
            <div className="macts" style={{ marginTop: 14 }}>
              <button className="btn btn-s" onClick={() => setOpen(false)}>{es ? "Cerrar" : "Close"}</button>
              {state === "on"
                ? <button className="btn btn-s" disabled={busy} onClick={() => save(false)}>{es ? "Apagar" : "Turn off"}</button>
                : <button className="btn btn-p" disabled={busy} onClick={() => save(true)}>{es ? "Acepto, encender" : "I agree, turn on"}</button>}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
// Office view: where each snapshot was, against the job's map spot.
function locSummary(ci, job) {
  const one = (lat, lng, status, label) => {
    if (lat != null && lng != null) {
      if (job?.lat != null && job?.lng != null) {
        const d = distanceMi({ lat, lng }, { lat: job.lat, lng: job.lng });
        return { text: `${label} ${d < 0.1 ? "at job" : d.toFixed(1) + " mi from job"}`, warn: d > QR_MAX_DIST_MI };
      }
      return { text: `${label} location saved`, warn: false };
    }
    // No location: shown as a warning only if the rule flags it; otherwise
    // left off (Scott: no-location clock-ins count as on the job).
    if (!flagsMissingLocation()) return null;
    return { text: `${label} ${locStatusLabel(status)}`, warn: true };
  };
  const parts = [one(ci.latIn, ci.lngIn, ci.locIn, "In:")];
  if (ci.checkOut && !ci.autoClosed) parts.push(one(ci.latOut, ci.lngOut, ci.locOut, "Out:"));
  const shown = parts.filter(Boolean);
  return { text: shown.map(p => p.text).join(" · "), warn: shown.some(p => p.warn) };
}

// ─── GOOGLE TRANSLATE ───────────────────────────────────────────────────
async function translateText(text, target, key) {
  if (!key || !text) return text;
  // Use es-419 (Latin American Spanish) for Mexican crew — NOT generic "es"
  const lang = target === "es" ? "es-419" : target;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000); // a hung fetch shouldn't hang the caller
    let r;
    try {
      r = await fetch(`https://translation.googleapis.com/language/translate/v2?key=${key}`,
        { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ q: text, target: lang, format: "text" }), signal: ctrl.signal });
    } finally { clearTimeout(timer); }
    const d = await r.json();
    return d?.data?.translations?.[0]?.translatedText || text;
  } catch { return text; }
}

function clockMinuteValue([hour, minute, period]) {
  if (!hour || !minute || !period) return "";
  return String(Number(hour) % 12 + (period === "PM" ? 12 : 0)).padStart(2, "0") + ":" + minute;
}

function CheckoutClock({ id, lang, onTime, disabled }) {
  const [parts, setParts] = useState(["", "", ""]);
  const labels = lang === "es" ? ["Hora", "Minuto", "AM/PM"] : ["Hour", "Minute", "AM/PM"];
  const choices = [Array.from({length:12}, (_,i)=>String(i+1)), Array.from({length:60}, (_,i)=>String(i).padStart(2,"0")), ["AM","PM"]];
  return <div style={{display:"grid", gridTemplateColumns:"repeat(3,minmax(0,1fr))", gap:6, marginBottom:10}}>
    {choices.map((items,i) => <select key={i} id={i ? id+"-"+i : id} data-testid={i ? id+"-"+i : id}
      aria-label={labels[i]} disabled={disabled} value={parts[i]}
      style={{minWidth:0,width:"100%",height:46,fontSize:16,color:"var(--white)",background:"var(--steel2)",border:"1px solid var(--border)",borderRadius:8}}
      onChange={e=>{ const next=parts.slice(); next[i]=e.target.value; setParts(next); onTime(clockMinuteValue(next)); }}>
      <option value="">{labels[i]}</option>
      {items.map(item=><option key={item} value={item}>{item}</option>)}
    </select>)}
  </div>;
}

async function saveCrewCheckout({ shift, note, patch, translationKey, onLog }) {
  const text = typeof note === "string" ? note.trim() : "";
  if (!text || !shift?.id || !shift.crewId || !shift.jobId) throw new Error("checkout_note_required");
  const id = "checkout-" + shift.id;
  const filter = `id=eq.${encodeURIComponent(id)}&crew_id=eq.${encodeURIComponent(shift.crewId)}&job_id=eq.${encodeURIComponent(shift.jobId)}`;
  let row = (await sbGet("field_logs", filter))?.[0];
  if (!row) {
    let key = translationKey;
    if (!key) {
      try { key = (await sbGet("field_integration_settings", "id=eq.1&select=gt_key"))?.[0]?.gt_key; } catch {}
    }
    const [en, es] = await Promise.all([translateText(text, "en", key), translateText(text, "es", key)]);
    row = { id, crew_id: shift.crewId, job_id: shift.jobId, log_date: shift.date || localDate(),
      task_id: null, text_en: en, text_es: es, resolved: true };
    try { await sbPost("field_logs", row); }
    catch (error) {
      if (error.status !== 409) throw error;
      row = (await sbGet("field_logs", filter))?.[0];
      if (!row) throw error;
    }
  }
  onLog?.(previous => previous.some(log => log.id === id) ? previous : [...previous, fromLog(row)]);
  const shiftFilter = `id=eq.${encodeURIComponent(shift.id)}&crew_id=eq.${encodeURIComponent(shift.crewId)}`;
  const changed = await sbFetch(`field_checkins?${shiftFilter}&check_out=is.null&select=id`, {
    method: "PATCH", body: JSON.stringify(patch),
  });
  if (!changed?.length) {
    const [current] = await sbGet("field_checkins", `${shiftFilter}&select=check_out`) || [];
    if (!current?.check_out) throw new Error("checkout_not_saved");
  }
}

function checkoutNoteLabel(lang) {
  return lang === "es" ? "¿En qué trabajaste hoy? (obligatorio)" : "What did you work on today? (required)";
}

function checkoutSaveError(lang) {
  return lang === "es" ? "No se confirmó la salida. Revisa tu conexión e inténtalo de nuevo." :
    "Checkout wasn't confirmed. Check your connection and try again.";
}

// ─── DEMO DATA ──────────────────────────────────────────────────────────
const DEMO_USERS = [
  { id: "u1", name: "Gregory Masters", role: "admin", email: "gsmastersinc@gmail.com", phone: "+12055550001", pin: "1234", active: true },
  { id: "u2", name: "Alberto Garcia",  role: "crew",  email: "alberto@gsm.com", phone: "+12055550002", pin: "2222", active: true },
  { id: "u3", name: "Alex Reyes",      role: "crew",  email: "alex@gsm.com",    phone: "+12055550003", pin: "3333", active: true },
  { id: "u4", name: "Scott Masters",   role: "crew",  email: "scott@gsm.com",   phone: "+12055550004", pin: "4444", active: true },
];
const DEMO_JOBS = [
  { id: "j1", name: "Mountain Brook Residence", address: "Mountain Brook, AL", lat: 33.500, lng: -86.752, budget: 425000, status: "active" },
  { id: "j2", name: "Lot 1 – Harvest Creek",    address: "Chelsea, AL",        lat: 33.339, lng: -86.535, budget: 380000, status: "active" },
  { id: "j3", name: "Lot 2 – Harvest Creek",    address: "Chelsea, AL",        lat: 33.340, lng: -86.536, budget: 395000, status: "active" },
  { id: "j4", name: "Simpson Remodel",          address: "Hoover, AL",         lat: 33.405, lng: -86.811, budget: 85000,  status: "active" },
];
const DEMO_TASKS = [
  { id: "t1", jobId: "j1", title: "Frame exterior walls", titleEs: "Encuadrar paredes exteriores", assignedTo: "u2", status: "done",    dueDate: "2026-05-27", createdAt: "2026-05-26" },
  { id: "t2", jobId: "j2", title: "Pour concrete foundation", titleEs: "Verter cimientos de concreto", assignedTo: "u3", status: "pending", dueDate: "2026-05-30", createdAt: "2026-05-26" },
  { id: "t3", jobId: "j4", title: "Tile master bathroom", titleEs: "Colocar azulejo en baño principal", assignedTo: "u2", status: "pending", dueDate: "2026-05-28", createdAt: "2026-05-27" },
  { id: "t4", jobId: "j1", title: "Install insulation", titleEs: "Instalar aislamiento", assignedTo: "u4", status: "pending", dueDate: "2026-05-31", createdAt: "2026-05-27" },
];
const DEMO_RECEIPTS = [
  { id: "r1", jobId: "j1", taskId: "t1", crewId: "u2", store: "Home Depot", amount: 342.18, note: "Framing lumber", createdAt: "2026-05-26" },
  { id: "r2", jobId: "j4", taskId: "t3", crewId: "u2", store: "Floor & Decor", amount: 218.50, note: "Tile + thinset", createdAt: "2026-05-27" },
];

const T = {
  en: {
    // nav
    tasks:"Tasks", photos:"Photos", receipts:"Receipts", log:"Log Day", login:"Sign In",
    // status
    pending:"Pending", done:"Done", overdue:"Overdue", noTasks:"All caught up!",
    // check-in
    checkIn:"Check In", checkedIn:"Checked in",
    // weather
    weather:"Weather", sunny:"Sunny", cloudy:"Cloudy", rainy:"Rainy", hot:"Hot",
    // shared
    task:"Task", job:"Job", choose:"Choose...", cancel:"Cancel", submit:"Submit",
    // photos
    photoType:"Photo Type", before:"Before", after:"After", concern:"Concern",
    takePhoto:"Take Photo", library:"From Library",
    photoNote:"Photos compressed before upload to save data.",
    photoSaved:"Photo saved", retake:"Retake", photo:"Photo",
    // receipts
    store:"Store", amount:"Amount", notes:"Notes", whatBought:"What was bought",
    whoPaid:"Who paid?", iPaid:"I paid — need reimbursement", companyPaid:"Company paid",
    submitReceipt:"Submit Receipt", receiptSubmitted:"Receipt submitted!",
    photoReady:"Photo ready", receiptPhoto:"Receipt photo (optional)",
    reimbursed:"Reimbursed", awaitingReimb:"Awaiting reimbursement",
    flaggedReimb:"Will be flagged for reimbursement",
    requireFields:"Task, store, and amount required to submit",
    snapReceipt:"Fill out the form and submit your receipt.",
    activeReceipts:"Active Receipts", archivedReceipts:"Archived (Paid)",
    noActiveReceipts:"No active receipts.", noArchivedReceipts:"No archived receipts yet.",
    paidByCheck:"Paid by check",
    // log
    logYourDay:"Log Your Day", tellUs:"Tell us what you did today.",
    whatEn:"What did you do? (English)", whatEs:"What did you do? (Spanish)",
    logSubmitted:"Log submitted!", notLogged:"You haven't logged today yet",
    generalLog:"General log", descWork:"Describe your work...", descWorkEs:"Describe tu trabajo...",
    // auto-log
    completedTask:"Completed", workedOnTask:"Worked on",
    workedToday:"Worked On This Today", loggedToday:"Logged for Today",
    // logout task gate
    taskCheckTitle:"Quick Task Check",
    taskCheckSub:"Tap any task you worked on or finished today. Didn't touch it? Leave it and continue.",
    completedTodayBtn:"✅ Completed", workedOnItBtn:"🔧 Worked On It", continueBtn:"Continue",
    needPhotoFirst:"This task needs a photo before it can be marked complete — go back and add one, or mark that you worked on it instead.",
    otherWorkLabel:"Worked on something not on this list?",
    otherWorkPlaceholder:"Type it in English or Spanish — we'll translate it for the office.",
    logOtherBtn:"+ Log It",
    needOneLogged:"Tag at least one task, or log what you worked on below, before you go.",
    // GPS
    onSite:"On site", fromSite:"from site",
    // net / greeting
    online:"Online", offline:"Offline",
    yourTasks:"Your tasks today",
    // crew actions
    checkOut:"Check Out", materials:"Materials", whatNeed:"What do you need?",
    flagIssue:"Flag Issue", navigate:"Navigate",
    photoFor:"Photo for:", receiptFor:"Receipt for:",
    sendToAdmin:"Send to Admin", reportIssue:"Report Issue / Question",
    alertsAdmin:"alerts admin immediately",
    describeIssue:"Describe the issue or question...",
    attachPhoto:"Attach Photo", noAddressFile:"No address on file — ask Gregory",
    whereToGoToday:"WHERE TO GO TODAY",
    googleMaps:"Google Maps", appleMaps:"Apple Maps",
    checkedOut:"Checked out", onSiteNow:"On site now",
  },
  es: {
    // nav
    tasks:"Tareas", photos:"Fotos", receipts:"Recibos", log:"Registro del Día", login:"Entrar",
    // status
    pending:"Pendiente", done:"Listo", overdue:"Atrasado", noTasks:"¡Todo al día!",
    // check-in
    checkIn:"Registrarse", checkedIn:"Registrado",
    // weather
    weather:"Clima", sunny:"Soleado", cloudy:"Nublado", rainy:"Lluvioso", hot:"Caluroso",
    // shared
    task:"Tarea", job:"Trabajo", choose:"Elegir...", cancel:"Cancelar", submit:"Enviar",
    // photos
    photoType:"Tipo de Foto", before:"Antes", after:"Después", concern:"Problema",
    takePhoto:"Tomar Foto", library:"De Galería",
    photoNote:"Fotos comprimidas antes de subir para ahorrar datos.",
    photoSaved:"Foto guardada", retake:"Cambiar foto", photo:"Foto",
    // receipts
    store:"Tienda", amount:"Monto", notes:"Notas", whatBought:"¿Qué compraste?",
    whoPaid:"¿Quién pagó?", iPaid:"Yo pagué — necesito reembolso", companyPaid:"La empresa pagó",
    submitReceipt:"Enviar Recibo", receiptSubmitted:"¡Recibo enviado!",
    photoReady:"Foto lista", receiptPhoto:"Foto del recibo (opcional)",
    reimbursed:"Reembolsado", awaitingReimb:"Esperando reembolso",
    flaggedReimb:"Se marcará para reembolso",
    requireFields:"Tarea, tienda y monto son requeridos",
    snapReceipt:"Llena el formulario y envía tu recibo.",
    activeReceipts:"Recibos Activos", archivedReceipts:"Archivados (Pagados)",
    noActiveReceipts:"No hay recibos activos.", noArchivedReceipts:"Aún no hay recibos archivados.",
    paidByCheck:"Pagado con cheque",
    // log
    logYourDay:"Registro del Día", tellUs:"Cuéntanos qué hiciste hoy.",
    whatEn:"¿Qué hiciste? (Inglés)", whatEs:"¿Qué hiciste? (Español)",
    logSubmitted:"¡Registro enviado!", notLogged:"Aún no has registrado hoy",
    generalLog:"Registro general", descWork:"Describe tu trabajo...", descWorkEs:"Describe tu trabajo...",
    // auto-log
    completedTask:"Completada", workedOnTask:"Trabajó en",
    workedToday:"Trabajé en Esto Hoy", loggedToday:"Registrado Hoy",
    // logout task gate
    taskCheckTitle:"Revisión Rápida de Tareas",
    taskCheckSub:"Marca cualquier tarea en la que trabajaste o que terminaste hoy. ¿No la tocaste? Déjala y continúa.",
    completedTodayBtn:"✅ Completada", workedOnItBtn:"🔧 Trabajé en Esto", continueBtn:"Continuar",
    needPhotoFirst:"Esta tarea necesita una foto antes de marcarla como completa — agrega una foto, o marca que trabajaste en ella.",
    otherWorkLabel:"¿Trabajaste en algo que no está en esta lista?",
    otherWorkPlaceholder:"Escríbelo en inglés o español — lo traduciremos para la oficina.",
    logOtherBtn:"+ Registrarlo",
    needOneLogged:"Marca al menos una tarea, o escribe abajo en qué trabajaste, antes de salir.",
    // GPS
    onSite:"En el sitio", fromSite:"del sitio",
    // net / greeting
    online:"En línea", offline:"Sin conexión",
    yourTasks:"Tus tareas de hoy",
    // crew actions
    checkOut:"Salir del trabajo", materials:"Materiales", whatNeed:"¿Qué necesitas?",
    flagIssue:"Reportar Problema", navigate:"Navegar",
    photoFor:"Foto para:", receiptFor:"Recibo para:",
    sendToAdmin:"Enviar al Admin", reportIssue:"Reportar problema / pregunta",
    alertsAdmin:"se alerta al admin de inmediato",
    describeIssue:"Describe el problema o pregunta...",
    attachPhoto:"Adjuntar foto", noAddressFile:"Sin dirección — pregunta a Gregory",
    whereToGoToday:"ADÓNDE IR HOY",
    googleMaps:"Google Maps", appleMaps:"Apple Maps",
    checkedOut:"Salida registrada", onSiteNow:"En el sitio ahora",
  },
};

// ─── ICONS ──────────────────────────────────────────────────────────────
// First + last initial so crew with the same first letter (Alberto Medina / Alex Alanis) are told apart.
const initials = name => { const w = String(name || "").trim().split(/\s+/).filter(Boolean); return ((w[0]?.[0] || "") + (w.length > 1 ? w[w.length - 1][0] : "")).toUpperCase() || "?"; };

const Icon = ({ n, s = 20, c = "currentColor" }) => {
  const p = {
    home:"M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M9 22V12h6v10",
    tasks:"M9 11l3 3L22 4 M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11",
    calendar:"M3 4h18v18H3z M16 2v4 M8 2v4 M3 10h18",
    report:"M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M16 13H8 M16 17H8",
    settings:"M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
    camera:"M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
    receipt:"M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M12 18v-6 M9 15h6",
    plus:"M12 5v14 M5 12h14", check:"M20 6L9 17l-5-5",
    logout:"M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4 M16 17l5-5-5-5 M21 12H9",
    briefcase:"M20 7H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2z M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16",
    users:"M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M23 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75",
    photo:"M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2z M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z M21 15l-5-5L5 21",
    tools:"M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z",
    filter:"M22 3H2l8 9.46V19l4 2v-8.54L22 3z", translate:"M5 8l6 6 M4 6h7 M2 12h20 M7 2l5 10 M11 2l-5 10 M22 22l-5-10-5 10 M14.5 17h5",
    print:"M6 9V2h12v7 M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2 M6 14h12v8H6z",
    pin:"M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z M12 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    dollar:"M12 1v22 M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6",
    wifi:"M5 13a10 10 0 0 1 14 0 M8.5 16.5a5 5 0 0 1 7 0 M2 8.82a15 15 0 0 1 20 0 M12 20h.01",
    wifiOff:"M1 1l22 22 M16.72 11.06A10.94 10.94 0 0 1 19 12.55 M5 12.55a10.94 10.94 0 0 1 5.17-2.39 M10.71 5.05A16 16 0 0 1 22.58 9 M1.42 9a15.91 15.91 0 0 1 4.7-2.88 M8.53 16.11a6 6 0 0 1 6.95 0 M12 20h.01",
    message:"M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z M7 8h10 M7 12h7",
    pen:"M12 19l7-7 3 3-7 7-3-3z M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z M2 2l7.586 7.586 M11 11a2 2 0 1 0-4 0 2 2 0 0 0 4 0z",
    menu:"M3 12h18 M3 6h18 M3 18h18", x:"M18 6L6 18 M6 6l12 12",
    lock:"M19 11H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2z M7 11V7a5 5 0 0 1 10 0v4",
    power:"M18.36 6.64a9 9 0 1 1-12.73 0 M12 2v10",
    archive:"M21 8v13H3V8 M1 3h22v5H1z M10 12h4",
  };
  return <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{p[n] && <path d={p[n]} />}</svg>;
};

// ─── STYLES ─────────────────────────────────────────────────────────────
const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@500;600;700;800&family=Barlow:wght@300;400;500;600&display=swap');
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{
  --steel:#0f1923;--steel2:#1a2738;--steel3:#243650;--sky:#3b82f6;--sky2:#60a5fa;--sky-dim:#1d4ed8;
  --slate:#64748b;--silver:#94a3b8;--mist:#cbd5e1;--white:#f8fafc;--accent:#f59e0b;
  --green:#10b981;--red:#ef4444;--orange:#f97316;--card:rgba(26,39,56,.92);--border:rgba(59,130,246,.15);
  --r:12px;--sh:0 4px 24px rgba(0,0,0,.35);
}
body{background:var(--steel);font-family:'Barlow',sans-serif;color:var(--white);min-height:100vh;overflow-x:hidden}
.app{display:flex;flex-direction:column;min-height:100vh}
@keyframes fadeUp{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
@keyframes spin{to{transform:rotate(360deg)}}
.fade{animation:fadeUp .4s ease both}
.fade-1{animation-delay:.05s}.fade-2{animation-delay:.1s}.fade-3{animation-delay:.15s}

.login{min-height:100vh;display:flex;align-items:center;justify-content:center;
  background:radial-gradient(ellipse at 20% 30%,rgba(59,130,246,.12),transparent 55%),
  radial-gradient(ellipse at 85% 70%,rgba(245,158,11,.08),transparent 50%),#0b141d;padding:20px}
.login-card{width:100%;max-width:400px;padding:44px 36px;background:rgba(26,39,56,.85);
  border:1px solid var(--border);border-radius:22px;backdrop-filter:blur(20px);
  box-shadow:0 24px 70px rgba(0,0,0,.55);animation:fadeUp .5s ease both}
.logo-mark{width:72px;height:72px;border-radius:18px;margin:0 auto 16px;display:flex;align-items:center;
  justify-content:center;background:linear-gradient(135deg,var(--sky-dim),var(--sky));
  box-shadow:0 8px 28px rgba(59,130,246,.4)}
.logo-title{font-family:'Barlow Condensed';font-size:30px;font-weight:800;letter-spacing:1px;text-align:center}
.logo-sub{font-size:12px;color:var(--silver);text-align:center;letter-spacing:3px;text-transform:uppercase;margin-top:2px}

.fg{margin-bottom:18px}
.fl{display:block;font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:var(--silver);margin-bottom:7px}
.fi{width:100%;padding:13px 15px;border-radius:var(--r);background:rgba(255,255,255,.05);
  border:1px solid var(--border);color:var(--white);font-family:'Barlow';font-size:15px;outline:none;transition:.2s}
.fi:focus{border-color:var(--sky);background:rgba(59,130,246,.08);box-shadow:0 0 0 3px rgba(59,130,246,.12)}
select.fi{appearance:none;cursor:pointer}textarea.fi{resize:vertical;min-height:78px}

.btn{display:inline-flex;align-items:center;gap:7px;padding:11px 18px;border-radius:var(--r);
  font-family:'Barlow Condensed';font-size:14px;font-weight:700;letter-spacing:1px;text-transform:uppercase;
  border:none;cursor:pointer;transition:.18s;white-space:nowrap}
.btn:disabled{opacity:.4;cursor:not-allowed}
.btn-p{background:linear-gradient(135deg,var(--sky-dim),var(--sky));color:#fff;box-shadow:0 4px 14px rgba(59,130,246,.35)}
.btn-p:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 6px 22px rgba(59,130,246,.45)}
.btn-s{background:rgba(255,255,255,.07);color:var(--mist);border:1px solid var(--border)}
.btn-s:hover{background:rgba(255,255,255,.12)}
.btn-a{background:linear-gradient(135deg,#d97706,var(--accent));color:#fff}
.btn-g{background:linear-gradient(135deg,#059669,var(--green));color:#fff}
.btn-sm{padding:8px 13px;font-size:12px}.btn-full{width:100%;justify-content:center;padding:15px;font-size:16px}
.btn-ic{padding:10px;border-radius:10px}
.btn-ghost{background:none;border:none;color:var(--silver)}
.btn-ghost:hover{background:rgba(255,255,255,.08);color:var(--white)}

.topbar{display:flex;align-items:center;justify-content:space-between;padding:0 20px;height:62px;
  background:rgba(11,20,29,.96);border-bottom:1px solid var(--border);backdrop-filter:blur(20px);position:sticky;top:0;z-index:100}
.tb-brand{display:flex;align-items:center;gap:11px}
.tb-mark{width:36px;height:36px;border-radius:9px;background:linear-gradient(135deg,var(--sky-dim),var(--sky));display:flex;align-items:center;justify-content:center}
.tb-title{font-family:'Barlow Condensed';font-size:19px;font-weight:800;letter-spacing:1px}
.tb-right{display:flex;align-items:center;gap:10px}
.tb-name-m{display:none;font-size:13px;font-weight:700;color:var(--sky2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.badge{padding:2px 8px;border-radius:20px;font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase}
.badge-admin{background:rgba(245,158,11,.2);color:var(--accent);border:1px solid rgba(245,158,11,.3)}
.badge-crew{background:rgba(59,130,246,.2);color:var(--sky2);border:1px solid rgba(59,130,246,.3)}

.net-dot{display:flex;align-items:center;gap:5px;font-size:11px;padding:3px 9px;border-radius:20px}
.net-on{background:rgba(16,185,129,.12);color:var(--green)}
.net-off{background:rgba(249,115,22,.12);color:var(--orange);animation:pulse 2s infinite}

.layout{display:flex;flex:1;min-height:calc(100vh - 62px)}
.side{width:212px;flex-shrink:0;background:rgba(11,20,29,.8);border-right:1px solid var(--border);padding:18px 11px;display:flex;flex-direction:column;gap:3px}
.nav{display:flex;align-items:center;gap:10px;padding:10px 13px;border-radius:10px;cursor:pointer;transition:.15s;color:var(--silver);font-size:14px;font-weight:500}
.nav:hover{background:rgba(59,130,246,.1);color:var(--white)}
.nav.on{background:rgba(59,130,246,.16);color:var(--sky2);border:1px solid rgba(59,130,246,.22)}
.nav-sec{font-size:10px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:var(--slate);padding:14px 13px 5px}
.content{flex:1;overflow-y:auto;padding:26px}
.h2{font-family:'Barlow Condensed';font-size:27px;font-weight:800;letter-spacing:1px}

.card{background:var(--card);border:1px solid var(--border);border-radius:var(--r);padding:22px;margin-bottom:18px;box-shadow:var(--sh)}
.ct{font-family:'Barlow Condensed';font-size:17px;font-weight:700;letter-spacing:.5px;margin-bottom:14px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px;margin-bottom:22px}
.stat{background:rgba(11,20,29,.7);border:1px solid var(--border);border-radius:var(--r);padding:18px;text-align:center}
.stat-btn{cursor:pointer;font-family:inherit;color:inherit;width:100%;min-width:0;box-sizing:border-box;display:block;transition:.18s;position:relative}
.stat-btn:hover{transform:translateY(-2px);border-color:var(--sky);background:rgba(59,130,246,.08);box-shadow:0 6px 20px rgba(59,130,246,.18)}
.stat-btn::after{content:"›";position:absolute;top:10px;right:12px;font-size:18px;color:var(--slate);opacity:0;transition:.18s}
.stat-btn:hover::after{opacity:1;color:var(--sky2)}
.job-prog{padding:8px;margin:0 -8px;border-radius:8px;transition:background .15s}
.job-prog:hover{background:rgba(59,130,246,.06)}
.stat-n{font-family:'Barlow Condensed';font-size:38px;font-weight:800;line-height:1;color:var(--sky2)}
.stat-l{font-size:11px;color:var(--silver);margin-top:5px;letter-spacing:1px;text-transform:uppercase}

.jobsec{margin-bottom:24px;animation:fadeUp .4s ease both}
.jobhead{display:flex;align-items:center;justify-content:space-between;padding:13px 18px;border-radius:12px 12px 0 0;
  background:linear-gradient(135deg,var(--steel3),var(--steel2));border:1px solid rgba(59,130,246,.2);border-bottom:none}
.jobname{font-family:'Barlow Condensed';font-size:17px;font-weight:800;letter-spacing:1px}
.jobaddr{font-size:12px;color:var(--silver);margin-top:1px}
.jobbody{border:1px solid rgba(59,130,246,.2);border-top:none;border-radius:0 0 12px 12px;overflow:hidden}

.trow{display:flex;align-items:flex-start;gap:13px;padding:13px 18px;border-bottom:1px solid rgba(255,255,255,.04);background:rgba(15,25,36,.5);transition:background .15s}
.trow:hover{background:rgba(59,130,246,.05)}.trow:last-child{border:none}
.tchk input{width:18px;height:18px;cursor:pointer;accent-color:var(--sky);margin-top:2px}
.tinfo{flex:1}.ten{font-size:14px;font-weight:600}.tes{font-size:12px;color:var(--silver);font-style:italic;margin-top:2px}
.tmeta{display:flex;gap:8px;margin-top:6px;flex-wrap:wrap}
.tag{font-size:11px;padding:2px 8px;border-radius:6px;font-weight:600}
.tag-done{background:rgba(16,185,129,.15);color:var(--green)}
.tag-pending{background:rgba(59,130,246,.15);color:var(--sky2)}
.tag-overdue{background:rgba(239,68,68,.15);color:var(--red)}
.tag-urgent{background:rgba(239,68,68,.2);color:var(--red);border:1px solid rgba(239,68,68,.35);font-weight:800}
.tag-recurring{background:rgba(245,158,11,.18);color:var(--accent);border:1px solid rgba(245,158,11,.35)}
.trow-urgent{border-left:3px solid var(--red)!important}
.trow-recurring{border-left:3px solid var(--accent)!important;background:rgba(245,158,11,.04)!important}
.tag-l{font-size:11px;padding:3px 8px;border-radius:20px;font-weight:600;background:rgba(59,130,246,.15);color:var(--sky2)}
.tact{display:flex;gap:6px;flex-shrink:0}

.modal-bg{position:fixed;inset:0;background:rgba(0,0,0,.72);backdrop-filter:blur(5px);display:flex;align-items:center;justify-content:center;z-index:200;padding:18px;animation:fadeUp .2s ease both}
.modal{background:var(--steel2);border:1px solid var(--border);border-radius:20px;padding:28px;width:100%;max-width:500px;box-shadow:0 24px 60px rgba(0,0,0,.5);max-height:90vh;overflow-y:auto}
.mt{font-family:'Barlow Condensed';font-size:21px;font-weight:800;margin-bottom:20px}
.macts{display:flex;gap:10px;justify-content:flex-end;margin-top:20px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}

.log{padding:11px;background:rgba(0,0,0,.22);border-radius:10px;margin-bottom:9px}
.log-en{font-size:14px}.log-es{font-size:13px;color:var(--sky2);font-style:italic;margin-top:3px}
.log-m{font-size:11px;color:var(--slate);margin-top:3px}

.pgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:9px}
.pthumb{aspect-ratio:1;border-radius:10px;overflow:hidden;position:relative;background:rgba(0,0,0,.3);border:1px solid var(--border);display:flex;align-items:center;justify-content:center}
.pthumb img{width:100%;height:100%;object-fit:cover}
.plabel{position:absolute;bottom:0;left:0;right:0;padding:3px 5px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:1px;background:rgba(0,0,0,.72);text-align:center}

.cnav{position:fixed;bottom:0;left:0;right:0;height:64px;background:rgba(8,15,22,.98);border-top:1px solid var(--border);display:flex;align-items:center;justify-content:space-around;z-index:100;backdrop-filter:blur(20px)}
.cnav-i{display:flex;flex-direction:column;align-items:center;gap:3px;padding:7px 14px;cursor:pointer;color:var(--slate);transition:color .15s}
.cnav-i.on{color:var(--sky2)}
.cnav-l{font-size:10px;font-weight:600;letter-spacing:.5px;text-transform:uppercase}

.bar{height:8px;background:rgba(255,255,255,.08);border-radius:4px;overflow:hidden}
.bar-f{height:100%;border-radius:4px;transition:width .6s ease}
.toolbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:18px}
.empty{text-align:center;padding:40px;color:var(--slate)}
.muted{color:var(--silver);font-size:13px}
.flexb{display:flex;justify-content:space-between;align-items:center}
.spin{width:16px;height:16px;border:2px solid rgba(255,255,255,.3);border-top-color:#fff;border-radius:50%;animation:spin .7s linear infinite}
.cal-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:2px}
.cal-h{text-align:center;padding:7px;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:var(--silver)}
.cal-d{min-height:76px;padding:5px;border-radius:8px;background:rgba(0,0,0,.2);border:1px solid rgba(255,255,255,.03);font-size:12px}
.cal-d.today{border-color:var(--sky);background:rgba(59,130,246,.08)}
.cal-ev{font-size:10px;padding:2px 4px;border-radius:4px;margin-bottom:2px;color:#fff;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.sig-pad{width:100%;height:160px;background:#fff;border-radius:10px;touch-action:none;cursor:crosshair}
table{width:100%;border-collapse:collapse}
th{padding:9px 11px;text-align:left;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:var(--silver);background:rgba(0,0,0,.2);border-bottom:1px solid var(--border)}
td{padding:9px 11px;font-size:13px;border-bottom:1px solid rgba(255,255,255,.04);vertical-align:top}
.tbl-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
.hamburger{display:none}
.side-scrim{display:none}
.nav-mobile-only{display:none}
@media(max-width:760px){.nav-mobile-only{display:flex}}

/* ── TABLET (≤1024px): narrower sidebar, tighter padding ── */
@media(max-width:1024px){
  .side{width:180px;padding:14px 8px}
  .content{padding:20px}
  .nav{padding:9px 11px;font-size:13px}
}

/* ── MOBILE (≤760px): sidebar becomes slide-out drawer ── */
@media(max-width:760px){
  .hamburger{display:inline-flex;margin-right:2px}
  .tb-title{font-size:14px;letter-spacing:.5px}
  .tb-name{display:none}
  .tb-name-m{display:block}
  .net-txt{display:none}
  .badge{display:none}
  .topbar{padding:0 10px;gap:4px}
  .tb-right{gap:5px}
  .tb-brand{gap:6px;min-width:0;overflow:hidden;flex:1}
  .tb-brand>.hamburger,.tb-brand>div:first-of-type{flex-shrink:0}
  .tb-right{flex-shrink:0}
  /* Phone top bar fits on one line (Scott, 2026-12-07): title never wraps,
     Install is just its icon, small buttons tighter. */
  .tb-title{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:block;max-width:100%}
  .tb-btn-txt{display:none}
  .tb-right .btn-sm{padding:6px 8px}
  .tb-theme-menu{display:none!important}
  .net-dot{padding:3px 6px}
  .layout{display:block}
  .side{position:fixed;top:62px;left:0;bottom:0;width:250px;z-index:160;
    transform:translateX(-100%);transition:transform .25s ease;overflow-y:auto;
    box-shadow:6px 0 30px rgba(0,0,0,.5)}
  .side-open{transform:translateX(0)}
  .side-scrim{display:block;position:fixed;inset:62px 0 0 0;background:rgba(0,0,0,.5);z-index:150}
  .content{padding:16px}
  .h2{font-size:23px}
  .card{padding:16px}
  .stats{grid-template-columns:repeat(2,1fr);gap:10px}
  .stat{padding:14px}.stat-n{font-size:30px}
  .grid2{grid-template-columns:1fr}
  .jobhead{flex-wrap:wrap;gap:8px}
  .trow{padding:11px 13px}
  .toolbar{gap:7px}
  .toolbar select{flex:1}
  .flexb{flex-wrap:wrap;gap:10px}
  .modal{padding:22px;border-radius:16px}
  .mt{font-size:19px}
  /* stack admin tables into cards on phones */
  .tbl-wrap table,.tbl-wrap thead,.tbl-wrap tbody,.tbl-wrap th,.tbl-wrap td,.tbl-wrap tr{display:block}
  .tbl-wrap thead{display:none}
  .tbl-wrap tr{border:1px solid var(--border);border-radius:10px;margin-bottom:10px;padding:6px 10px;background:rgba(0,0,0,.15)}
  .tbl-wrap td{border:none;padding:5px 0;display:flex;justify-content:space-between;gap:12px}
  .tbl-wrap td::before{content:attr(data-l);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--silver)}
  .cal-d{min-height:54px;font-size:10px;padding:3px}
  .cal-ev{font-size:8px}
}

/* ── SMALL PHONES (≤400px) ── */
@media(max-width:400px){
  .stats{grid-template-columns:1fr 1fr}
  .stat-n{font-size:26px}
  .pgrid{grid-template-columns:repeat(auto-fill,minmax(90px,1fr))}
  .cnav-l{font-size:9px}
}

/* ── LARGE DESKTOP (≥1400px): cap content width, center ── */
@media(min-width:1400px){
  .content{max-width:1280px;margin:0 auto;width:100%}
}

@media print{
  .topbar,.side,.cnav,.toolbar .btn,.modal-bg,.hamburger,.side-scrim{display:none!important}
  .content{padding:0}body{background:#fff;color:#000}
  .cal-grid,.card .ct,.cal-h{display:none!important}
  .print-task-list{display:block!important}
  .card{box-shadow:none;border:1px solid #ddd;page-break-inside:avoid}
}

/* ── DROPDOWN OPTIONS FIX (dark mode: white bg / white text) ── */
select.fi option{background:var(--steel2);color:var(--white)}

/* ── LIGHT MODE ── */
.app.light{
  --steel:#f1f5f9;--steel2:#ffffff;--steel3:#e8edf2;
  --card:rgba(255,255,255,.97);--border:rgba(15,25,36,.12);
  --slate:#475569;--silver:#64748b;--mist:#334155;--white:#0f172a;
  background:#f1f5f9;
  color:#0f172a;  /* cascade dark text to ALL children */
}
.app.light .login{background:radial-gradient(ellipse at 20% 30%,rgba(59,130,246,.08),transparent 55%),radial-gradient(ellipse at 85% 70%,rgba(245,158,11,.06),transparent 50%),#f1f5f9;color:#0f172a}
.app.light .login-card{background:rgba(255,255,255,.95);border-color:rgba(59,130,246,.2);box-shadow:0 24px 70px rgba(0,0,0,.1);color:#0f172a}
.app.light .logo-title,.app.light .logo-sub,.app.light .fl{color:#0f172a}
.app.light .topbar{background:rgba(255,255,255,.97);border-color:rgba(15,25,36,.1);box-shadow:0 1px 8px rgba(0,0,0,.08);color:#0f172a}
.app.light .tb-title,.app.light .tb-name{color:#0f172a}
.app.light .tb-name-m{color:#1d4ed8}
.app.light .side{background:rgba(241,245,249,.98);border-color:rgba(15,25,36,.1);color:#0f172a}
.app.light .nav{color:#475569}
.app.light .nav:hover{background:rgba(59,130,246,.08);color:#0f172a}
.app.light .nav.on{background:rgba(59,130,246,.12);color:var(--sky-dim);border-color:rgba(59,130,246,.25)}
.app.light .nav-sec{color:#94a3b8}
.app.light .btn-ghost{color:#475569}.app.light .btn-ghost:hover{background:rgba(0,0,0,.06);color:#0f172a}
.app.light .content{background:#f1f5f9;color:#0f172a}
.app.light .h2{color:#0f172a}
.app.light .card{background:rgba(255,255,255,.95);box-shadow:0 2px 12px rgba(0,0,0,.06);color:#0f172a}
.app.light .ct{color:#1e293b}
.app.light .muted{color:#475569}
.app.light .fi{background:#fff;border-color:rgba(15,25,36,.18);color:#0f172a}
.app.light .fi:focus{border-color:var(--sky);background:#fff}
.app.light .fi::placeholder{color:#94a3b8}
.app.light select.fi option{background:#fff;color:#0f172a}
.app.light .btn-s{background:rgba(0,0,0,.06);color:#334155;border-color:rgba(15,25,36,.15)}
.app.light .btn-s:hover{background:rgba(0,0,0,.1);color:#0f172a}
.app.light .trow{background:rgba(255,255,255,.5)}
.app.light .trow:hover{background:rgba(59,130,246,.04)}
.app.light .ten{color:#0f172a}
.app.light .tes{color:#475569}
.app.light .log{background:rgba(0,0,0,.04);color:#0f172a}
.app.light .log-en{color:#0f172a}
.app.light .log-es{color:var(--sky-dim)}
.app.light .log-m{color:#64748b}
.app.light .modal{background:#fff;border-color:rgba(15,25,36,.12);color:#0f172a}
.app.light .mt{color:#0f172a}
.app.light .jobhead{background:linear-gradient(135deg,#e8edf5,#f1f5f9);color:#0f172a}
.app.light .jobname,.app.light .jobaddr{color:#0f172a}
.app.light .jobaddr{color:#475569}
.app.light .jobbody{border-color:rgba(15,25,36,.1)}
.app.light .cnav{background:rgba(255,255,255,.98);border-color:rgba(15,25,36,.1);color:#0f172a}
.app.light .cnav-i{color:#64748b}
.app.light .cnav-i.on{color:var(--sky-dim)}
.app.light .cnav-l{color:inherit}
.app.light .stat{background:rgba(255,255,255,.8);border-color:rgba(15,25,36,.1);color:#0f172a}
.app.light .stat-l{color:#475569}
.app.light .bar{background:rgba(0,0,0,.08)}
.app.light th{background:rgba(0,0,0,.04);color:#64748b}
.app.light td{border-color:rgba(0,0,0,.05);color:#0f172a}
.app.light .badge-admin{background:rgba(245,158,11,.12);color:#b45309;border-color:rgba(245,158,11,.25)}
.app.light .badge-crew{background:rgba(59,130,246,.1);color:var(--sky-dim);border-color:rgba(59,130,246,.2)}
.app.light .net-on{background:rgba(16,185,129,.1);color:#059669}
.app.light .net-off{background:rgba(249,115,22,.1);color:#c2410c}
.app.light .empty{color:#64748b}
.app.light .fl{color:#334155}
/* ── Dashboard redesign (Scott-approved prototype, presentation only) ── */
:root{--gold:#c9a227;--navy:#0a1f3d;--royal:#1450a0}
.topbar{border-bottom:2px solid var(--gold)}
.tb-seal{border-radius:50%!important;background:#123524!important;border:2px solid var(--gold);box-shadow:0 0 0 2px rgba(201,162,39,.25)}
.clock-hero{width:100%;padding:22px 18px;border-radius:16px;border:none;cursor:pointer;font-family:'Barlow Condensed';font-size:30px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:#fff;margin-bottom:14px;box-shadow:0 8px 24px rgba(0,0,0,.35)}
.clock-hero-in{background:linear-gradient(135deg,#047857,var(--green))}
.clock-hero-out{background:linear-gradient(135deg,#b91c1c,var(--red))}
.clock-hero-sub{display:block;font-size:14px;font-weight:600;letter-spacing:.5px;text-transform:none;opacity:.92;margin-top:3px}
.scan-row{display:flex;gap:10px;margin-bottom:18px}
.scan-btn{flex:1;padding:16px 12px;border-radius:14px;background:var(--navy);color:#fff;border:2px solid var(--gold);font-family:'Barlow Condensed';font-size:19px;font-weight:800;letter-spacing:1px;text-transform:uppercase;cursor:pointer}
.app.light .scan-btn{background:#123a6d}
.flag-btn{background:rgba(96,165,250,.22)!important}
.flag-input{background:rgba(96,165,250,.18)!important;border-color:rgba(96,165,250,.55)!important}
.jobsec-clocked{outline:2px solid var(--gold);outline-offset:2px;border-radius:12px}
.admintop{display:flex;gap:10px;margin-bottom:18px}
.admintop .btn{flex:1;justify-content:center;padding:14px 12px;font-size:22px;min-height:64px}
.scan-gold{background:linear-gradient(135deg,#a8841a,var(--gold));color:#1a1405}
.ld-toggle{display:inline-flex;border:1px solid var(--border);border-radius:20px;overflow:hidden}
.ld-toggle button{padding:4px 10px;font-size:12px;font-weight:800;background:transparent;color:var(--silver);border:none;cursor:pointer}
.ld-toggle button.on{background:var(--gold);color:#1a1405}
.overdue-panel{border:2px solid var(--red)!important;background:rgba(239,68,68,.08)!important}
@media(max-width:760px){
 .clock-heading{display:none!important}
 .clock-person{grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto!important;gap:8px!important;padding:14px 2px!important}
 .clock-person>div:first-child{grid-column:1/-1}
 .clock-person>div:first-child span,.clock-person>div:nth-child(2)>div{white-space:normal!important;overflow-wrap:anywhere;overflow:visible!important}
 .clock-person>div:first-child span{font-size:19px!important}
 .clock-person>div:nth-child(2){grid-column:1/3;grid-row:3}
 .clock-person>div:nth-child(3)::before{content:"In "}
 .clock-person>div:nth-child(4).finished::before{content:"Out "}
 .clock-person>div:nth-child(5)::after{content:" h"}
 .clock-person>div:nth-child(n+3){font-size:15px!important}
}
.nav-more{font-weight:800;color:var(--gold)}
/* ── Readability pass (Scott, 2026-12-17): bigger admin menu, bigger logo, all text one size up ── */
body{font-size:17px;line-height:1.45}
.content{font-size:17px}
.card{font-size:16px}
.topbar{height:76px}
.layout{min-height:calc(100vh - 76px)}
.tb-seal{width:56px!important;height:56px!important}
.tb-seal img{width:68px!important;height:68px!important;top:-9px!important;left:-6px!important}
.tb-title{font-size:24px}
.tb-name-m{font-size:15px}
.side{width:240px}
.nav{font-size:19px;font-weight:600;padding:15px 16px;min-height:56px;gap:12px}
.nav-sec{font-size:13px;padding:18px 16px 7px}
.nav-more{font-size:19px}
.h2{font-size:30px}
.ct{font-size:20px}
.jobname{font-size:20px}
.jobaddr{font-size:14px}
.ten{font-size:16px}
.tes{font-size:14px}
.tag,.tag-l{font-size:12.5px}
.muted{font-size:15px}
.fl{font-size:12.5px}
.fi{font-size:17px}
.btn{font-size:16px}
.btn-sm{font-size:13.5px}
.btn-full{font-size:18px}
td{font-size:15px}
th{font-size:12.5px}
.stat-l{font-size:12.5px}
.log-en{font-size:16px}.log-es{font-size:15px}.log-m{font-size:12.5px}
.cnav-l{font-size:11.5px}
.cal-h{font-size:12.5px}.cal-d{font-size:13px}.cal-ev{font-size:11px}
.logo-sub{font-size:13px}
.badge{font-size:11px}
.net-dot{font-size:12.5px}
.empty{font-size:16px}
@media(max-width:1024px){
  .side{width:215px}
  .nav{font-size:18px;padding:14px 14px;min-height:54px}
}
@media(max-width:760px){
  .topbar{height:72px;padding:0 10px}
  .layout{min-height:calc(100vh - 72px)}
  .tb-seal{width:52px!important;height:52px!important}
  .tb-seal img{width:64px!important;height:64px!important;top:-9px!important;left:-6px!important}
  .tb-title{font-size:17px;letter-spacing:.5px}
  .tb-name-m{font-size:14px}
  .side{top:72px;width:285px;max-width:88vw;padding:14px 12px}
  .side-scrim{inset:72px 0 0 0}
  .nav{font-size:20px;font-weight:600;padding:16px 16px;min-height:60px}
  .nav-sec{font-size:13px}
  .h2{font-size:26px}
  .mt{font-size:21px}
  .cal-d{font-size:11px}
  .cal-ev{font-size:9px}
  .tbl-wrap td::before{font-size:12px}
}
@media(max-width:400px){
  .tb-title{font-size:16px}
  .cnav-l{font-size:10.5px}
}
`;


// ─── PWA INSTALL PROMPT ─────────────────────────────────────────────────
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent);
const isInStandalone = () => window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;

function InstallPrompt({ lang, externalShow, onExternalClose }) {
  const [deferredPrompt, setDeferredPrompt] = useState(null);
  const [show, setShow] = useState(false);
  const [step, setStep] = useState(0);

  // Capture Android deferred prompt
  useEffect(() => {
    if (window._pwaBeforeInstall) {
      setDeferredPrompt(window._pwaBeforeInstall);
      window._pwaBeforeInstall = null;
    }
    const handler = (e) => { e.preventDefault(); setDeferredPrompt(e); };
    window.addEventListener("beforeinstallprompt", handler);
    return () => window.removeEventListener("beforeinstallprompt", handler);
  }, []);

  // Button-driven: open immediately when parent requests it
  useEffect(() => {
    if (externalShow && !isInStandalone()) {
      setStep(0);
      setShow(true);
    }
  }, [externalShow]);

  // Auto-show on first visit (non-iOS gets native prompt via deferred; iOS gets hint)
  useEffect(() => {
    if (isInStandalone()) return;
    const dismissed = localStorage.getItem("gsm_install_dismissed");
    if (dismissed && Date.now() - parseInt(dismissed) < 7 * 86400000) return;
    if (!isIOS()) return; // Android handled by deferred prompt capture above
    const t = setTimeout(() => setShow(true), 4000);
    return () => clearTimeout(t);
  }, []);

  const dismiss = () => {
    localStorage.setItem("gsm_install_dismissed", String(Date.now()));
    setShow(false);
    onExternalClose?.();
  };

  const installAndroid = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === "accepted") localStorage.setItem("gsm_install_dismissed", "1");
      setDeferredPrompt(null);
    }
    setShow(false);
    onExternalClose?.();
  };

  if (!show) return null;

  const es = lang === "es";

  if (isIOS()) {
    const steps = es
      ? ["Toca el botón de compartir", "Botón de compartir (📤) en la barra inferior de Safari", "Toca «Agregar a pantalla de inicio»", "Toca «Agregar» — aparecerá el ícono en tu pantalla"]
      : ["Tap the Share button", "The share button (📤) is in Safari's bottom toolbar", "Tap 'Add to Home Screen'", "Tap 'Add' — the icon appears on your home screen"];
    return (
      <div style={{ position:"fixed", bottom:0, left:0, right:0, zIndex:500, padding:"0 12px 12px", pointerEvents:"none" }}>
        <div style={{ background:"rgba(15,25,36,.97)", border:"1px solid rgba(59,130,246,.4)", borderRadius:18, padding:"18px 18px 14px", boxShadow:"0 -8px 40px rgba(0,0,0,.6)", pointerEvents:"all", maxWidth:480, margin:"0 auto" }}>
          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", marginBottom:14 }}>
            <div>
              <div style={{ fontFamily:"'Barlow Condensed'", fontSize:18, fontWeight:800, color:"var(--sky2)" }}>
                {es ? "📲 Guarda la App en tu Teléfono" : "📲 Save the App to Your Phone"}
              </div>
              <div style={{ fontSize:12, color:"var(--silver)", marginTop:3 }}>
                {es ? "Ábrela como una app real — sin buscar el link" : "Open it like a real app — no searching for the link"}
              </div>
            </div>
            <button onClick={dismiss} style={{ background:"none", border:"none", color:"var(--slate)", cursor:"pointer", fontSize:22, lineHeight:1, padding:"0 4px" }}>✕</button>
          </div>

          {/* Step indicator */}
          <div style={{ display:"flex", gap:6, marginBottom:14 }}>
            {steps.map((_, i) => (
              <div key={i} style={{ flex:1, height:4, borderRadius:2, background: i <= step ? "var(--sky)" : "rgba(255,255,255,.12)", transition:".2s" }} />
            ))}
          </div>

          <div style={{ padding:"12px 14px", background:"rgba(59,130,246,.08)", borderRadius:12, border:"1px solid rgba(59,130,246,.2)", marginBottom:14 }}>
            <div style={{ fontSize:13, fontWeight:600, color:"var(--white)" }}>
              {es ? `Paso ${step + 1}:` : `Step ${step + 1}:`} {steps[step]}
            </div>
            {step === 0 && <div style={{ marginTop:8, textAlign:"center", fontSize:32 }}>📤</div>}
            {step === 1 && <div style={{ marginTop:8, fontSize:12, color:"var(--silver)" }}>{es ? "En la parte de abajo de Safari, no en la barra de dirección." : "In the bottom bar of Safari — NOT the address bar at the top."}</div>}
            {step === 2 && <div style={{ marginTop:8, textAlign:"center", fontSize:28 }}>🏠+</div>}
            {step === 3 && <div style={{ marginTop:8, fontSize:12, color:"var(--green)", fontWeight:600 }}>{es ? "✓ ¡Listo! Ya tienes la app en tu pantalla de inicio." : "✓ Done! The GSM Field app is on your home screen."}</div>}
          </div>

          <div style={{ display:"flex", gap:8 }}>
            {step > 0 && <button className="btn btn-s btn-sm" onClick={() => setStep(s => s - 1)}>{es ? "← Atrás" : "← Back"}</button>}
            {step < steps.length - 1
              ? <button className="btn btn-p btn-sm" style={{ flex:1, justifyContent:"center" }} onClick={() => setStep(s => s + 1)}>{es ? "Siguiente →" : "Next Step →"}</button>
              : <button className="btn btn-g btn-sm" style={{ flex:1, justifyContent:"center" }} onClick={dismiss}>{es ? "✓ Listo" : "✓ Done"}</button>}
            <button className="btn btn-s btn-sm" onClick={dismiss}>{es ? "Ahora no" : "Not now"}</button>
          </div>
        </div>
      </div>
    );
  }

  // Android / Chrome
  return (
    <div style={{ position:"fixed", bottom:0, left:0, right:0, zIndex:500, padding:"0 12px 12px" }}>
      <div style={{ background:"rgba(15,25,36,.97)", border:"1px solid rgba(59,130,246,.4)", borderRadius:18, padding:"16px 18px", boxShadow:"0 -8px 40px rgba(0,0,0,.6)", maxWidth:480, margin:"0 auto", display:"flex", alignItems:"center", gap:14 }}>
        <img src="/icon-admin.png" alt="GSM" style={{ width:52, height:52, objectFit:"contain", flexShrink:0 }} />
        <div style={{ flex:1 }}>
          <div style={{ fontFamily:"'Barlow Condensed'", fontSize:17, fontWeight:800, color:"var(--white)" }}>
            {es ? "Agregar app a tu teléfono" : "Add App to Your Phone"}
          </div>
          <div style={{ fontSize:12, color:"var(--silver)", marginTop:2 }}>
            {es ? "Abre rápido sin buscar el link" : "Open instantly — no link needed"}
          </div>
        </div>
        <div style={{ display:"flex", gap:8, flexShrink:0 }}>
          {deferredPrompt
            ? <button className="btn btn-p btn-sm" onClick={installAndroid}>{es ? "Instalar" : "Install"}</button>
            : <button className="btn btn-p btn-sm" onClick={() => { alert(es ? "En Chrome: toca los 3 puntos (⋮) → 'Agregar a pantalla de inicio'" : "In Chrome: tap the 3-dot menu (⋮) → 'Add to Home Screen'"); dismiss(); }}>{es ? "¿Cómo?" : "How?"}</button>}
          <button className="btn btn-s btn-sm" onClick={dismiss}>{es ? "No" : "Skip"}</button>
        </div>
      </div>
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════════
export default function App() {
  restoreSession();
  // Restore session — ?login=1 forces fresh login (crew invite links use this)
  const [user, setUser] = useState(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get("login") === "1") {
        localStorage.removeItem("gsm_session");
        localStorage.removeItem("gsm_quick");
        // Strip ?login=1 from the address bar now — otherwise "Add to Home Screen"
        // saves this exact URL, and every future tap of that icon wipes the
        // session and forces a fresh login instead of staying signed in.
        params.delete("login");
        const clean = window.location.pathname + (params.toString() ? `?${params}` : "");
        window.history.replaceState(null, "", clean);
        return null;
      }
      return JSON.parse(localStorage.getItem("gsm_session") || "null");
    } catch { return null; }
  });
  const [sessionChecked, setSessionChecked] = useState(false);
  const [lang, setLang] = useState(() => localStorage.getItem("gsm_lang") || "en");
  const [theme, setTheme] = useState(() => localStorage.getItem("gsm_theme") || "dark");
  const [online, setOnline] = useState(navigator.onLine);
  const [tab, setTab] = useState("dash");
  const [showInstall, setShowInstall] = useState(false);
  const [logoutGateTasks, setLogoutGateTasks] = useState(null); // tasks to resolve before logout is allowed
  const [logoutGateJobId, setLogoutGateJobId] = useState(null); // the one job they were on today, if unambiguous -- ties the off-list note to it automatically
  const toggleTheme = () => setTheme(t => { const n = t === "dark" ? "light" : "dark"; localStorage.setItem("gsm_theme", n); return n; });
  const [menuOpen, setMenuOpen] = useState(false);
  const [jobs, setJobs] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [receipts, setReceipts] = useState([]);
  const [logs, setLogs] = useState([]);
  const [photos, setPhotos] = useState([]);
  const [mats, setMats] = useState([]);
  const [revoked, setRevoked] = useState(false);
  const [loading, setLoading] = useState(false);
  const [settings, setSettings] = useState(() => JSON.parse(localStorage.getItem("gsm_set") || "{}"));
  const [users, setUsers] = useState([]);
  const [dispatches, setDispatches] = useState([]);
  const [signoffs, setSignoffs] = useState([]);
  const [officeCount, setOfficeCount] = useState(0);
  const t = T[lang];


  const login = (u) => {
    localStorage.setItem("gsm_session", JSON.stringify(u));
    localStorage.setItem("gsm_quick", JSON.stringify({ id: u.id, name: u.name, role: u.role, email: u.email }));
    setUser(u);
    setSessionChecked(true);
  };
  const logout = (clearQuick = false) => {
    localStorage.removeItem("gsm_session");
    if (clearQuick) localStorage.removeItem("gsm_quick");
    setSession(null, null);
    if (_tokenRefreshTimer) clearTimeout(_tokenRefreshTimer);
    setUser(null); setRevoked(false);
  };

  // Validate cached session on every load — if no auth token, force fresh login
  useEffect(() => {
    if (!user) { setSessionChecked(true); return; }
    if (!_authToken) {
      localStorage.removeItem("gsm_session");
      setUser(null); setSessionChecked(true); return;
    }
    sbGet("field_profiles", `id=eq.${user.id}&select=id,role,active,name,email,is_supervisor`)
      .then(rows => {
        const match = rows?.[0];
        if (!match || match.active === false) {
          // Account gone or deactivated — clear session
          localStorage.removeItem("gsm_session");
          setUser(null);
        } else if (match.role !== user.role || Boolean(match.is_supervisor) !== Boolean(user.isSupervisor)) {
          // Role/permissions changed in DB — update session to reflect them
          const updated = { ...user, role: match.role, isSupervisor: match.is_supervisor === true };
          localStorage.setItem("gsm_session", JSON.stringify(updated));
          setUser(updated);
        }
        setSessionChecked(true);
      })
      .catch(() => setSessionChecked(true)); // offline — trust cached session
  }, []);
  useEffect(() => { localStorage.setItem("gsm_lang", lang); }, [lang]);

  // ── LOAD ALL DATA FROM SUPABASE ───────────────────────────────────
  useEffect(() => {
    if (!user) return;
    const load = async () => {
      setLoading(true);
      try {
        // allSettled + one retry per table: with Promise.all, a single slow
        // table (receipts carry embedded photos) timing out blanked the
        // whole app -- no crew, tasks, or calendar. Now each table loads on
        // its own and a failure is shown instead of silently emptying.
        const specs = [
          ["field_profiles", "order=created_at"], ["field_jobs", "order=created_at"],
          ["field_tasks", "order=created_at"], ["field_logs", "order=created_at.desc"],
          ["field_photos", "order=created_at.desc"], ["field_receipts", "order=created_at.desc"],
          ["field_material_requests", "order=created_at.desc"], ["field_dispatch", "order=date.desc"],
          ["field_signoffs", "select=id,task_id,job_id,signed_name,created_at&order=created_at.desc"],
        ];
        const loadOne = ([tbl, q]) => sbGet(tbl, q).catch(() => sbGet(tbl, q));
        const settled = await Promise.allSettled(specs.map(loadOne));
        const failedTables = specs.filter((_, i) => settled[i].status === "rejected").map(([tbl]) => tbl.replace("field_", ""));
        if (failedTables.length) { console.error("Load failed:", failedTables); setTimeout(() => alert(`Could not load: ${failedTables.join(", ")}. Pull down / reopen the app to retry.`), 0); }
        const [dbUsers, dbJobs, dbTasks, dbLogs, dbPhotos, dbReceipts, dbMats, dbDispatch, dbSignoffs] = settled.map(r => r.status === "fulfilled" ? r.value : null);
        if (dbSignoffs) setSignoffs(dbSignoffs.map(fromSignoff));
        if (dbUsers)    setUsers(dbUsers.map(fromProfile));
        if (dbJobs)     setJobs(dbJobs.map(fromJob));
        if (dbTasks)    setTasks(dbTasks.map(fromTask));
        if (dbLogs)     setLogs(dbLogs.map(fromLog));
        if (dbPhotos)   { const _ph = dbPhotos.map(fromPhoto); setPhotos(_ph); upgradeRowsSigned(_ph, setPhotos); }
        if (dbReceipts) { const _rc = dbReceipts.map(fromReceipt); setReceipts(_rc); upgradeRowsSigned(_rc, setReceipts); }
        if (dbMats)     setMats(dbMats.map(fromMat));
        if (dbDispatch) setDispatches(dbDispatch.map(fromDispatch));
        if (navigator.onLine) flushQueue();
        if (user.role === "admin" && navigator.onLine) migrateInlineMedia(dbPhotos, dbReceipts);
      } catch (e) { console.error("Load:", e); }
      setLoading(false);
    };
    load();
  }, [user?.id]);

  // LIVE SYNC: row events replace 30-second full-table polling.
  useEffect(() => {
    if (!user) return;
    const merge = (setter, convert, payload) => setter(previous => {
      const id = payload.old?.id || payload.new?.id;
      if (payload.eventType === "DELETE") return previous.filter(item => item.id !== id);
      const item = convert(payload.new);
      const index = previous.findIndex(existing => existing.id === item.id);
      if (index < 0) return [...previous, item];
      const next = previous.slice();
      next[index] = item;
      return next;
    });
    const channel = realtime.channel("field-live-" + user.id)
      .on("postgres_changes", { event:"*", schema:"public", table:"field_tasks" }, payload => merge(setTasks, fromTask, payload))
      .on("postgres_changes", { event:"*", schema:"public", table:"field_logs" }, payload => merge(setLogs, fromLog, payload))
      .on("postgres_changes", { event:"*", schema:"public", table:"field_photos" }, payload => merge(setPhotos, fromPhoto, payload))
      .on("postgres_changes", { event:"*", schema:"public", table:"field_receipts" }, payload => merge(setReceipts, fromReceipt, payload))
      .on("postgres_changes", { event:"*", schema:"public", table:"field_material_requests" }, payload => merge(setMats, fromMat, payload))
      .on("postgres_changes", { event:"*", schema:"public", table:"field_dispatch" }, payload => merge(setDispatches, fromDispatch, payload))
      .subscribe();

    // Low-frequency recovery catches a missed websocket event without an IO storm.
    const safetySync = async () => {
      if (!navigator.onLine || document.visibilityState !== "visible") return;
      try {
        const [dbTasks, dbLogs, dbPhotos, dbReceipts, dbMats, dbDispatch] = await Promise.all([
          sbGet("field_tasks", "order=created_at"),
          sbGet("field_logs", "order=created_at.desc"),
          sbGet("field_photos", "order=created_at.desc"),
          sbGet("field_receipts", "order=created_at.desc"),
          sbGet("field_material_requests", "order=created_at.desc"),
          sbGet("field_dispatch", "order=date.desc"),
        ]);
        if (dbTasks) setTasks(dbTasks.map(fromTask));
        if (dbLogs) setLogs(dbLogs.map(fromLog));
        if (dbPhotos) { const _ph = dbPhotos.map(fromPhoto); setPhotos(_ph); upgradeRowsSigned(_ph, setPhotos); }
        if (dbReceipts) { const _rc = dbReceipts.map(fromReceipt); setReceipts(_rc); upgradeRowsSigned(_rc, setReceipts); }
        if (dbMats) setMats(dbMats.map(fromMat));
        if (dbDispatch) setDispatches(dbDispatch.map(fromDispatch));
      } catch {}
    };
    const interval = setInterval(safetySync, 600000);
    return () => { clearInterval(interval); realtime.removeChannel(channel); };
  }, [user?.id]);

  // CREW MUTATIONS
  // Every profile save is confirmed by the database. These used to swallow
  // errors (catch {}), so an edit looked saved on screen but was rejected
  // (e.g. crew emails changed 12/4 never reached Supabase). An RLS-blocked
  // PATCH returns 200 with zero rows, so count the rows too. On failure:
  // reload the real row and tell the office.
  const patchProfile = async (id, dbPatch, what = "change") => {
    try {
      const rows = await sbFetch(`field_profiles?id=eq.${encodeURIComponent(id)}&select=id`, { method: "PATCH", body: JSON.stringify(dbPatch) });
      if (!Array.isArray(rows) || !rows.length) throw Object.assign(new Error("not allowed for this login"), { status: 403 });
      return true;
    } catch (e) {
      const raw = String(e.message || "");
      const why = /field_profiles_email_key|duplicate key/.test(raw) ? "that email is already used by another profile"
        : /permission denied|42501|not allowed/i.test(raw) || e.status === 403 ? "your login is not allowed to change this"
        : !e.status ? "no connection" : raw.slice(0, 160);
      try {
        const [row] = await sbGet("field_profiles", `id=eq.${encodeURIComponent(id)}&select=${PROFILE_COLS},is_1099,is_supervisor`);
        if (row) setUsers(u => u.map(x => x.id === id ? { ...x, ...fromProfile(row) } : x));
      } catch {}
      alert(`NOT SAVED — could not save ${what}: ${why}. The screen now shows what is really saved. / NO SE GUARDÓ.`);
      return false;
    }
  };
  const setActive = async (id, active) => {
    setUsers(u => u.map(x => x.id === id ? { ...x, active } : x));
    await patchProfile(id, { active }, active ? "reactivate" : "deactivate");
  };
  const archiveCrew = async (id) => {
    setUsers(u => u.map(x => x.id === id ? { ...x, active: false, archived: true } : x));
    await patchProfile(id, { active: false, archived: true }, "archive");
  };
  const unarchiveCrew = async (id) => {
    setUsers(u => u.map(x => x.id === id ? { ...x, active: true, archived: false } : x));
    await patchProfile(id, { active: true, archived: false }, "unarchive");
  };
  const setIs1099 = async (id, val) => {
    setUsers(u => u.map(x => x.id === id ? { ...x, is1099: val } : x));
    await patchProfile(id, { is_1099: val }, "1099 status");
  };
  // Supervisor is a permission FLAG a crew profile carries, not a separate
  // role -- any number of crew can hold it, alongside admin (which already
  // gets every supervisor-tier feature automatically, being the full
  // dashboard). canSupervise (defined where `user` is read) is what actual
  // feature gates check, never m.role directly.
  const setIsSupervisor = async (id, val) => {
    setUsers(u => u.map(x => x.id === id ? { ...x, isSupervisor: val } : x));
    await patchProfile(id, { is_supervisor: val }, "supervisor status");
  };

  const deletePhoto = async (id) => {
    const photo = photos.find(p => p.id === id);
    setPhotos(p => p.filter(x => x.id !== id));
    try { await sbDelete("field_photos", id); } catch {}
    if (photo?.storagePath) { try { await deleteFromStorage(photo.storagePath); } catch {} }
  };
  const deleteReceipt = async (id) => {
    setReceipts(p => p.filter(x => x.id !== id));
    try { await sbDelete("field_receipts", id); } catch {}
  };
  const deleteLog = async (id) => {
    setLogs(p => p.filter(x => x.id !== id));
    try { await sbDelete("field_logs", id); } catch {}
  };
  const reassignPhoto = async (id, patch) => {
    setPhotos(p => p.map(x => x.id === id ? { ...x, ...patch } : x));
    const dbPatch = {};
    if (patch.jobId  !== undefined) dbPatch.job_id  = patch.jobId;
    if (patch.taskId !== undefined) dbPatch.task_id = patch.taskId;
    try { await sbFetch(`field_photos?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(dbPatch), prefer: "return=minimal" }); } catch {}
  };
  const reassignReceipt = async (id, patch) => {
    setReceipts(p => p.map(x => x.id === id ? { ...x, ...patch } : x));
    const dbPatch = {};
    if (patch.jobId    !== undefined) dbPatch.job_id   = patch.jobId;
    if (patch.taskId   !== undefined) dbPatch.task_id  = patch.taskId;
    if (patch.category !== undefined) dbPatch.category = patch.category;
    try { await sbFetch(`field_receipts?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(dbPatch), prefer: "return=minimal" }); } catch {}
  };
  // Full receipt edit (vendor/amount/note/paidBy/job-or-category/photo).
  // newPhoto: undefined = leave photo as-is, null = remove photo, dataUrl string = replace photo.
  const editReceipt = async (id, patch, newPhoto) => {
    const existing = receipts.find(x => x.id === id);
    let storagePath = existing?.storagePath || null;
    let dataUrlOut = existing?.dataUrl || null;
    if (newPhoto !== undefined) {
      if (existing?.storagePath) { try { await deleteFromStorage(existing.storagePath); } catch {} }
      if (newPhoto === null) { storagePath = null; dataUrlOut = null; }
      else {
        try {
          storagePath = await uploadToStorage(newPhoto, `${existing?.crewId || id}/${id}-${Date.now()}.jpg`, existing?.jobId, "receipt");
          dataUrlOut = mediaUrl(storagePath);
        } catch { storagePath = null; dataUrlOut = newPhoto; }
      }
    }
    const reimbChanged = existing && patch.paidBy !== undefined && patch.paidBy !== existing.paidBy;
    // paid_by / reimbursement_status are locked for direct field-app writes
    // (2026-09-23 lockdown) -- send them through the office route.
    if (reimbChanged) {
      try { await officeAction("receipt_patch", { receipt_id: id, patch: { paid_by: patch.paidBy, reimbursement_status: patch.paidBy === "crew" ? "pending" : "na" } }); }
      catch (e) { alert("Could not change who paid: " + e.message); return; }
    }
    const merged = { ...patch };
    if (newPhoto !== undefined) { merged.storagePath = storagePath; merged.dataUrl = dataUrlOut; }
    if (reimbChanged) merged.reimbursementStatus = patch.paidBy === "crew" ? "pending" : "na";
    setReceipts(p => p.map(x => x.id === id ? { ...x, ...merged } : x));
    const dbPatch = {};
    if (patch.store    !== undefined) dbPatch.store    = patch.store;
    if (patch.amount   !== undefined) dbPatch.amount   = parseFloat(patch.amount) || 0;
    if (patch.note     !== undefined) dbPatch.note     = patch.note;
    if (patch.paymentMethod !== undefined) dbPatch.payment_method = patch.paymentMethod || null;
    if (patch.category !== undefined) dbPatch.category = patch.category;
    if (patch.jobId    !== undefined) dbPatch.job_id   = patch.jobId;
    if (patch.taskId   !== undefined) dbPatch.task_id  = patch.taskId;
    if (newPhoto !== undefined) { dbPatch.storage_path = storagePath; dbPatch.data_url = dataUrlOut; }
    if (!Object.keys(dbPatch).length) return;
    try { await sbFetch(`field_receipts?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(dbPatch), prefer: "return=minimal" }); }
    catch (e) { alert("Receipt changes did not save: " + e.message); }
  };
  const upsertDispatch = async (entry, opts = {}) => {
    const id = "d_" + entry.crewId + "_" + entry.date;
    const row = { id, crew_id: entry.crewId, date: entry.date, job_ids: entry.jobIds, custom_stops: entry.customStops, created_by: user.id };
    const isNew = !dispatches.some(d => d.crewId === entry.crewId && d.date === entry.date);
    setDispatches(p => [...p.filter(d => !(d.crewId === entry.crewId && d.date === entry.date)), { id, ...entry, createdBy: user.id }]);
    try { await sbFetch(`field_dispatch?id=eq.${id}`, { method: "DELETE", prefer: "return=minimal" }); } catch {}
    try { await sbPost("field_dispatch", row); } catch {}
    // Notify crew member when dispatch is first set (not every toggle)
    if (!opts.silent && isNew && (entry.jobIds.length > 0 || entry.customStops.length > 0)) {
      const member = users.find(u => u.id === entry.crewId);
      const appUrl = settings?.appUrl || window.location.origin;
      const stopCount = entry.jobIds.length + entry.customStops.length;
      const msg = `📍 New dispatch for ${entry.date}: you have ${stopCount} stop${stopCount !== 1 ? "s" : ""} assigned. Open your app to see where to go. ${appUrl}/?tab=tasks`;
      if (member?.phone) {
        fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: member.phone, body: msg }) }).catch(() => {});
      }
      sendPush([entry.crewId], "📍 New Dispatch", `You have ${stopCount} stop${stopCount !== 1 ? "s" : ""} for ${entry.date}. Tap to see where to go.`, "/?tab=tasks");
    }
  };
  const deleteDispatch = async (id) => {
    setDispatches(p => p.filter(d => d.id !== id));
    try { await sbDelete("field_dispatch", id); } catch {}
  };
  const addUser = async (member) => {
    const id = "u" + Date.now();
    const email = member.email?.trim() || `crew_${id}@gsm.local`;
    const role = member.role || "crew";
    const row = { id, name: member.name, role, email, phone: member.phone || "", pin: member.pin, active: true, is_supervisor: member.isSupervisor === true };
    setUsers(u => [...u, { ...row, isSupervisor: row.is_supervisor }]);
    try { await sbPost("field_profiles", row); } catch { enqueue({ table: "field_profiles", payload: row }); }
    // Supabase trigger auto-creates auth.users entry on field_profiles INSERT
  };
  const updateUser = async (id, patch) => {
    setUsers(u => u.map(x => x.id === id ? { ...x, ...patch } : x));
    const dbPatch = {};
    if (patch.name)  dbPatch.name  = patch.name;
    if (patch.email) dbPatch.email = patch.email;
    if (patch.phone) dbPatch.phone = patch.phone;
    if (patch.pin)   dbPatch.pin   = patch.pin;
    if (patch.role)  dbPatch.role  = patch.role;
    if (patch.isSupervisor !== undefined) dbPatch.is_supervisor = patch.isSupervisor;
    if (!Object.keys(dbPatch).length) return true;
    return patchProfile(id, dbPatch, "profile");
  };
  const removeUser = async (id) => {
    setUsers(u => u.filter(x => x.id !== id));
    try { await sbDelete("field_profiles", id); }
    catch (e) {
      try { const [row] = await sbGet("field_profiles", `id=eq.${encodeURIComponent(id)}&select=${PROFILE_COLS},is_1099,is_supervisor`); if (row) setUsers(u => [...u, fromProfile(row)]); } catch {}
      alert(`NOT REMOVED — the database refused: ${String(e.message || "no connection").slice(0, 160)} / NO SE ELIMINÓ.`);
    }
  };

  // ── REVOCATION CHECK ──────────────────────────────────────────────
  useEffect(() => {
    if (!user) return;
    const check = async () => {
      try {
        const rows = await sbGet("field_profiles", `id=eq.${user.id}&select=active`);
        if (rows?.[0]?.active === false) setRevoked(true);
      } catch {}
    };
    check();
    const iv = setInterval(check, 300000); // 5 min — revocation doesn't need 15s polling
    window.addEventListener("focus", check); // still checks on tab focus
    return () => { clearInterval(iv); window.removeEventListener("focus", check); };
  }, [user?.id]);

  useEffect(() => {
    const on = () => { setOnline(true); flushQueue(); };
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);

  const currentProfile = users.find(member => member.id === user?.id);
  const currentCanSupervise = user?.role === "admin" || currentProfile?.isSupervisor === true || user?.isSupervisor === true;

  // Deep links route the signed-in person to the right tab.
  // Every phone registers for push; office-message pushes target only admins/superintendents.
  useEffect(() => {
    if (!user) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("log") === "1") setTab("log");
    if (params.get("clockin") === "1") setTab("tasks");
    const tabParam = params.get("tab");
    if (tabParam) setTab(tabParam);
    registerPush(user.id);
  }, [user]);

  // Persistent office-message badge in the field app header.
  useEffect(() => {
    if (!user || !currentCanSupervise) { setOfficeCount(0); return; }
    let stopped = false;
    const load = async () => {
      if (document.hidden || !_authToken) return;
      try {
        const data = await officeMessageRequest();
        if (!stopped) setOfficeCount(data.messages?.length || 0);
      } catch {}
    };
    load();
    const timer = setInterval(load, 15000);
    document.addEventListener("visibilitychange", load);
    return () => { stopped = true; clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [user?.id, currentCanSupervise]);

  const saveSettings = async (s) => {
    setSettings(s);
    localStorage.setItem("gsm_set", JSON.stringify(s));
    try {
      await sbFetch("field_integration_settings?id=eq.1", {
        method: "PATCH",
        body: JSON.stringify({ gt_key: s.gtKey || null, app_url: s.appUrl || null, reminder_time: s.reminder || null, admin_phone: s.adminPhone || null, crew_photo_sharing: s.crewPhotoSharing === true }),
        prefer: "return=minimal",
      });
    } catch {}
  };

  // Load settings from Supabase on startup (overrides stale localStorage)
  useEffect(() => {
    sbGet("field_integration_settings", "id=eq.1").then(rows => {
      const r = rows?.[0];
      if (!r) return;
      const merged = {
        ...JSON.parse(localStorage.getItem("gsm_set") || "{}"),
        gtKey: r.gt_key || "",
        appUrl: r.app_url || "",
        reminder: r.reminder_time || "17:00",
        adminPhone: r.admin_phone || "",
        crewPhotoSharing: r.crew_photo_sharing === true,
      };
      setSettings(merged);
      localStorage.setItem("gsm_set", JSON.stringify(merged));
    }).catch(() => {});
  }, []);

  // QR clock-in intercept — ?job=X&checkin=1 always takes priority
  const _qrp = new URLSearchParams(window.location.search);
  if (_qrp.get("checkin") === "1" && _qrp.get("job")) {
    return <QRClockIn jobId={_qrp.get("job")} theme={theme} loggedInUser={user} />;
  }

  // Wait for session validation before rendering anything
  if (!sessionChecked) return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--steel)" }}>
      <style>{CSS}</style>
      <div className="spin" style={{ width: 36, height: 36 }} />
    </div>
  );

  if (!user) {
    const quickUser = (() => { try { return JSON.parse(localStorage.getItem("gsm_quick") || "null"); } catch { return null; } })();
    if (quickUser) return <QuickPIN quick={quickUser} onLogin={login} onSwitch={() => { localStorage.removeItem("gsm_quick"); window.location.reload(); }} theme={theme} lang={lang} />;
    return <Login onLogin={login} t={t} lang={lang} setLang={setLang} theme={theme} toggleTheme={toggleTheme} />;
  }

  if (revoked) return <LockedOut user={user} lang={lang} onAck={logout} />;

  if (loading) return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--steel)" }}>
      <style>{CSS}</style>
      <div style={{ textAlign: "center" }}><div className="spin" style={{ width: 36, height: 36, margin: "0 auto 16px" }} />
        <p style={{ color: "var(--silver)", fontSize: 13 }}>Loading...</p></div>
    </div>
  );

  // ── Logout task reminder — surfaces today's unlogged assigned tasks ──
  // Fixes crew constantly forgetting to log work: on logout we check the
  // job site(s) they clocked into today for any assigned pending task with
  // no "worked on" or "completed" entry yet, and prompt for them. Opt-in
  // per task — nothing is assumed about tasks they don't tap — but they
  // must account for at least one thing (a tagged task or an off-list
  // note) before Continue unlocks.
  // Every crew workday must be accounted for, not just days with a formal
  // job check-in -- a small errand or an emergency call-out is still a day
  // of work. Gate only skips once there's genuinely nothing left to
  // account for: no unresolved pending task AND at least one general
  // (task-less) note already logged today. First logout attempt of a
  // no-checkin day still forces the gate, since hasGeneralLogToday starts
  // false -- the off-list note becomes the only way through, same as
  // LogoutTaskGate already handles an empty task list.
  const requestLogout = async () => {
    if (user.role !== "crew") { logout(); return; }
    try {
      const todayD = localDate();
      const checkins = await sbGet("field_checkins", `crew_id=eq.${user.id}&work_date=eq.${todayD}`);
      const todayJobIds = new Set((checkins || []).map(c => c.job_id));
      const already = new Set(
        logs.filter(l => l.crewId === user.id && l.date === todayD &&
          (l.en?.startsWith(`${T.en.workedOnTask}:`) || l.en?.startsWith(`${T.en.completedTask}:`)))
          .map(l => l.taskId)
      );
      const pend = tasks.filter(tk =>
        tk.status === "pending" && !tk.recurring && todayJobIds.has(tk.jobId) &&
        (Array.isArray(tk.assignedTo) ? tk.assignedTo.includes(user.id) : tk.assignedTo === user.id) &&
        !already.has(tk.id)
      );
      const hasGeneralLogToday = logs.some(l => l.crewId === user.id && l.date === todayD && !l.taskId && !isSuggestion(l));
      if (pend.length === 0 && hasGeneralLogToday) { logout(); return; }
      // Only auto-tie the off-list note to a job when it's unambiguous --
      // exactly one job checked into today. Multiple jobs or none at all
      // leaves it job-less, which is exactly the case office needs to see
      // and classify (see logOtherWorkGeneral below).
      setLogoutGateJobId(todayJobIds.size === 1 ? [...todayJobIds][0] : null);
      setLogoutGateTasks(pend);
    } catch { logout(); } // offline/error — never trap someone from logging out
  };

  const resolveTaskComplete = async (task) => {
    if (task.photoRequired && !photos.some(p => p.taskId === task.id)) return false;
    const todayD = localDate();
    const patch = { status: "done", completed_at: new Date().toISOString() };
    if (!await saveTaskStatus(task.id, patch)) return "unsaved";
    setTasks(p => p.map(tk => tk.id === task.id ? { ...tk, status: "done", completedAt: patch.completed_at } : tk));
    const logId = "l" + Date.now();
    const enText = `${T.en.completedTask}: ${task.title}`;
    const esText = `${T.es.completedTask}: ${task.titleEs || task.title}`;
    const weather = await getTodaysWeather(jobs.find(j => j.id === task.jobId));
    const log = { id: logId, en: enText, es: esText, weather, taskId: task.id, jobId: task.jobId, crewId: user.id, date: todayD };
    setLogs(p => [...p, log]);
    const row = { id: logId, text_en: enText, text_es: esText, weather, task_id: task.id, job_id: task.jobId, crew_id: user.id, log_date: todayD };
    try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
    const job = jobs.find(j => j.id === task.jobId);
    return true;
  };

  const resolveTaskWorkedOn = async (task) => {
    const todayD = localDate();
    const logId = "l" + Date.now();
    const enText = `${T.en.workedOnTask}: ${task.title}`;
    const esText = `${T.es.workedOnTask}: ${task.titleEs || task.title}`;
    const weather = await getTodaysWeather(jobs.find(j => j.id === task.jobId));
    const log = { id: logId, en: enText, es: esText, weather, taskId: task.id, jobId: task.jobId, crewId: user.id, date: todayD };
    setLogs(p => [...p, log]);
    const row = { id: logId, text_en: enText, text_es: esText, weather, task_id: task.id, job_id: task.jobId, crew_id: user.id, log_date: todayD };
    try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
  };

  // Off-list work — save the raw text immediately (never lose it to a
  // slow/failed translate call), then backfill both language columns via
  // Google Translate. Don't infer which language they typed — translate
  // to both en and es independently so it's right either way.
  // jobId ties this to whatever single job they were on today (set by
  // requestLogout when unambiguous). When there's no job -- an emergency
  // call-out, a small errand, anything outside the normal check-in flow --
  // job_id stays null and resolved stays false on purpose: that's exactly
  // what the office-side classification queue in app.gsmastersinc.com
  // (field-app.html) reads to find entries that still need a job assigned
  // and a pay decision made. Never invent a job or silently drop it.
  const logOtherWorkGeneral = async (text, jobId = null) => {
    const todayD = localDate();
    const logId = "l" + Date.now();
    const weather = await getTodaysWeather(jobs.find(j => j.id === jobId));
    const log = { id: logId, en: text, es: text, weather, taskId: null, jobId, crewId: user.id, date: todayD, resolved: Boolean(jobId) };
    setLogs(p => [...p, log]);
    const row = { id: logId, text_en: text, text_es: text, weather, task_id: null, job_id: jobId, crew_id: user.id, log_date: todayD, resolved: Boolean(jobId) };
    try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); return; }
    if (settings?.gtKey) {
      try {
        const [en, es] = await Promise.all([
          translateText(text, "en", settings.gtKey),
          translateText(text, "es", settings.gtKey),
        ]);
        setLogs(p => p.map(l => l.id === logId ? { ...l, en, es } : l));
        try { await sbPatch("field_logs", logId, { text_en: en, text_es: es }); } catch {}
      } catch {}
    }
  };

  // Admin always gets every supervisor-tier feature (full dashboard already
  // shows everything) -- canSupervise is the one flag any actual
  // supervisor-only UI in <Crew> should check, never user.role directly.
  const canSupervise = currentCanSupervise;
  const shared = { user, canSupervise, lang, t, jobs, setJobs, tasks, setTasks, receipts, setReceipts,
                   logs, setLogs, photos, setPhotos, mats, setMats, settings, saveSettings, users,
                   online, setActive, setIs1099, setIsSupervisor, addUser, updateUser, removeUser, archiveCrew, unarchiveCrew,
                   dispatches, setDispatches, upsertDispatch, deleteDispatch, signoffs, setSignoffs,
                   deletePhoto, deleteReceipt, deleteLog, reassignPhoto, reassignReceipt, editReceipt,
                   officeCount, setOfficeCount };

  return (
    <div className={`app${theme === "light" ? " light" : ""}`}>
      <style>{CSS}</style>
      {/* "Is this you?" when someone signs in as this person on a new phone */}
      <PromptWatcher token={_authToken} userKey={user?.id} lang={lang} sbFetch={sbFetch} />
      <TopBar user={user} onLogout={requestLogout} t={t} lang={lang} setLang={setLang} online={online}
        theme={theme} toggleTheme={toggleTheme}
        showMenu={user.role === "admin"} menuOpen={menuOpen} setMenuOpen={setMenuOpen}
        canSupervise={canSupervise} officeCount={officeCount} onMessages={() => setTab("messages")}
        onInstall={() => setShowInstall(true)} />
      {user.role === "admin"
        ? <Admin {...shared} tab={tab} setTab={setTab} menuOpen={menuOpen} setMenuOpen={setMenuOpen} theme={theme} toggleTheme={toggleTheme} />
        : <Crew {...shared} tab={tab} setTab={setTab} />}
      <InstallPrompt lang={lang} externalShow={showInstall} onExternalClose={() => setShowInstall(false)} />
      {logoutGateTasks && (
        <LogoutTaskGate tasks={logoutGateTasks} jobs={jobs} lang={lang} t={t}
          onComplete={resolveTaskComplete} onWorkedOn={resolveTaskWorkedOn} onLogOther={text => logOtherWorkGeneral(text, logoutGateJobId)}
          onDone={() => { setLogoutGateTasks(null); setLogoutGateJobId(null); logout(); }} />
      )}
    </div>
  );
}

// ─── TASK CHECK PROMPT ────────────────────────────────────────────────
// Reminds crew to log today's tasks before they check out / log out.
// Opt-in per task — only tag the ones actually worked on or finished,
// never a forced claim on a task nobody touched. But Continue needs at
// least ONE thing logged (a tagged task, or a typed off-list note) —
// someone who was on site did something, and that's what stops the
// "everyone forgets to log" problem without lying about which task.
function LogoutTaskGate({ tasks, jobs, lang, t, onComplete, onWorkedOn, onLogOther, onDone, requireNote = false, onCancel }) {
  const [resolved, setResolved] = useState({}); // { [taskId]: 'done' | 'worked' }
  const [busyId, setBusyId] = useState(null);
  const [warnId, setWarnId] = useState(null);
  const [otherText, setOtherText] = useState("");
  const [otherBusy, setOtherBusy] = useState(false);
  const [otherSaved, setOtherSaved] = useState(false);
  const [otherLogCount, setOtherLogCount] = useState(0);
  const tt = task => lang === "es" ? (task.titleEs || task.title) : task.title;
  const jobName = jid => jobs.find(j => j.id === jid)?.name || "";
  const [checkoutError, setCheckoutError] = useState("");
  const anyLogged = requireNote ? Boolean(otherText.trim()) : Object.keys(resolved).length > 0 || otherLogCount > 0;
  const finish = async () => {
    if (!requireNote) { onDone(); return; }
    if (!otherText.trim() || otherBusy) return;
    setOtherBusy(true);
    setCheckoutError("");
    try { await onDone(otherText.trim()); }
    catch { setCheckoutError(checkoutSaveError(lang)); }
    finally { setOtherBusy(false); }
  };

  const submitOther = async () => {
    if (!otherText.trim()) return;
    setOtherBusy(true);
    try { await onLogOther(otherText.trim()); } catch {}
    setOtherText(""); setOtherBusy(false); setOtherSaved(true);
    setOtherLogCount(c => c + 1);
    setTimeout(() => setOtherSaved(false), 3000);
  };

  const handleComplete = async (task) => {
    setBusyId(task.id); setWarnId(null);
    try {
      const ok = await onComplete(task);
      if (ok === "unsaved") return; // already told; the task stays on the list
      if (!ok) { setWarnId(task.id); return; }
      setResolved(r => ({ ...r, [task.id]: "done" }));
    } catch {
      setResolved(r => ({ ...r, [task.id]: "done" }));
    } finally {
      setBusyId(null);
    }
  };

  const handleWorkedOn = async (task) => {
    setBusyId(task.id); setWarnId(null);
    try {
      await onWorkedOn(task);
    } catch { /* save failed offline — still mark it so they're not stuck */ }
    setResolved(r => ({ ...r, [task.id]: "worked" }));
    setBusyId(null);
  };

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 999, background: "rgba(8,15,22,.92)",
      display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ background: "#10202e", border: "1px solid rgba(255,255,255,.08)",
        borderRadius: 14, maxWidth: 480, width: "100%", maxHeight: "88vh", display: "flex", flexDirection: "column" }}>
        <div style={{ padding: "22px 20px 0" }}>
          <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 20, fontWeight: 800, color: "#f8fafc", marginBottom: 4 }}>
            🔧 {t.taskCheckTitle}
          </div>
          <p style={{ fontSize: 13, color: "#94a3b8", marginBottom: 16 }}>{t.taskCheckSub}</p>
        </div>

        <div style={{ overflowY: "auto", padding: "0 20px" }}>
          {tasks.map(task => {
            const state = resolved[task.id];
            return (
              <div key={task.id} style={{ background: "rgba(255,255,255,.04)", border: "1px solid rgba(255,255,255,.08)",
                borderRadius: 10, padding: "12px 14px", marginBottom: 10 }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: "#f8fafc", marginBottom: 2 }}>{tt(task)}</div>
                <div style={{ fontSize: 11, color: "#64748b", marginBottom: state ? 0 : 10 }}>{jobName(task.jobId)}</div>
                {warnId === task.id && (
                  <div style={{ fontSize: 12, color: "#f97316", margin: "8px 0" }}>📷 {t.needPhotoFirst}</div>
                )}
                {state ? (
                  <div style={{ fontSize: 12, color: "#10b981", fontWeight: 600, marginTop: 8 }}>
                    ✅ {state === "done" ? t.completedTodayBtn : t.workedOnItBtn}
                  </div>
                ) : (
                  // Single primary tap for the common case (finished it) --
                  // "worked on it" demoted to a small secondary link instead
                  // of an equal-weight button, so a 5-task day is 5 taps
                  // instead of a wall of 10 buttons to read through first.
                  <div>
                    <button className="btn btn-sm btn-full" style={{ justifyContent: "center",
                        background: "linear-gradient(135deg,#1d4ed8,#3b82f6)", color: "#fff" }}
                      disabled={busyId === task.id} onClick={() => handleComplete(task)}>
                      {busyId === task.id ? <span className="spin" /> : t.completedTodayBtn}
                    </button>
                    <button style={{ display: "block", margin: "8px auto 0", background: "none", border: "none",
                        color: "#64748b", fontSize: 11, textDecoration: "underline", cursor: "pointer" }}
                      disabled={busyId === task.id} onClick={() => handleWorkedOn(task)}>
                      {t.workedOnItBtn}
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {/* ── Off-list work — job they were sent to isn't always the task list ── */}
          <div style={{ background: "rgba(255,255,255,.04)", border: "1px solid rgba(255,255,255,.08)",
            borderRadius: 10, padding: "12px 14px", marginBottom: 10 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "#f8fafc", marginBottom: 6 }}>{requireNote ? checkoutNoteLabel(lang) : t.otherWorkLabel}</div>
            <textarea aria-label={requireNote ? checkoutNoteLabel(lang) : t.otherWorkLabel} disabled={otherBusy} value={otherText} onChange={e => setOtherText(e.target.value)}
              placeholder={t.otherWorkPlaceholder}
              style={{ width: "100%", minHeight: 56, background: "rgba(255,255,255,.05)",
                border: "1px solid rgba(255,255,255,.1)", borderRadius: 8, padding: 8,
                color: "#f8fafc", fontSize: 13, fontFamily: "inherit", resize: "vertical", marginBottom: 8 }} />
            {!requireNote && <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <button className="btn btn-sm" style={{ background: "rgba(255,255,255,.07)", color: "#cbd5e1", border: "1px solid rgba(59,130,246,.15)" }}
                disabled={!otherText.trim() || otherBusy} onClick={submitOther}>
                {otherBusy ? <span className="spin" /> : t.logOtherBtn}
              </button>
              {otherSaved && <span style={{ fontSize: 12, color: "#10b981", fontWeight: 600 }}>✅ {t.loggedToday}</span>}
            </div>}
          </div>
        </div>

        <div style={{ padding: "14px 20px 20px" }}>
          {checkoutError && <p role="alert">{checkoutError}</p>}
          {!anyLogged && !requireNote && (
            <p style={{ fontSize: 12, color: "#f97316", marginBottom: 8, textAlign: "center" }}>{t.needOneLogged}</p>
          )}
          <button className="btn btn-full" style={{ width: "100%", justifyContent: "center",
              background: anyLogged ? "linear-gradient(135deg,#059669,#10b981)" : "rgba(255,255,255,.08)",
              color: anyLogged ? "#fff" : "#64748b", cursor: anyLogged ? "pointer" : "not-allowed" }}
            disabled={!anyLogged || otherBusy || Boolean(busyId)} onClick={finish}>
            {requireNote ? t.checkOut : t.continueBtn}
          </button>
          {onCancel && <button className="btn btn-s btn-full" disabled={otherBusy} onClick={onCancel}>{t.cancel}</button>}
        </div>
      </div>
    </div>
  );
}

// ─── CHECK-OUT WORK SCREEN ────────────────────────────────────────────
// Scott, Dec 12 2026: no check-out until they say what they worked on.
// Tasks of the job they're checking out of, each with Worked on / Complete;
// a typed note is required when no task is tapped. Same screen on every
// check-out path (QR page, banner, Tasks tab, 7 PM link, forgot-to-clock-out).
// English / Spanish switch on the check-out screen itself (Scott, Dec 14 2026: "it is toggleable between English and Spanish").
function CheckoutLangSwitch({ lang, setLang, disabled }) {
  const b = on => ({ padding: "4px 12px", borderRadius: 8, fontSize: 12, fontWeight: 800, cursor: "pointer",
    border: on ? "2px solid var(--accent)" : "1px solid var(--border)", background: on ? "rgba(245,158,11,.15)" : "transparent",
    color: on ? "var(--accent)" : "var(--text)" });
  return (
    <div role="group" aria-label="Language / Idioma" data-testid="co-lang" style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginBottom: 8 }}>
      <button type="button" data-testid="co-lang-en" aria-pressed={lang === "en"} disabled={disabled} style={b(lang === "en")} onClick={() => setLang("en")}>English</button>
      <button type="button" data-testid="co-lang-es" aria-pressed={lang === "es"} disabled={disabled} style={b(lang === "es")} onClick={() => setLang("es")}>Español</button>
    </div>
  );
}

function CheckoutWork({ tasks, lang: startLang, setLang: setOuterLang, actions, setActions, note, setNote, disabled, needsPhoto = () => false, loggedIds, idPrefix = "co" }) {
  const [ownLang, setOwnLang] = useState(startLang);
  const lang = setOuterLang ? startLang : ownLang;
  const tx = (k, ...a) => checkoutText(lang, k, ...a);
  const title = task => lang === "es" ? (task.titleEs || task.title)
    : lang === "both" && task.titleEs && task.titleEs !== task.title ? `${task.title} / ${task.titleEs}` : task.title;
  const pick = (id, v) => setActions(a => { const n = { ...a }; if (n[id] === v) delete n[id]; else n[id] = v; return n; });
  const tapped = hasTaskAction(actions);
  const label = !tasks.length ? tx("noteNoTasks") : tapped ? tx("noteLabel") : tx("noteRequired");
  const btnStyle = on => ({ padding: "10px 6px", borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: "pointer",
    border: on ? "2px solid var(--green)" : "1px solid var(--border)",
    background: on ? "rgba(16,185,129,.2)" : "rgba(255,255,255,.05)", color: on ? "var(--green)" : "var(--text)" });
  return (
    <div data-testid="checkout-work" style={{ textAlign: "left" }}>
      {!setOuterLang && <CheckoutLangSwitch lang={lang} setLang={setOwnLang} disabled={disabled} />}
      {tasks.length > 0 && <>
        <div style={{ fontSize: 14, fontWeight: 800, marginBottom: 2 }}>{tx("tasksHead")}</div>
        <p style={{ fontSize: 12, color: "var(--slate)", marginBottom: 10 }}>{tx("sub")}</p>
        {tasks.map(task => {
          const a = actions[task.id];
          const photo = needsPhoto(task);
          return (
            <div key={task.id} data-testid={`co-task-${task.id}`} style={{ border: "1px solid var(--border)", borderRadius: 10, padding: "10px 12px", marginBottom: 8 }}>
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>{title(task)}</div>
              {loggedIds?.has(task.id) && !a && <div style={{ fontSize: 11, color: "var(--green)", marginBottom: 6 }}>✓ {tx("loggedEarlier")}</div>}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <button type="button" aria-pressed={a === "worked"} disabled={disabled} style={btnStyle(a === "worked")}
                  onClick={() => pick(task.id, "worked")}>🔧 {tx("worked")}</button>
                <button type="button" aria-pressed={a === "done"} disabled={disabled || photo} style={{ ...btnStyle(a === "done"), opacity: photo ? .5 : 1 }}
                  onClick={() => pick(task.id, "done")}>✅ {tx("done")}</button>
              </div>
              {photo && <div style={{ fontSize: 11, color: "var(--accent)", marginTop: 6 }}>📷 {tx("needsPhoto")}</div>}
            </div>
          );
        })}
      </>}
      <label className="fl" htmlFor={`${idPrefix}-note`} style={{ display: "block", marginTop: tasks.length ? 6 : 0 }}>{label}</label>
      <textarea id={`${idPrefix}-note`} className="fi" disabled={disabled} value={note} onChange={e => setNote(e.target.value)}
        placeholder={tx("notePlaceholder")} rows={3} style={{ width: "100%", resize: "vertical", fontFamily: "inherit" }} />
    </div>
  );
}

// Saves the Worked on / Complete taps. Stable ids, so a retried check-out never logs twice.
async function saveCheckoutTaskActions({ shiftId, crewId, jobId, date, tasks, actions, setTasks, setLogs }) {
  for (const [taskId, tapped] of Object.entries(actions || {})) {
    let kind = tapped;
    if (kind !== "worked" && kind !== "done") continue;
    const task = (tasks || []).find(tk => tk.id === taskId);
    if (!task) continue;
    if (kind === "done") {
      const patch = { status: "done", completed_at: new Date().toISOString() };
      if (await saveTaskStatus(taskId, patch)) setTasks?.(p => p.map(tk => tk.id === taskId ? { ...tk, status: "done", completedAt: patch.completed_at } : tk));
      else kind = "worked"; // still open, so never log it as completed; check-out goes on
    }
    const id = taskLogId(shiftId, taskId, kind);
    const row = { id, task_id: taskId, job_id: jobId, crew_id: crewId, log_date: date || localDate(),
      text_en: `${kind === "done" ? T.en.completedTask : T.en.workedOnTask}: ${task.title}`,
      text_es: `${kind === "done" ? T.es.completedTask : T.es.workedOnTask}: ${task.titleEs || task.title}` };
    try { await sbPost("field_logs", row); }
    catch (e) {
      if (!e?.status) enqueue({ table: "field_logs", payload: row });
      else if (e.status !== 409) throw e;
    }
    setLogs?.(p => p.some(l => l.id === id) ? p : [...p, fromLog(row)]);
  }
}

// Task ids this crew member already logged today from the Tasks tab.
function loggedTaskIdsToday(logs, crewId, date) {
  return new Set((logs || []).filter(l => l.crewId === crewId && l.date === date && l.taskId &&
    (l.en?.startsWith(`${T.en.workedOnTask}:`) || l.en?.startsWith(`${T.en.completedTask}:`))).map(l => l.taskId));
}

// askLeave = { date, checkIn }: after 5 PM, ask what time they left.
function CheckoutGate({ jobName, tasks, lang: appLang, t: appT, needsPhoto, loggedIds, intro, askLeave, onSubmit, onCancel }) {
  const [lang, setLang] = useState(appLang === "es" ? "es" : "en");
  const t = T[lang] || appT;
  const [actions, setActions] = useState({});
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [leftAt, setLeftAt] = useState("");
  const lt = LEAVE_TEXT[lang === "es" ? "es" : "en"];
  const leave = askLeave ? leaveTimeCheck(askLeave.date, leftAt, askLeave.checkIn) : null;
  const ready = checkoutReady(actions, note) && !leave?.bad;
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true); setErr("");
    try { await onSubmit({ actions, note: note.trim(), ...(leave ? { leftAt: leave.dt } : {}) }); }
    catch { setErr(checkoutSaveError(lang)); }
    finally { setBusy(false); }
  };
  return (
    <div role="dialog" aria-label={checkoutText(lang, "title")} style={{ position: "fixed", inset: 0, zIndex: 999, background: "rgba(8,15,22,.92)",
      display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ background: "var(--steel)", border: "1px solid var(--border)", borderRadius: 14, maxWidth: 480, width: "100%",
        maxHeight: "90vh", display: "flex", flexDirection: "column" }}>
        <div style={{ padding: "20px 20px 8px" }}>
          <CheckoutLangSwitch lang={lang} setLang={setLang} disabled={busy} />
          <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 21, fontWeight: 800 }}>🔧 {checkoutText(lang, "title")}</div>
          {jobName && <div style={{ fontSize: 13, color: "var(--accent)", fontWeight: 700 }}>{jobName}</div>}
          {intro && <p style={{ fontSize: 13, color: "var(--slate)", marginTop: 6 }}>{intro}</p>}
        </div>
        <div style={{ overflowY: "auto", padding: "0 20px" }}>
          {askLeave && <div data-testid="leave-time-ask" style={{ marginBottom: 12 }}>
            <label className="fl" htmlFor="gate-leave-time" style={{ color: "var(--accent)", fontWeight: 800 }}>{lt.label}</label>
            <p style={{ fontSize: 12, color: "var(--slate)", margin: "2px 0 6px" }}>{lt.help}</p>
            <CheckoutClock id="gate-leave-time" lang={lang} onTime={setLeftAt} disabled={busy} />

            {leave?.bad && <div role="alert" style={{ fontSize: 12, color: leftAt ? "var(--red)" : "var(--slate)", marginTop: 4 }}>
              {leave.bad === "early" ? lt.early : leave.bad === "future" ? lt.future : lt.need}</div>}
          </div>}
          <CheckoutWork tasks={tasks} lang={lang} setLang={setLang} actions={actions} setActions={setActions} note={note} setNote={setNote}
            disabled={busy} needsPhoto={needsPhoto} loggedIds={loggedIds} idPrefix="gate" />
        </div>
        <div style={{ padding: "12px 20px 20px" }}>
          {err && <p role="alert" style={{ color: "var(--red)", fontSize: 13, marginBottom: 8 }}>{err}</p>}
          {!checkoutReady(actions, note) && <p style={{ fontSize: 12, color: "var(--orange, #f97316)", marginBottom: 8, textAlign: "center" }}>{checkoutText(lang, "blocked")}</p>}
          <button className="btn btn-full" data-testid="checkout-submit" disabled={!ready || busy} onClick={submit}
            style={{ width: "100%", justifyContent: "center", marginBottom: 8,
              background: ready ? "linear-gradient(135deg,#059669,#10b981)" : "rgba(255,255,255,.08)", color: ready ? "#fff" : "#64748b" }}>
            {busy ? <span className="spin" /> : t.checkOut}
          </button>
          {onCancel && <button className="btn btn-s btn-full" style={{ width: "100%" }} disabled={busy} onClick={onCancel}>{t.cancel}</button>}
        </div>
      </div>
    </div>
  );
}

// ─── LOCKED OUT ───────────────────────────────────────────────────────
function LockedOut({ user, lang, onAck }) {
  return (
    <div className="login"><style>{CSS}</style>
      <div className="login-card" style={{ textAlign: "center" }}>
        <div className="logo-mark" style={{ background: "linear-gradient(135deg,#b91c1c,#ef4444)", boxShadow: "0 8px 28px rgba(239,68,68,.4)" }}>
          <Icon n="lock" s={32} c="#fff" /></div>
        <div className="logo-title">{lang === "es" ? "ACCESO BLOQUEADO" : "ACCESS LOCKED"}</div>
        <p className="muted" style={{ marginTop: 16, lineHeight: 1.6 }}>
          {lang === "es"
            ? "Tu acceso a la aplicación ha sido desactivado por el administrador. Contacta a Gregory si crees que esto es un error."
            : "Your access to this app has been turned off by the administrator. Contact Gregory if you think this is a mistake."}
        </p>
        <button className="btn btn-s btn-full" style={{ marginTop: 24 }} onClick={onAck}>
          {lang === "es" ? "Entendido" : "OK"}</button>
      </div>
    </div>
  );
}

// ─── QUICK PIN ────────────────────────────────────────────────────────
function QuickPIN({ quick, onLogin, onSwitch, theme, lang }) {
  const [pin, setPin] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const es = lang === "es";

  const addDigit = (d) => {
    if (pin.length >= 6) return;
    const next = pin + d;
    setPin(next);
    setErr("");
    if (next.length >= 4) verify(next);
  };

  const backspace = () => setPin(p => p.slice(0, -1));

  // Forgot PIN: any two of email code, text code, "Yes" on another phone; else the owner approves.
  const forgotPin = async () => {
    setErr("");
    try {
      applySession(await runForgotPin(quick.id, String(quick.name || "").split(" ")[0], lang));
      const rows = await sbGet("field_profiles", `id=eq.${quick.id}&select=id,name,role,email,phone,active,archived`);
      if (rows?.[0]) onLogin(fromProfile(rows[0]));
    } catch (e) { if (e?.code !== "check_cancelled") setErr(loginErrorMessage(e, lang, true)); }
  };

  const verify = async (code) => {
    setBusy(true);
    try {
      const rows = await sbGet("field_profiles", `id=eq.${quick.id}&select=id,name,role,email,phone,active,archived`);
      const u = rows?.[0];
      if (!u) { setErr(es ? "Cuenta no encontrada." : "Account not found."); setPin(""); setBusy(false); return; }
      if (u.active === false) { setErr(es ? "Cuenta desactivada." : "Account deactivated."); setBusy(false); return; }
      await finishSignIn(await sbAuthSignIn(u.id, code), lang);
      onLogin(fromProfile(u));
    } catch (e) {
      setErr(loginErrorMessage(e, lang, true));
      setPin("");
      setBusy(false);
    }
  };

  const submitSub = async () => {
    const company = subForm.company.trim();
    if (company.length < 2) { setSubErr("Tell us who you are with. / Díganos con qué compañía trabaja."); return; }
    setBusy(true); setSubErr("");
    const gps = await getLocation();
    try {
      const res = await fetch("https://app.gsmastersinc.com/.netlify/functions/sub-checkin", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ job: jobId, company, person: subForm.person.trim(), work: subForm.work.trim(), lat: gps?.lat ?? null, lng: gps?.lng ?? null }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.ok) throw new Error(d.error || "Check-in failed");
      setDoneTime(new Date()); setStep("sub-done");
    } catch (e) { setSubErr(e.message || "Check-in failed. Try again. / Intente de nuevo."); }
    setBusy(false);
  };

  const KEYS = ["1","2","3","4","5","6","7","8","9","","0","⌫"];

  return (
    <div className={`app${theme === "light" ? " light" : ""}`}>
      <style>{CSS}</style>
      <div className="login" style={{ padding: 24 }}>
        <div className="login-card" style={{ maxWidth: 340 }}>
          {/* Avatar */}
          <div style={{ textAlign:"center", marginBottom: 24 }}>
            <div style={{ width:72, height:72, borderRadius:"50%", background:"linear-gradient(135deg,var(--sky-dim),var(--sky))", display:"flex", alignItems:"center", justifyContent:"center", margin:"0 auto 14px", fontFamily:"'Barlow Condensed'", fontWeight:800, fontSize:32, color:"#fff" }}>
              {initials(quick.name)}
            </div>
            <div style={{ fontFamily:"'Barlow Condensed'", fontSize:22, fontWeight:800 }}>
              {es ? "Bienvenido, " : "Welcome back,"}<br/>{quick.name}
            </div>
            <div className="muted" style={{ fontSize:12, marginTop:4 }}>
              {es ? "Ingresa tu PIN para continuar" : "Enter your PIN to continue"}
            </div>
          </div>

          {/* PIN dots */}
          <div style={{ display:"flex", justifyContent:"center", gap:14, marginBottom:28 }}>
            {[0,1,2,3].map(i => (
              <div key={i} style={{ width:18, height:18, borderRadius:"50%", border:"2px solid var(--sky)", background: pin.length > i ? "var(--sky)" : "transparent", transition:".15s" }} />
            ))}
          </div>

          {/* Error */}
          {err && <p style={{ color:"var(--red)", fontSize:13, textAlign:"center", marginBottom:16 }}>{err}</p>}

          {/* Number pad */}
          {busy
            ? <div style={{ textAlign:"center", padding:24 }}><span className="spin" style={{ width:32, height:32, display:"inline-block" }} /></div>
            : <div style={{ display:"grid", gridTemplateColumns:"repeat(3,1fr)", gap:10, marginBottom:20 }}>
                {KEYS.map((k, i) => (
                  k === ""
                    ? <div key={i} />
                    : <button key={i}
                        onClick={() => k === "⌫" ? backspace() : addDigit(k)}
                        disabled={k !== "⌫" && pin.length >= 6}
                        style={{ padding:"18px 0", fontSize: k === "⌫" ? 22 : 26, fontWeight:700, fontFamily:"'Barlow Condensed'", borderRadius:14,
                          border:"1px solid var(--border)", background: k === "⌫" ? "rgba(255,255,255,.05)" : "rgba(59,130,246,.1)",
                          color:"var(--white)", cursor:"pointer", transition:".12s", lineHeight:1 }}>
                        {k}
                      </button>
                ))}
              </div>
          }

          {/* Switch account */}
          <button onClick={onSwitch}
            style={{ width:"100%", background:"none", border:"none", color:"var(--slate)", fontSize:12, cursor:"pointer", textDecoration:"underline", padding:"4px 0" }}>
            {es ? "¿No eres tú? Cambiar cuenta" : "Not you? Switch account"}
          </button>
          <button onClick={forgotPin} disabled={busy}
            style={{ width:"100%", background:"none", border:"none", color:"var(--sky2)", fontSize:12, cursor:"pointer", textDecoration:"underline", padding:"8px 0 0" }}>
            {es ? "¿Olvidaste tu PIN?" : "Forgot PIN?"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── QR CLOCK-IN ─────────────────────────────────────────────────────
const QR_MAX_DIST_MI = 0.5;

function QRClockIn({ jobId, theme, loggedInUser }) {
  const [checkoutNote, setCheckoutNote] = useState("");
  // Check-out work screen (Scott, Dec 12): tasks of the job being checked out of.
  const [outJob, setOutJob] = useState(null);       // { id, name }
  const [outTasks, setOutTasks] = useState([]);
  const [outPhotoIds, setOutPhotoIds] = useState(new Set());
  const [coActions, setCoActions] = useState({});
  const [switchAfter, setSwitchAfter] = useState(false); // checking out of another job first, then in here
  const loadOutWork = async (jid, name) => {
    setOutJob({ id: jid, name }); setCoActions({}); setCheckoutNote("");
    let list = [];
    try {
      const rows = await sbGet("field_tasks", `job_id=eq.${encodeURIComponent(jid)}&recurring=eq.false&status=neq.done&select=*`);
      list = (rows || []).map(fromTask);
    } catch {}
    setOutTasks(checkoutTasksFor(list, jid, selected?.id));
    const needPhoto = list.filter(tk => tk.photoRequired).map(tk => tk.id);
    if (needPhoto.length) {
      try {
        const ph = await sbGet("field_photos", `task_id=in.(${needPhoto.map(encodeURIComponent).join(",")})&select=task_id`);
        setOutPhotoIds(new Set((ph || []).map(r => r.task_id)));
      } catch { setOutPhotoIds(new Set(needPhoto)); }
    }
  };
  const [job, setJob] = useState(null);
  const [users, setUsers] = useState([]);
  const [jobProgress, setJobProgress] = useState(null); // { done, total, pct }
  const [step, setStep] = useState("loading"); // loading | pick | pin | confirm-out | done | error
  const [selected, setSelected] = useState(loggedInUser || null);
  const [pin, setPin] = useState("");
  const [pinErr, setPinErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState("");
  const { clockInSnapshot, clockOutSnapshot, consentModal } = useGpsGate("both");
  const [openCheckin, setOpenCheckin] = useState(null); // existing open check-in at this job
  const [doneAction, setDoneAction] = useState("in");   // "in" | "out"
  const [doneTime, setDoneTime] = useState(null);
  const [doneHrs, setDoneHrs] = useState(null);
  // Subcontractor check-in (Scott, 12/8): no app, same QR code. "Who are you with?" is required.
  const [subForm, setSubForm] = useState({ company: "", person: "", work: "" });
  const [subErr, setSubErr] = useState("");

  useEffect(() => {
    const load = async () => {
      try {
        const [jobRows, userRows, taskRows] = await Promise.all([
          sbGet("field_jobs", `id=eq.${jobId}&select=*`),
          sbGet("field_profiles", "active=eq.true&archived=eq.false&order=name"),
          sbGet("field_tasks", `job_id=eq.${jobId}&recurring=eq.false&select=id,status`),
        ]);
        if (!jobRows?.[0]) { setErrMsg("Job not found."); setStep("error"); return; }
        setJob(fromJob(jobRows[0]));
        setUsers(userRows.map(fromProfile));
        if (taskRows?.length) {
          const done = taskRows.filter(t => t.status === "done").length;
          setJobProgress({ done, total: taskRows.length, pct: Math.round(done / taskRows.length * 100) });
        }
        setStep(loggedInUser ? "pin" : "pick");
      } catch { setErrMsg("Connection error. Try again."); setStep("error"); }
    };
    load();
  }, [jobId]);

  const doClockIn = async (u) => {
    setBusy(true);
    const gps = await clockInSnapshot(u.id);
    // Signed-in crew: no location permission, no clock-in. (Subs use the
    // subcontractor form on this page and keep the no-location rule.)
    const decision = crewClockInDecision(gps.track ? gps.status : "ok");
    if (!decision.allow) {
      setPinErr(`${blockedMessage(gps.status, "en")} / ${blockedMessage(gps.status, "es")}`);
      setBusy(false);
      return;
    }
    if (gps.status === "ok" && job?.lat && job?.lng) {
      const dist = distanceMi(gps, { lat: job.lat, lng: job.lng });
      if (dist !== null && dist > QR_MAX_DIST_MI) {
        // Dec 11 2026: check in only at a job; a new job location is started from the app's check-in page.
        setPinErr(`You're not at this job (${dist.toFixed(1)} mi away). Don't check in until you reach the jobsite. If the office sent you to a new job and you're there now, open the field app and tap Check in, then ${NEW_JOB_TEXT.en.button}. / No estás en este trabajo (${dist.toFixed(1)} mi). No registres tu entrada hasta llegar al trabajo. Si la oficina te mandó a un trabajo nuevo y ya estás ahí, abre la app, toca Registrar entrada y luego ${NEW_JOB_TEXT.es.button}.`);
        setBusy(false);
        return;
      }
    }
    try {
      const now = new Date();
      const today = localDate();
      // Auto-close any open check-ins at OTHER jobs (job switch). If they
      // forgot to check out days ago, "now minus check_in" is a multi-day
      // span, not a shift (seen as high as 146h in prod) -- cap it so a
      // stale row at least stores a plausible number, and mark auto_closed
      // so crew-pay excludes it from payroll pending a manual correction
      // instead of quietly counting bogus hours.
      const openRows = await sbGet("field_checkins", `crew_id=eq.${u.id}&check_out=is.null`);
      const unresolved = (openRows || []).find(r => r.work_date && r.work_date < today);
      if (unresolved) {
        setPinErr("Your previous checkout is missing. Open the field app to enter your actual time before starting another shift. / Falta la salida anterior. Abre la app para corregirla.");
        setBusy(false);
        return;
      }
      const otherOpen = (openRows || []).find(row => row.job_id !== jobId);
      if (otherOpen) {
        // Two places in one day (Scott, Dec 12): record the work at the
        // other job and check out there first, then check in here.
        let name = otherOpen.job_id;
        try { name = (await sbGet("field_jobs", `id=eq.${encodeURIComponent(otherOpen.job_id)}&select=name`))?.[0]?.name || name; } catch {}
        await loadOutWork(otherOpen.job_id, name);
        setOpenCheckin(fromCheckin(otherOpen));
        setSwitchAfter(true);
        setStep("confirm-out");
        setBusy(false);
        return;
      }
      // 1 check-in per job every 3 hours.
      const recent = await recentCheckinSameJob(sbGet, u.id, jobId, now);
      if (recent) {
        setPinErr(`${tooSoonMessage(recent.check_in, "en")} / ${tooSoonMessage(recent.check_in, "es")}`);
        setBusy(false);
        return;
      }
      // Clock IN
      await sbPost("field_checkins", {
        id: "ci_" + Date.now(),
        crew_id: u.id,
        job_id: jobId,
        check_in: now.toISOString(),
        work_date: today,
        ...locInFields(gps),
        method: "qr",
      });
      setDoneAction("in");
      setDoneTime(now);
      setStep("done");
    } catch (e) {
      const m = checkinSaveMessage(e, "en");
      setPinErr(/3 hours/.test(m) ? `${m} / ${checkinSaveMessage(e, "es")}` : "Save failed. Try again.");
    }
    setBusy(false);
  };

  const doClockOut = async () => {
    if (!openCheckin || !checkoutReady(coActions, checkoutNote) || busy) return;
    setBusy(true);
    const gps = await clockOutSnapshot(openCheckin.crewId || selected?.id);
    const now = new Date();
    const hrs = Math.round((now - new Date(openCheckin.checkIn)) / 36000) / 100;
    try {
      await saveCheckoutTaskActions({ shiftId: openCheckin.id, crewId: openCheckin.crewId, jobId: openCheckin.jobId,
        date: openCheckin.date, tasks: outTasks, actions: coActions });
      await saveCrewCheckout({ shift: openCheckin, note: checkoutLogText(coActions, outTasks, checkoutNote),
        patch: { check_out: now.toISOString(), hours: hrs, ...locOutFields(gps), method: "qr" } });
    } catch { setPinErr("Save failed. Try again. / No se guardó. Intenta otra vez."); setBusy(false); return; }
    setCoActions({}); setCheckoutNote("");
    if (switchAfter) {
      setSwitchAfter(false); setOpenCheckin(null); setBusy(false);
      await doClockIn(selected);
      return;
    }
    setDoneAction("out");
    setDoneTime(now);
    setDoneHrs(hrs);
    setStep("done");
    setBusy(false);
  };

  const addDigit = (d) => {
    if (pin.length >= 6) return;
    const next = pin + d;
    setPin(next);
    setPinErr("");
    if (next.length >= 4) verifyPin(next);
  };

  const verifyPin = async (code) => {
    setBusy(true);
    try {
      // Authenticate QR PIN through Supabase Auth, same path as normal login.
      // Never depend on exposing plaintext PIN through anonymous profile reads.
      await finishSignIn(await sbAuthSignIn(selected.id, code), "en");
      const rows = await sbGet("field_profiles", `id=eq.${selected.id}&select=active`);
      const u = rows?.[0];
      if (!u) { setPinErr("Account not found."); setPin(""); setBusy(false); return; }
      if (u.active === false) { setPinErr("Account deactivated."); setBusy(false); return; }

      // Check all open check-ins for this user
      const open = await sbGet("field_checkins", `crew_id=eq.${selected.id}&check_out=is.null`);
      const sameJobOpen = (open || []).find(r => r.job_id === jobId);

      if (sameJobOpen) {
        const now = new Date();
        const minsSince = (now - new Date(sameJobOpen.check_in)) / 60000;
        if (minsSince < 15) {
          // Within 15 min — block duplicate to prevent accidental double check-in
          const since = new Date(sameJobOpen.check_in).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          const minsLeft = Math.ceil(15 - minsSince);
          setPinErr(`Already clocked in at ${since}. Rescan in ${minsLeft} min to clock out. / Ya registrado a las ${since}. Vuelve a escanear en ${minsLeft} min para salir.`);
          setPin("");
          setBusy(false);
        } else {
          // After 15 min on same job — rescan = clock out
          await loadOutWork(jobId, job?.name);
          setOpenCheckin(fromCheckin(sameJobOpen));
          setBusy(false);
          setStep("confirm-out");
        }
        return;
      }

      // Not clocked in at this job — proceed with clock-in (handles job switch internally)
      await doClockIn(selected);
    } catch (e) {
      setPinErr(e.message === "auth_failed" ? "Wrong PIN. / PIN incorrecto." : loginErrorMessage(e, "en", true));
      setPin("");
      setBusy(false);
    }
  };

  const KEYS = ["1","2","3","4","5","6","7","8","9","","0","⌫"];

  const dismiss = () => {
    const url = new URL(window.location.href);
    url.searchParams.delete("job");
    url.searchParams.delete("checkin");
    window.history.replaceState({}, "", url.toString());
    window.location.reload();
  };

  const fmtTime = ts => ts ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";

  return (
    <div className={`app${theme === "light" ? " light" : ""}`}>
      <style>{CSS}</style>
      {consentModal}
      <div className="login">
        <div className="login-card" style={{ maxWidth: 360 }}>

          {step === "loading" && (
            <div style={{ textAlign: "center", padding: 48 }}>
              <div className="spin" style={{ width: 36, height: 36, display: "inline-block" }} />
            </div>
          )}

          {step === "error" && (
            <div style={{ textAlign: "center", padding: 24 }}>
              <div style={{ color: "var(--red)", marginBottom: 16 }}>{errMsg}</div>
              <button className="btn btn-s" onClick={dismiss}>Go to App</button>
            </div>
          )}

          {step === "pick" && (
            <>
              <div style={{ textAlign: "center", marginBottom: 20 }}>
                <div className="logo-mark" style={{ background: "linear-gradient(135deg,var(--accent),#b45309)" }}>
                  <Icon n="pin" s={28} c="#fff" />
                </div>
                <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 24, fontWeight: 800, marginTop: 14 }}>{job?.name}</div>
                {job?.address && <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>{job.address}</div>}
                {jobProgress && (
                  <div style={{ marginTop: 10, padding: "8px 12px", background: "rgba(59,130,246,.1)", borderRadius: 8 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                      <span style={{ fontSize: 11, color: "var(--slate)" }}>Job Progress</span>
                      <span style={{ fontSize: 11, fontWeight: 700, color: jobProgress.pct === 100 ? "var(--green)" : "var(--sky2)" }}>{jobProgress.done}/{jobProgress.total} · {jobProgress.pct}%</span>
                    </div>
                    <div style={{ height: 4, background: "rgba(255,255,255,.1)", borderRadius: 2 }}>
                      <div style={{ height: 4, borderRadius: 2, width: jobProgress.pct + "%", background: jobProgress.pct === 100 ? "var(--green)" : "var(--sky)", transition: ".3s" }} />
                    </div>
                  </div>
                )}
                <div className="muted" style={{ fontSize: 13, marginTop: 10 }}>Who are you? · ¿Quién eres tú?</div>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {users.map(u => (
                  <button key={u.id}
                    onClick={() => { setSelected(u); setStep("pin"); setPin(""); setPinErr(""); }}
                    style={{ padding: "13px 16px", borderRadius: 12, border: "1px solid var(--border)",
                      background: "rgba(59,130,246,.08)", color: "var(--white)", cursor: "pointer",
                      fontFamily: "'Barlow Condensed'", fontSize: 18, fontWeight: 700, textAlign: "left",
                      display: "flex", alignItems: "center", gap: 12 }}>
                    <div style={{ width: 36, height: 36, borderRadius: "50%",
                      background: "linear-gradient(135deg,var(--sky-dim),var(--sky))",
                      display: "flex", alignItems: "center", justifyContent: "center",
                      fontSize: 16, fontWeight: 800, color: "#fff", flexShrink: 0 }}>
                      {initials(u.name)}
                    </div>
                    {u.name}
                  </button>
                ))}
              </div>
              <button onClick={() => { setStep("sub"); setSubErr(""); }}
                style={{ width: "100%", marginTop: 14, padding: "13px 16px", borderRadius: 12, border: "1px dashed var(--accent)",
                  background: "rgba(245,158,11,.08)", color: "var(--white)", cursor: "pointer",
                  fontFamily: "'Barlow Condensed'", fontSize: 18, fontWeight: 700 }}>
                🔧 I'm with a subcontractor · Trabajo para un subcontratista
              </button>
              <button onClick={dismiss}
                style={{ width: "100%", background: "none", border: "none", color: "var(--slate)", fontSize: 12, cursor: "pointer", textDecoration: "underline", marginTop: 16, padding: "4px 0" }}>
                Not clocking in? Go to app →
              </button>
            </>
          )}

          {step === "sub" && (
            <>
              <div style={{ textAlign: "center", marginBottom: 16 }}>
                <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 22, fontWeight: 800 }}>{job?.name}</div>
                <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>Subcontractor check-in · Registro de subcontratista</div>
              </div>
              <label style={{ display: "block", fontSize: 13, fontWeight: 700, marginBottom: 4 }}>Who are you with? * · ¿Con qué compañía trabaja? *</label>
              <input className="fi" value={subForm.company} autoFocus maxLength={80} placeholder="Company / Compañía (e.g. Acme Plumbing)"
                onChange={e => setSubForm(f => ({ ...f, company: e.target.value }))} style={{ width: "100%", marginBottom: 12 }} />
              <label style={{ display: "block", fontSize: 13, fontWeight: 700, marginBottom: 4 }}>Your name · Su nombre <span className="muted">(optional)</span></label>
              <input className="fi" value={subForm.person} maxLength={60}
                onChange={e => setSubForm(f => ({ ...f, person: e.target.value }))} style={{ width: "100%", marginBottom: 12 }} />
              <label style={{ display: "block", fontSize: 13, fontWeight: 700, marginBottom: 4 }}>What are you working on today? · ¿Qué hará hoy? <span className="muted">(optional)</span></label>
              <textarea className="fi" value={subForm.work} maxLength={300} rows={3}
                onChange={e => setSubForm(f => ({ ...f, work: e.target.value }))} style={{ width: "100%", marginBottom: 12 }} />
              {subErr && <p style={{ color: "var(--red)", fontSize: 13, textAlign: "center", marginBottom: 12 }}>{subErr}</p>}
              <button className="btn btn-p" disabled={busy} onClick={submitSub} style={{ width: "100%", padding: "14px 0", fontSize: 17 }}>
                {busy ? "…" : "Check in · Registrarse"}
              </button>
              <button onClick={() => setStep("pick")}
                style={{ width: "100%", background: "none", border: "none", color: "var(--slate)", fontSize: 12, cursor: "pointer", textDecoration: "underline", marginTop: 14, padding: "4px 0" }}>
                ← Back / Regresar
              </button>
            </>
          )}

          {step === "sub-done" && (
            <div style={{ textAlign: "center", padding: "16px 0" }}>
              <div style={{ fontSize: 48 }}>✅</div>
              <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 24, fontWeight: 800, marginTop: 8 }}>Checked in · Registrado</div>
              <div style={{ fontSize: 14, marginTop: 6 }}>{subForm.company}{subForm.person ? ` · ${subForm.person}` : ""}</div>
              <div style={{ color: "var(--accent)", fontWeight: 600, marginTop: 4 }}>{job?.name} · {fmtTime(doneTime)}</div>
              <div className="muted" style={{ fontSize: 12, marginTop: 12 }}>Thank you. You can close this page. · Gracias. Puede cerrar esta página.</div>
            </div>
          )}

          {step === "pin" && (
            <>
              <div style={{ textAlign: "center", marginBottom: 20 }}>
                <div style={{ width: 60, height: 60, borderRadius: "50%",
                  background: "linear-gradient(135deg,var(--sky-dim),var(--sky))",
                  display: "flex", alignItems: "center", justifyContent: "center",
                  margin: "0 auto 12px", fontSize: 26, fontWeight: 800, color: "#fff" }}>
                  {initials(selected?.name)}
                </div>
                <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 20, fontWeight: 800 }}>{selected?.name}</div>
                <div style={{ color: "var(--accent)", fontWeight: 600, fontSize: 13, marginTop: 4 }}>{job?.name}</div>
                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>Enter your PIN / Ingresa tu PIN</div>
              </div>
              <div style={{ display: "flex", justifyContent: "center", gap: 14, marginBottom: 24 }}>
                {[0,1,2,3].map(i => (
                  <div key={i} style={{ width: 18, height: 18, borderRadius: "50%", border: "2px solid var(--sky)",
                    background: pin.length > i ? "var(--sky)" : "transparent", transition: ".15s" }} />
                ))}
              </div>
              {pinErr && <p style={{ color: "var(--red)", fontSize: 13, textAlign: "center", marginBottom: 16 }}>{pinErr}</p>}
              {busy
                ? <div style={{ textAlign: "center", padding: 24 }}><span className="spin" style={{ width: 32, height: 32, display: "inline-block" }} /></div>
                : <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10, marginBottom: 16 }}>
                    {KEYS.map((k, i) => (
                      k === "" ? <div key={i} />
                        : <button key={i}
                            onClick={() => k === "⌫" ? (setPin(p => p.slice(0,-1)), setPinErr("")) : addDigit(k)}
                            style={{ padding: "18px 0", fontSize: k === "⌫" ? 22 : 26, fontWeight: 700,
                              fontFamily: "'Barlow Condensed'", borderRadius: 14,
                              border: "1px solid var(--border)",
                              background: k === "⌫" ? "rgba(255,255,255,.05)" : "rgba(59,130,246,.1)",
                              color: "var(--white)", cursor: "pointer", lineHeight: 1 }}>
                            {k}
                          </button>
                    ))}
                  </div>
              }
              {!loggedInUser && (
                <button onClick={() => { setStep("pick"); setSelected(null); setPin(""); setPinErr(""); }}
                  style={{ width: "100%", background: "none", border: "none", color: "var(--slate)", fontSize: 12, cursor: "pointer", textDecoration: "underline", padding: "4px 0" }}>
                  ← Back / Regresar
                </button>
              )}
            </>
          )}

          {step === "confirm-out" && openCheckin && (
            <div style={{ textAlign: "center", padding: "8px 0" }}>
              <div style={{ width: 60, height: 60, borderRadius: "50%",
                background: "linear-gradient(135deg,var(--sky-dim),var(--sky))",
                display: "flex", alignItems: "center", justifyContent: "center",
                margin: "0 auto 14px", fontSize: 26, fontWeight: 800, color: "#fff" }}>
                {initials(selected?.name)}
              </div>
              <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 20, fontWeight: 800, marginBottom: 4 }}>{selected?.name}</div>
              <div style={{ fontWeight: 700, fontSize: 15, color: "var(--accent)", marginBottom: switchAfter ? 6 : 16 }}>{outJob?.name || job?.name}</div>
              {switchAfter && <p style={{ fontSize: 13, color: "var(--slate)", marginBottom: 14 }}>{checkoutText("both", "otherJobFirst", outJob?.name || "")}</p>}
              <div style={{ background: "rgba(16,185,129,.1)", border: "1px solid rgba(16,185,129,.3)", borderRadius: 12, padding: "14px 16px", marginBottom: 20 }}>
                <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>Currently clocked in since</div>
                <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 28, fontWeight: 800, color: "var(--green)" }}>{fmtTime(openCheckin.checkIn)}</div>
                <div style={{ fontSize: 12, color: "var(--slate)", marginTop: 4 }}>
                  {(() => { const m = Math.round((Date.now() - new Date(openCheckin.checkIn)) / 60000); return m < 60 ? `${m} min on site` : `${(m/60).toFixed(1)} hrs on site`; })()}
                </div>
              </div>
              {pinErr && <p style={{ color: "var(--red)", fontSize: 13, marginBottom: 12 }}>{pinErr}</p>}
              <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 18, fontWeight: 800, marginBottom: 8 }}>{checkoutText("both", "title")}</div>
              <div style={{ marginBottom: 12 }}>
                <CheckoutWork tasks={outTasks} lang="both" actions={coActions} setActions={setCoActions} note={checkoutNote} setNote={setCheckoutNote}
                  disabled={busy} needsPhoto={tk => tk.photoRequired && !outPhotoIds.has(tk.id)} idPrefix="qr-checkout" />
              </div>
              {!checkoutReady(coActions, checkoutNote) && <p style={{ fontSize: 12, color: "var(--accent)", marginBottom: 8 }}>{checkoutText("both", "blocked")}</p>}
              <button onClick={doClockOut} disabled={busy || !checkoutReady(coActions, checkoutNote)}
                style={{ width: "100%", padding: "16px", borderRadius: 12, border: "none",
                  background: "linear-gradient(135deg,#059669,#10b981)", color: "#fff",
                  fontFamily: "'Barlow Condensed'", fontSize: 20, fontWeight: 800, cursor: "pointer", marginBottom: 10 }}>
                {busy ? "..." : "Clock Out · Salida"}
              </button>
              <button onClick={() => { setStep("pick"); setOpenCheckin(null); setCheckoutNote(""); setCoActions({}); setSwitchAfter(false); setPin(""); setPinErr(""); }}
                style={{ background: "none", border: "none", color: "var(--slate)", fontSize: 12, cursor: "pointer", textDecoration: "underline" }}>
                ← Back
              </button>
            </div>
          )}

          {step === "done" && (
            <div style={{ textAlign: "center", padding: 24 }}>
              <div style={{ width: 64, height: 64, borderRadius: "50%",
                background: doneAction === "out" ? "linear-gradient(135deg,#059669,#10b981)" : "linear-gradient(135deg,var(--sky-dim),var(--sky))",
                display: "flex", alignItems: "center", justifyContent: "center",
                margin: "0 auto 18px" }}>
                <Icon n="check" s={32} c="#fff" />
              </div>
              <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 28, fontWeight: 800, marginBottom: 6 }}>
                {doneAction === "out" ? "Clocked Out!" : "Clocked In!"}
              </div>
              <div style={{ color: "var(--accent)", fontWeight: 700, fontSize: 16, marginBottom: 4 }}>{job?.name}</div>
              <div className="muted" style={{ fontSize: 13 }}>{selected?.name} · {fmtTime(doneTime)}</div>
              {doneAction === "out" && doneHrs !== null && (
                <div style={{ marginTop: 10, fontFamily: "'Barlow Condensed'", fontSize: 22, fontWeight: 800, color: "var(--green)" }}>
                  {doneHrs.toFixed(1)} hrs
                </div>
              )}
              <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                {doneAction === "out" ? "Salida registrada ✓" : "Entrada registrada ✓"}
              </div>
              <button className="btn btn-s" onClick={dismiss} style={{ marginTop: 24 }}>Done →</button>
            </div>
          )}

        </div>
      </div>
    </div>
  );
}

// ─── LOGIN ────────────────────────────────────────────────────────────
function Login({ onLogin, t, lang, setLang, theme, toggleTheme }) {
  // Picker-first: tap your name, then just enter your PIN -- no need to
  // remember which email/phone format you registered with. sbAuthSignIn
  // already authenticates by profile id via a synthetic id@gsm.internal
  // address (confirmed reading sbAuthSignIn's own implementation), so once a
  // name is picked from this list we already have the id and can skip the
  // email/phone lookup the old single-form version needed entirely.
  // "Sign in a different way" keeps the original manual form as a fallback
  // -- same function, same error handling, nothing removed.
  const [people, setPeople] = useState(null); // null = loading, [] = failed/empty -> fallback to manual
  const [directoryError, setDirectoryError] = useState(false);
  const [directoryRetry, setDirectoryRetry] = useState(0);
  const [picked, setPicked] = useState(null);
  const [manualMode, setManualMode] = useState(false);
  const [login, setLogin] = useState(""), [pin, setPin] = useState(""), [err, setErr] = useState(""), [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    setPeople(null);
    setDirectoryError(false);
    withLoginTimeout(signal => sbGet("field_profiles", "archived=eq.false&active=eq.true&select=id,name,role,email,phone,active,archived&order=name.asc", { signal }))
      .then(rows => { if (current) setPeople(Array.isArray(rows) ? rows : []); })
      .catch(() => {
        if (!current) return;
        setDirectoryError(true);
        setPeople([]);
      });
    return () => { current = false; };
  }, [directoryRetry]);

  const signInAs = async (u, enteredPin) => {
    if (!enteredPin) return setErr(lang === "en" ? "Enter your PIN." : "Ingresa tu PIN.");
    setBusy(true); setErr("");
    try {
      await finishSignIn(await withLoginTimeout(signal => sbAuthSignIn(u.id, enteredPin, signal)), lang);
      onLogin(fromProfile(u));
    } catch (e) {
      setErr(loginErrorMessage(e, lang, true));
      setBusy(false);
    }
  };

  // Forgot PIN: any two of email code, text code, "Yes" on another phone; else the owner approves.
  const forgotPin = async (u) => {
    setErr("");
    try {
      applySession(await runForgotPin(u.id, String(u.name || "").split(" ")[0], lang));
      onLogin(fromProfile(u));
    } catch (e) { if (e?.code !== "check_cancelled") setErr(loginErrorMessage(e, lang, true)); }
  };

  const go = async () => {
    if (!login || !pin) return setErr(lang === "en" ? "Enter email or phone, and PIN." : "Ingresa email o teléfono, y PIN.");
    setBusy(true); setErr("");
    try {
      const val = login.trim().toLowerCase();
      let rows = await withLoginTimeout(signal => sbGet("field_profiles", `email=eq.${encodeURIComponent(val)}&select=id,name,role,email,phone,active,archived`, { signal }));
      if (!rows?.length) {
        const digitsIn = login.trim().replace(/\D/g, "").slice(-10);
        const allProfiles = await withLoginTimeout(signal => sbGet("field_profiles", "select=id,name,role,email,phone,active,archived", { signal }));
        rows = (allProfiles || []).filter(p => p.phone && p.phone.replace(/\D/g, "").slice(-10) === digitsIn);
      }
      const u = rows?.[0];
      if (!u) { setErr(lang === "en" ? "Invalid credentials." : "Credenciales inválidas."); setBusy(false); return; }
      if (u.active === false) { setErr(lang === "en" ? "Account deactivated." : "Cuenta desactivada."); setBusy(false); return; }
      await finishSignIn(await withLoginTimeout(signal => sbAuthSignIn(u.id, pin, signal)), lang);
      onLogin(fromProfile(u));
    } catch (e) {
      setErr(loginErrorMessage(e, lang));
    }
    setBusy(false);
  };

  const langSwitch = (
    <div style={{ display: "flex", gap: 8, justifyContent: "center", marginTop: 14 }}>
      <button className="btn btn-s btn-sm" onClick={() => setLang(lang === "en" ? "es" : "en")}>
        <Icon n="translate" s={14} /> {lang === "en" ? "Español" : "English"}</button>
      <button className="btn btn-s btn-sm" onClick={toggleTheme}>{theme === "dark" ? "☀️ Light" : "🌙 Dark"}</button>
    </div>
  );

  // Fallback: original single-form manual entry (unchanged), used when the
  // picker has no one to show, or the person taps "sign in a different way."
  if (manualMode || people?.length === 0) {
    return (
      <div className={`app${theme === "light" ? " light" : ""}`}><div className="login"><style>{CSS}</style>
        <div className="login-card">
          <div className="logo-mark"><Icon n="briefcase" s={32} c="#fff" /></div>
          <div className="logo-title">GS MASTERS</div>
          <div className="logo-sub">Field App</div>
          <div style={{ marginTop: 32 }}>
            {directoryError && <div role="alert" style={{ color: "var(--red)", fontSize: 13, marginBottom: 18, lineHeight: 1.5 }}>
              {lang === "es" ? "No se pudo cargar la lista de empleados. El servicio puede estar fuera de línea." : "Could not load the employee list. The field service may be offline."}
              <button className="btn btn-s btn-sm btn-full" style={{ marginTop: 10 }}
                onClick={() => { setDirectoryRetry(n => n + 1); setManualMode(false); setErr(""); }}>
                {lang === "es" ? "Volver a intentar" : "Retry employee list"}
              </button>
            </div>}
            <div className="fg"><label className="fl">Email or Phone Number</label>
              <input className="fi" type="text" value={login} onChange={e => setLogin(e.target.value)} placeholder="email or (205) 555-1234" /></div>
            <div className="fg"><label className="fl">PIN</label>
              <input className="fi" type="password" value={pin} onChange={e => setPin(e.target.value)} placeholder="••••" maxLength={6}
                onKeyDown={e => e.key === "Enter" && go()} />
              <p style={{ fontSize: 11, color: "var(--slate)", marginTop: 4 }}>
                {lang === "es" ? "Usa tu correo o número de teléfono" : "Use your email or phone number to sign in"}
              </p></div>
            {err && <p style={{ color: "var(--red)", fontSize: 13, marginBottom: 12 }}>{err}</p>}
            <button className="btn btn-p btn-full" onClick={go} disabled={busy}>{busy ? <span className="spin" /> : t.login}</button>
          </div>
          {people?.length > 0 && (
            <button className="btn btn-s btn-sm btn-full" style={{ marginTop: 10 }} onClick={() => { setManualMode(false); setErr(""); setPin(""); }}>
              {lang === "es" ? "← Elegir mi nombre en su lugar" : "← Pick my name instead"}
            </button>
          )}
          {langSwitch}
        </div>
      </div></div>
    );
  }

  // PIN entry for whoever was tapped in the picker.
  if (picked) {
    return (
      <div className={`app${theme === "light" ? " light" : ""}`}><div className="login"><style>{CSS}</style>
        <div className="login-card">
          <div className="logo-mark" style={{ fontFamily: "'Barlow Condensed'", fontWeight: 800, fontSize: 26 }}>{initials(picked.name)}</div>
          <div className="logo-title" style={{ fontSize: 22 }}>{picked.name}</div>
          <div className="logo-sub">{lang === "es" ? "Ingresa tu PIN" : "Enter your PIN"}</div>
          <div style={{ marginTop: 28 }}>
            <input className="fi" type="password" autoFocus value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="••••" maxLength={6} style={{ textAlign: "center", fontSize: 26, letterSpacing: 8 }}
              onKeyDown={e => e.key === "Enter" && signInAs(picked, pin)} />
            {err && <p style={{ color: "var(--red)", fontSize: 13, margin: "12px 0 0", textAlign: "center" }}>{err}</p>}
            <button className="btn btn-p btn-full" style={{ marginTop: 16 }} onClick={() => signInAs(picked, pin)} disabled={busy}>
              {busy ? <span className="spin" /> : t.login}
            </button>
            <button className="btn btn-s btn-sm btn-full" style={{ marginTop: 10 }} onClick={() => { setPicked(null); setPin(""); setErr(""); }}>
              {lang === "es" ? "← No soy yo" : "← Not me"}
            </button>
            <button className="btn btn-s btn-sm btn-full" style={{ marginTop: 10 }} disabled={busy} onClick={() => forgotPin(picked)}>
              {lang === "es" ? "¿Olvidaste tu PIN?" : "Forgot PIN?"}
            </button>
          </div>
          {langSwitch}
        </div>
      </div></div>
    );
  }

  // Default: name picker. people === null is the loading state.
  return (
    <div className={`app${theme === "light" ? " light" : ""}`}><div className="login"><style>{CSS}</style>
      <div className="login-card" style={{ maxWidth: 420 }}>
        <div className="logo-mark"><Icon n="briefcase" s={32} c="#fff" /></div>
        <div className="logo-title">GS MASTERS</div>
        <div className="logo-sub">{lang === "es" ? "¿Quién eres?" : "Who's this?"}</div>
        <div style={{ marginTop: 24 }}>
          {people === null ? (
            <div style={{ textAlign: "center", padding: "30px 0" }}><span className="spin" /></div>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(84px, 1fr))", gap: 12 }}>
              {people.map(p => (
                <button key={p.id} onClick={() => { setPicked(p); setPin(""); setErr(""); }}
                  style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, background: "none", border: "none", cursor: "pointer", padding: 4 }}>
                  <div style={{ width: 56, height: 56, borderRadius: "50%", background: "linear-gradient(135deg,var(--sky-dim),var(--sky))",
                    display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "'Barlow Condensed'", fontWeight: 800, fontSize: 20, color: "#fff" }}>
                    {initials(p.name)}
                  </div>
                  <span style={{ fontSize: 11, color: "var(--slate)", textAlign: "center", lineHeight: 1.2 }}>{p.name}</span>
                </button>
              ))}
            </div>
          )}
          <button className="btn btn-s btn-sm btn-full" style={{ marginTop: 20 }} onClick={() => { setManualMode(true); setErr(""); }}>
            {lang === "es" ? "Iniciar sesión de otra forma" : "Sign in a different way"}
          </button>
        </div>
        {langSwitch}
      </div>
    </div></div>
  );
}

// Inspections live inside this app (FieldInspections). The field app never
// links into the office app (Scott, 2026-12-07).

// ─── TOP BAR ──────────────────────────────────────────────────────────
function TopBar({ user, onLogout, t, lang, setLang, online, showMenu, menuOpen, setMenuOpen, theme, toggleTheme, onInstall, canSupervise, officeCount, onMessages }) {
  const iconSrc = "/icon-admin.png";
  const installed = isInStandalone();
  return (
    <div className="topbar">
      <div className="tb-brand">
        {showMenu && <button className="btn btn-ghost btn-ic hamburger" onClick={() => setMenuOpen(!menuOpen)} aria-label="Menu">
          <Icon n={menuOpen ? "x" : "menu"} s={18} /></button>}
        <div className="tb-seal" style={{ width:36, height:36, borderRadius:'50%', background:'#123524', flexShrink:0, position:'relative', overflow:'hidden' }}>
          <img src={iconSrc} alt="GSM" style={{ width:44, height:44, position:'absolute', top:-6, left:-4, clipPath:'inset(17% 19% 10% 19% round 5px)' }} />
        </div>
        <div style={{ display:"flex", flexDirection:"column", minWidth:0, lineHeight:1.15 }}>
          <span className="tb-title">GS MASTERS FIELD</span>
          <span className="tb-name-m">{user.name}</span></div></div>
      <div className="tb-right">
        {/* Inspection Center lives in the menu (admin side menu / supervisor bottom bar), never here:
            a text button in this bar pushed the hamburger off phone screens (Scott, 2026-12-07). */}
        {canSupervise && <button className="btn btn-ghost btn-sm btn-ic" onClick={onMessages} title="Office Messages"
          style={{ position:"relative", color: officeCount ? "var(--sky2)" : "var(--slate)" }}>
          <Icon n="message" s={19} />
          {officeCount > 0 && <span style={{ position:"absolute", top:-5, right:-7, minWidth:17, height:17, padding:"0 4px", borderRadius:9, background:"var(--red)", color:"#fff", fontSize:10, fontWeight:800, display:"flex", alignItems:"center", justifyContent:"center", border:"2px solid var(--steel)" }}>{officeCount > 99 ? "99+" : officeCount}</span>}
        </button>}
        <span className={`net-dot ${online ? "net-on" : "net-off"}`}>
          <Icon n={online ? "wifi" : "wifiOff"} s={12} /> <span className="net-txt">{online ? t.online : t.offline}</span></span>
        {!installed && (
          <button className="btn btn-s btn-sm" onClick={onInstall} title={lang === "es" ? "Agregar a pantalla de inicio" : "Add to Home Screen"}
            style={{ fontWeight: 700, color: "var(--sky2)", borderColor: "rgba(59,130,246,.4)" }}>
            📲 <span className="tb-btn-txt">{lang === "es" ? "Instalar" : "Install"}</span>
          </button>
        )}
        <button className={`btn btn-ghost btn-sm btn-ic${showMenu ? " tb-theme-menu" : ""}`} onClick={toggleTheme} title={theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"}
          style={{ fontSize: 15 }}>{theme === "dark" ? "☀️" : "🌙"}</button>
        <button className="btn btn-s btn-sm" onClick={() => setLang(lang === "en" ? "es" : "en")}>
          <Icon n="translate" s={14} /> {lang === "en" ? "ES" : "EN"}</button>
        <span className="muted tb-name" style={{ fontSize: 13 }}>{user.name}</span>
        <span className={`badge badge-${user.role}`}>{user.role}</span>
        <button className="btn btn-ghost btn-sm btn-ic" onClick={onLogout}><Icon n="logout" s={16} /></button>
      </div>
    </div>
  );
}

// ─── ADMIN ────────────────────────────────────────────────────────────
function Admin(props) {
  const { t, tab, setTab, menuOpen, setMenuOpen, officeCount } = props;
  const [statusFilter, setStatusFilter] = useState("all");
  const [selectedJobId, setSelectedJobId] = useState(null);
  const [moreOpen, setMoreOpen] = useState(false);
  // Grouped into short sections (scheduling flow review, 2026-12-09).
  const nav = [
    { sec: "Today",        k: "dash",     i: "home",      l: "Dashboard"    },
    { sec: "Today",        k: "messages", i: "message",   l: `Messages${officeCount ? ` (${officeCount})` : ""}` },
    { sec: "Today",        k: "dispatch", i: "pin",       l: "Dispatch"     },
    { sec: "Today",        k: "activity", i: "report",    l: "Live Activity" },
    { sec: "Work",         k: "tasks",    i: "tasks",     l: t.tasks        },
    { sec: "Work",         k: "cal",      i: "calendar",  l: "Calendar"     },
    { sec: "Work",         k: "insp",     i: "report",    l: "Inspections"  },
    { sec: "Work",         k: "archive",  i: "archive",   l: "Archive"      },
    { sec: "Jobs & Crew",  k: "jobs",     i: "briefcase", l: "Jobs"         },
    { sec: "Jobs & Crew",  k: "sched",    i: "calendar",  l: "Job Schedules" },
    { sec: "Jobs & Crew",  k: "crew",     i: "users",     l: "Crew"         },
    { sec: "Jobs & Crew",  k: "hours",    i: "calendar",  l: "Hours"        },
    { sec: "Jobs & Crew",  k: "qr",       i: "pin",       l: "QR Codes"     },
    { sec: "Records",      k: "report",   i: "report",    l: "Reports"      },
    { sec: "Records",      k: "receipts", i: "receipt",   l: t.receipts     },
    { sec: "Records",      k: "photos",   i: "photo",     l: "Photos"       },
    { sec: "Setup",        k: "field",    i: "pin",       l: "📱 Field Mode" },
    { sec: "Setup",        k: "set",      i: "settings",  l: "Settings"     },
    { sec: "Setup",        k: "theme",    i: "settings",  l: props.theme === "dark" ? "☀️ Light Mode" : "🌙 Dark Mode", mobileOnly: true },
  ];
  const pick = k => {
    if (k === "theme") { props.toggleTheme?.(); return; }
    setTab(k); setStatusFilter("all"); setMenuOpen(false);
  };
  const navTo = (destTab, filter) => { setTab(destTab); setStatusFilter(filter); setMenuOpen(false); };
  const openJobDetail = (jobId) => { setSelectedJobId(jobId); setTab("jobdetail"); setMenuOpen(false); };
  return (
    <div className="layout">
      {menuOpen && <div className="side-scrim" onClick={() => setMenuOpen(false)} />}
      <div className={`side ${menuOpen ? "side-open" : ""}`}>
        {(() => { const daily = ["dash","tasks","dispatch","messages","receipts"];
          const dailyNav = daily.map(k => nav.find(n => n.k === k)).filter(Boolean);
          const moreNav = nav.filter(n => !daily.includes(n.k));
          const showMore = moreOpen || moreNav.some(n => n.k === tab);
          const item = n => <div key={n.k} className={`nav ${tab === n.k ? "on" : ""}${n.mobileOnly ? " nav-mobile-only" : ""}`} onClick={() => pick(n.k)}>
            <Icon n={n.i} s={21} /> {n.l}</div>;
          return <>{dailyNav.map(item)}
            <div className="nav nav-more" onClick={() => setMoreOpen(o => !o)}><Icon n="menu" s={21} /> More {showMore ? "▾" : "▸"}</div>
            {showMore && moreNav.map((n, idx) => <Fragment key={n.k}>
              {(idx === 0 || moreNav[idx - 1].sec !== n.sec) && <div className="nav-sec">{n.sec}</div>}
              {item(n)}</Fragment>)}</>; })()}</div>
      <div className="content">
        {tab !== "dash" && <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 14 }}>
          <button className="btn scan-gold" onClick={() => requestReceiptScan(pick)}><Icon n="receipt" s={15} /> Scan receipt</button></div>}
        {tab === "dash"     && <Dash {...props} navTo={navTo} setTab={setTab} openJobDetail={openJobDetail} mats={props.mats} setMats={props.setMats} />}
        {tab === "messages" && <OfficeMessages {...props} />}
        {tab === "insp"     && <FieldInspections {...props} />}
        {tab === "sched"    && <FieldSchedule jobs={props.jobs} lang={props.lang} />}
        {tab === "dispatch" && <AdminDispatch {...props} />}
        {tab === "activity" && <AdminActivity {...props} />}
        {tab === "tasks"    && <AdminTasks {...props} statusFilter={statusFilter} setStatusFilter={setStatusFilter} />}
        {tab === "archive"  && <AdminArchive {...props} />}
        {tab === "cal"      && <Calendar {...props} />}
        {tab === "report"   && <Report {...props} />}
        {tab === "receipts" && <AdminReceipts {...props} />}
        {tab === "photos"   && <AdminPhotos {...props} />}
        {tab === "jobs"     && <Jobs {...props} />}
        {tab === "crew"     && <CrewMgmt {...props} />}
        {tab === "hours"    && <AdminHours {...props} />}
        {tab === "qr"       && <AdminQRCodes {...props} />}
        {tab === "set"      && <Settings {...props} />}
        {tab === "field"    && <AdminFieldMode {...props} />}
        {tab === "jobdetail"&& <JobDetail {...props} selectedJobId={selectedJobId} setTab={setTab} />}
      </div>
    </div>
  );
}

// ── Field Inspections ─────────────────────────────────────────────────────
// The field app's OWN inspections screen (Scott, 2026-12-07). It never opens
// the office app: it talks only to GSM Builder's field-inspections function,
// which reads/writes the same inspection records as the office Inspection
// Center. Notes go both ways; marking an item done shows in the office at once.
const FIELD_INSPECTIONS_FN = "https://app.gsmastersinc.com/.netlify/functions/field-inspections";
async function fieldInspectionsRequest(options = {}) {
  const res = await fnFetch(FIELD_INSPECTIONS_FN, { ...options, headers: { "Content-Type": "application/json", ...(options.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `Inspections unavailable (${res.status})`);
  return data;
}
function FieldInspections({ lang }) {
  const es = lang === "es";
  const [list, setList] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [open, setOpen] = useState("");
  const [noteText, setNoteText] = useState({});
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    if (document.hidden || !_authToken) return;
    try { const data = await fieldInspectionsRequest(); setList(data.inspections || []); setError(""); }
    catch (err) { setError(err.message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => {
    load();
    const timer = setInterval(load, 30000);
    document.addEventListener("visibilitychange", load);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [load]);

  const act = async (key, body, okMsg) => {
    if (busy) return false;
    setBusy(key); setError(""); setNotice("");
    try { const out = await fieldInspectionsRequest({ method: "POST", body: JSON.stringify(body) }); setNotice(out.message || okMsg); await load(); return true; }
    catch (err) { setError(err.message); return false; }
    finally { setBusy(""); }
  };
  const sendNote = async insp => {
    const body = String(noteText[insp.id] || "").trim();
    if (!body) return;
    if (await act("note:" + insp.id, { action: "add_note", inspection_id: insp.id, body }, "Note sent to the office."))
      setNoteText(prev => ({ ...prev, [insp.id]: "" }));
  };
  const statusLabel = s => ({ new: es ? "Nueva" : "New", draft: es ? "En revisión" : "Office reviewing", dispatching: es ? "Enviando" : "Sending to subs",
    dispatched: es ? "Con subcontratistas" : "With subs", ready: es ? "Lista para reinspección" : "Ready for reinspection",
    reinspection_requested: es ? "Reinspección pedida" : "Reinspection requested" }[s] || s);
  const when = d => d ? new Date(d).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
  const fromColor = f => f === "Office" ? "var(--accent)" : f === "Field" ? "var(--sky2)" : "var(--slate)";
  const banner = (text, ok) => <div style={{ padding: "10px 13px", marginBottom: 14, borderRadius: 9, fontSize: 13,
    color: ok ? "var(--green)" : "var(--red)", background: ok ? "rgba(16,185,129,.12)" : "rgba(239,68,68,.1)",
    border: `1px solid ${ok ? "rgba(16,185,129,.3)" : "rgba(239,68,68,.3)"}` }}>{text}</div>;

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 6 }}>
        <h2 className="h2">{es ? "Inspecciones" : "Inspections"}</h2>
        <button className="btn btn-s btn-sm" onClick={load}>{es ? "Actualizar" : "Refresh"}</button>
      </div>
      <p className="muted" style={{ fontSize: 13, marginBottom: 16 }}>
        {es ? "Las mismas inspecciones que ve la oficina. Las notas van y vienen." : "Same inspections the office sees. Notes go both ways."}
      </p>
      {notice && banner(notice, true)}
      {error && banner(error, false)}
      {loading ? <div className="empty"><span className="spin" /></div> : list.length === 0 ? (
        <div className="empty"><Icon n="report" s={28} /><p>{es ? "No hay inspecciones abiertas." : "No open inspections."}</p></div>
      ) : list.map(insp => {
        const isOpen = open === insp.id;
        const openItems = insp.items.filter(i => !i.done).length;
        return (
          <div className="card" key={insp.id} style={{ marginBottom: 14, borderLeft: `4px solid ${openItems ? "var(--red)" : "var(--green)"}` }}>
            <div className="flexb" style={{ gap: 12, alignItems: "flex-start", cursor: "pointer" }} onClick={() => setOpen(isOpen ? "" : insp.id)}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: .7, textTransform: "uppercase", color: "var(--sky2)" }}>{insp.job_name || insp.job_id || (es ? "Sin trabajo" : "No job")}</div>
                <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 19, fontWeight: 800, marginTop: 2 }}>{insp.type || (es ? "Inspección" : "Inspection")}</div>
                <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>{[insp.date, insp.result_label, statusLabel(insp.status)].filter(Boolean).join(" · ")}</div>
              </div>
              <div style={{ textAlign: "right", fontSize: 12, whiteSpace: "nowrap" }}>
                <div style={{ fontWeight: 800, color: openItems ? "var(--red)" : "var(--green)" }}>{openItems ? `${openItems} ${es ? "abiertas" : "open"}` : (es ? "Todo listo" : "All done")}</div>
                <div className="muted">{insp.notes.length} {es ? "notas" : "notes"} {isOpen ? "▲" : "▼"}</div>
              </div>
            </div>
            {isOpen && (
              <div style={{ marginTop: 12 }}>
                {insp.job_address && <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>📍 {insp.job_address}</div>}
                {insp.agency_phone && <a className="btn btn-s btn-sm" href={`tel:${insp.agency_phone.replace(/\D/g, "")}`} style={{ textDecoration: "none", marginBottom: 10 }}>📞 {es ? "Llamar inspector" : "Call inspector"}{insp.agency ? ` (${insp.agency})` : ""}</a>}
                {insp.fail_note && <div style={{ margin: "8px 0", padding: "10px 12px", borderRadius: 9, background: "rgba(255,255,255,.045)", fontSize: 13, whiteSpace: "pre-wrap" }}>{insp.fail_note}</div>}
                <div style={{ fontWeight: 800, fontSize: 13, margin: "12px 0 6px" }}>{es ? "Correcciones" : "Corrections"}</div>
                {insp.items.length === 0 && <div className="muted" style={{ fontSize: 13 }}>{es ? "La oficina aún no ha listado correcciones." : "The office hasn't listed corrections yet."}</div>}
                {insp.items.map(item => (
                  <div key={item.id} style={{ display: "flex", gap: 10, alignItems: "flex-start", padding: "9px 0", borderTop: "1px solid rgba(255,255,255,.07)" }}>
                    <button className={`btn btn-sm ${item.done ? "btn-s" : "btn-p"}`} disabled={!!busy} style={{ minWidth: 86, justifyContent: "center" }}
                      onClick={() => act("item:" + item.id, { action: "set_item", inspection_id: insp.id, item_id: item.id, done: !item.done })}>
                      {busy === "item:" + item.id ? <span className="spin" /> : item.done ? (es ? "↺ Reabrir" : "↺ Reopen") : (es ? "✓ Hecho" : "✓ Done")}
                    </button>
                    <div style={{ fontSize: 14, lineHeight: 1.45, textDecoration: item.done ? "line-through" : "none", opacity: item.done ? .6 : 1 }}>
                      {item.detail}
                      {item.sub && <div className="muted" style={{ fontSize: 11 }}>{item.sub}</div>}
                    </div>
                  </div>
                ))}
                <div style={{ fontWeight: 800, fontSize: 13, margin: "14px 0 6px" }}>{es ? "Notas" : "Notes"}</div>
                {insp.notes.length === 0 && <div className="muted" style={{ fontSize: 13, marginBottom: 8 }}>{es ? "Sin notas todavía." : "No notes yet."}</div>}
                {insp.notes.map(n => (
                  <div key={n.id} style={{ padding: "9px 11px", marginBottom: 7, borderRadius: 9, background: "rgba(255,255,255,.045)", borderLeft: `3px solid ${fromColor(n.from)}` }}>
                    <div style={{ fontSize: 11, fontWeight: 800, color: fromColor(n.from) }}>
                      {n.from === "Office" ? (es ? "Oficina" : "Office") : `${n.from === "Field" ? (es ? "Campo" : "Field") : "Sub"} · ${n.name}`}
                      <span className="muted" style={{ fontWeight: 400, marginLeft: 6 }}>{when(n.created_at)}</span>
                    </div>
                    {n.kind === "material" && <div style={{ fontSize: 12, fontWeight: 800, color: n.handled ? "var(--green)" : "var(--red)" }}>{n.handled ? (es ? "Material resuelto" : "Material handled") + (n.handled_note ? `: ${n.handled_note}` : "") : (es ? "⚠ NECESITA MATERIAL" : "⚠ NEEDS MATERIAL")}</div>}
                    {n.body && <div style={{ fontSize: 14, whiteSpace: "pre-wrap", marginTop: 2 }}>{n.body}</div>}
                    {n.photo_url && <a href={n.photo_url} target="_blank" rel="noreferrer"><img src={n.photo_url} alt="" style={{ maxWidth: "100%", maxHeight: 220, borderRadius: 8, marginTop: 6 }} /></a>}
                  </div>
                ))}
                <textarea className="fi" rows={3} value={noteText[insp.id] || ""} onChange={e => setNoteText(prev => ({ ...prev, [insp.id]: e.target.value }))}
                  placeholder={es ? "Nota para la oficina…" : "Note to the office…"} style={{ resize: "vertical", fontFamily: "inherit", marginTop: 4 }} />
                <button className="btn btn-p" style={{ marginTop: 8 }} disabled={!String(noteText[insp.id] || "").trim() || !!busy} onClick={() => sendNote(insp)}>
                  {busy === "note:" + insp.id ? <span className="spin" /> : <><Icon n="message" s={14} /> {es ? "Enviar nota" : "Send Note"}</>}
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ─── JOB SCHEDULE (admins + supervisors) ───────────────────────────────
// The job's Gantt schedule from the office app, read through
// /.netlify/functions/job-schedule with this user's own sign-in. Supervisors
// mark a step started, done or a day behind; everything after it moves.
let _schedPickJob = ""; // JobDetail's Schedule button opens this tab on its job
async function scheduleRequest(body) {
  const res = await fnFetch("/.netlify/functions/job-schedule", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Schedule request failed");
  return data;
}
function FieldSchedule({ jobs, lang }) {
  const es = lang === "es";
  const linked = jobs.filter(j => j.gsmJobId && j.status !== "closed");
  const [jobId, setJobId] = useState(() => { const pick = _schedPickJob; _schedPickJob = ""; return pick || (linked.length === 1 ? linked[0].gsmJobId : ""); });
  const [v, setV] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const load = useCallback(async () => {
    if (!jobId) { setV(null); return; }
    setError(""); setBusy("load");
    try { setV(await scheduleRequest({ action: "get", jobId })); } catch (e) { setError(e.message); setV(null); }
    setBusy("");
  }, [jobId]);
  useEffect(() => { load(); }, [load]);
  const short = iso => iso ? new Date(iso + "T12:00:00").toLocaleDateString(es ? "es-US" : "en-US", { month: "short", day: "numeric" }) : "";
  const act = async (st, op) => {
    const words = { start: es ? "empezó hoy" : "started today", done: es ? "terminó hoy" : "done today", delay: es ? "un día atrasado" : "1 day behind" }[op];
    if (!window.confirm(`${st.name}: ${words}?`)) return;
    setBusy(st.id + op); setError("");
    try { setV(await scheduleRequest({ action: "step", jobId, updatedAt: v.updatedAt, op, stepId: st.id, days: 1, reason: es ? "Atrasado (campo)" : "Behind (field)" })); }
    catch (e) { setError(e.message); if (/changed|cambi/i.test(e.message)) load(); }
    setBusy("");
  };
  const c = v && v.computed;
  const first = c && c.steps.length ? c.steps.reduce((m, s) => (s.start && s.start < m ? s.start : m), c.finish || "9999") : "";
  const span = c && first && c.finish ? Math.max(1, (Date.parse(c.finish) - Date.parse(first)) / 864e5 + 1) : 1;
  const pos = iso => Math.max(0, Math.min(100, (Date.parse(iso) - Date.parse(first)) / 864e5 / span * 100));
  return (
    <div>
      <h2 className="h2" style={{ fontSize: 22, marginBottom: 10 }}>{es ? "Cronograma de la obra" : "Job schedule"}</h2>
      {!linked.length && <div className="empty"><p>{es ? "Ninguna obra está ligada a GSM Builder." : "No jobs are linked to GSM Builder yet."}</p></div>}
      {!!linked.length && (
        <select className="fi" value={jobId} onChange={e => setJobId(e.target.value)} style={{ marginBottom: 12 }}>
          <option value="">{es ? "Escoge una obra…" : "Pick a job…"}</option>
          {linked.map(j => <option key={j.id} value={j.gsmJobId}>{j.name}</option>)}
        </select>
      )}
      {error && <div style={{ color: "var(--red)", fontSize: 13, marginBottom: 10 }}>{error}</div>}
      {busy === "load" && <div className="muted" style={{ fontSize: 13 }}>{es ? "Cargando…" : "Loading…"}</div>}
      {v && !v.schedule && <div className="empty"><p>{es ? "Esta obra todavía no tiene cronograma. La oficina lo empieza." : "This job has no schedule yet. The office starts it."}</p></div>}
      {c && (
        <div>
          <div className="muted" style={{ fontSize: 13, marginBottom: 10 }}>
            {(es ? "Termina " : "Finish ") + short(c.finish)}{c.lateDays > 0 ? ` · ${c.lateDays} ${es ? "días tarde" : "days late"}` : ""}
          </div>
          {c.steps.map(st => (
            <div key={st.id} className="card" style={{ padding: 12, marginBottom: 8, opacity: st.status === "done" ? .6 : 1 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <div style={{ fontWeight: 700, fontSize: 14 }}>{st.status === "done" ? "✓ " : st.status === "active" ? "▶ " : ""}{st.name}</div>
                <div className="muted" style={{ fontSize: 12, whiteSpace: "nowrap" }}>{short(st.start)} – {short(st.finish)}</div>
              </div>
              {st.sub && <div className="muted" style={{ fontSize: 12 }}>{st.sub.name}</div>}
              <div style={{ position: "relative", height: 6, background: "var(--border)", borderRadius: 3, margin: "8px 0" }}>
                {st.start && <div style={{ position: "absolute", left: pos(st.start) + "%", width: Math.max(2, pos(st.finish) - pos(st.start) + 100 / span) + "%", top: 0, bottom: 0, borderRadius: 3,
                  background: st.status === "done" ? "var(--green)" : st.status === "active" ? "var(--accent)" : "var(--sky)" }} />}
              </div>
              {st.status !== "done" && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {st.status === "upcoming" && <button className="btn btn-s btn-sm" disabled={!!busy} onClick={() => act(st, "start")}>{es ? "Empezó hoy" : "Started today"}</button>}
                  <button className="btn btn-p btn-sm" disabled={!!busy} onClick={() => act(st, "done")}>{es ? "Terminó hoy" : "Done today"}</button>
                  <button className="btn btn-s btn-sm" disabled={!!busy} onClick={() => act(st, "delay")}>{es ? "1 día atrasado" : "1 day behind"}</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function OfficeMessages({ user, setOfficeCount }) {
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [replyText, setReplyText] = useState({});
  const [sending, setSending] = useState("");
  const [notice, setNotice] = useState("");
  const [notificationPermission, setNotificationPermission] = useState(() => ("Notification" in window ? Notification.permission : "unsupported"));

  const load = useCallback(async () => {
    if (document.hidden || !_authToken) return;
    try {
      const data = await officeMessageRequest();
      const items = data.messages || [];
      setMessages(items);
      setOfficeCount?.(items.length);
      setError("");
    } catch (err) { setError(err.message); }
    finally { setLoading(false); }
  }, [setOfficeCount]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 15000);
    document.addEventListener("visibilitychange", load);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [load]);

  const enableNotifications = async () => {
    await registerPush(user.id);
    setNotificationPermission("Notification" in window ? Notification.permission : "unsupported");
    setNotice(Notification.permission === "granted" ? "Phone notifications enabled." : "Notifications were not enabled. Check this app's phone settings.");
  };

  const sendReply = async message => {
    const body = String(replyText[message.id] || "").trim();
    if (!body || sending) return;
    setSending(message.id); setError(""); setNotice("");
    try {
      await officeMessageRequest({ method: "POST", body: JSON.stringify({ kind: message.kind, id: message.id, requestId: message.requestId, body }) });
      setReplyText(previous => ({ ...previous, [message.id]: "" }));
      setNotice(`Reply sent to ${message.sender || "sender"}.`);
      await load();
    } catch (err) { setError(err.message); }
    finally { setSending(""); }
  };

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 6 }}>
        <h2 className="h2">Office Messages</h2>
        <button className="btn btn-s btn-sm" onClick={load}>Refresh</button>
      </div>
      <p className="muted" style={{ fontSize:13, marginBottom:16 }}>Bid Room and Client Portal questions. Reply here or open the full room.</p>
      {notificationPermission !== "granted" && notificationPermission !== "unsupported" && (
        <button className="btn btn-p btn-full" onClick={enableNotifications} style={{ justifyContent:"center", marginBottom:16 }}>
          🔔 Enable Phone Notifications
        </button>
      )}
      {notice && <div style={{ padding:"10px 13px", marginBottom:14, borderRadius:9, color:"var(--green)", background:"rgba(16,185,129,.12)", border:"1px solid rgba(16,185,129,.3)", fontSize:13 }}>{notice}</div>}
      {error && <div style={{ padding:"10px 13px", marginBottom:14, borderRadius:9, color:"var(--red)", background:"rgba(239,68,68,.1)", border:"1px solid rgba(239,68,68,.3)", fontSize:13 }}>{error}</div>}
      {loading ? <div className="empty"><span className="spin" /></div> : messages.length === 0 ? (
        <div className="empty"><Icon n="message" s={28} /><p>No messages need attention.</p></div>
      ) : messages.map(message => (
        <div className="card" key={`${message.kind}:${message.id}`} style={{ marginBottom:14, borderLeft:`4px solid ${message.kind === "bid" ? "var(--accent)" : "var(--sky2)"}` }}>
          <div className="flexb" style={{ gap:12, alignItems:"flex-start" }}>
            <div style={{ minWidth:0 }}>
              <div style={{ fontSize:11, fontWeight:800, letterSpacing:.7, textTransform:"uppercase", color:message.kind === "bid" ? "var(--accent)" : "var(--sky2)" }}>{message.source}</div>
              <div style={{ fontFamily:"'Barlow Condensed'", fontSize:19, fontWeight:800, marginTop:2 }}>{message.title}</div>
              <div className="muted" style={{ fontSize:12, marginTop:2 }}>{message.meta}</div>
            </div>
            <div className="muted" style={{ fontSize:10, whiteSpace:"nowrap" }}>{message.createdAt ? new Date(message.createdAt).toLocaleString([], { month:"short", day:"numeric", hour:"numeric", minute:"2-digit" }) : ""}</div>
          </div>
          <div style={{ margin:"13px 0", padding:"12px 13px", borderRadius:9, background:"rgba(255,255,255,.045)", lineHeight:1.5, whiteSpace:"pre-wrap", fontSize:14 }}>{message.body}</div>
          <textarea className="fi" rows={3} value={replyText[message.id] || ""} onChange={event => setReplyText(previous => ({ ...previous, [message.id]: event.target.value }))} placeholder={`Reply to ${message.sender || "sender"}…`} style={{ resize:"vertical", fontFamily:"inherit" }} />
          <div style={{ display:"flex", gap:8, marginTop:9, flexWrap:"wrap" }}>
            <button className="btn btn-p" disabled={!String(replyText[message.id] || "").trim() || sending === message.id} onClick={() => sendReply(message)}>
              {sending === message.id ? <span className="spin" /> : <><Icon n="message" s={14} /> Send Reply</>}
            </button>
            <a className="btn btn-s" href={message.href} target="_blank" rel="noreferrer" style={{ textDecoration:"none" }}>Open Full Room ↗</a>
          </div>
        </div>
      ))}
    </div>
  );
}

// Birmingham, AL -- just a sane default center when nobody's checked in
// yet with a location on file. Not claimed as any specific address.
const DEFAULT_MAP_CENTER = [33.5207, -86.8025];

function CrewMap({ onSite, crewName, jobName, jobs }) {
  const [expanded, setExpanded] = useState(false);
  const pinned = onSite.filter(c => c.latIn && c.lngIn);
  const noLoc = onSite.filter(c => !(c.latIn && c.lngIn));
  const jobPins = jobs.filter(j => j.status !== "closed" && j.lat && j.lng);
  const center = pinned.length
    ? [pinned.reduce((s, c) => s + c.latIn, 0) / pinned.length, pinned.reduce((s, c) => s + c.lngIn, 0) / pinned.length]
    : jobPins.length ? [jobPins[0].lat, jobPins[0].lng] : DEFAULT_MAP_CENTER;

  return (
    <>
      <div className="card fade" style={{ marginBottom: 20, padding: 0, overflow: "hidden" }}>
        <div className="flexb" style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
          <span style={{ fontWeight: 700, fontSize: 15 }}>🗺️ Crew Map</span>
          <button onClick={() => setExpanded(true)}
            style={{ fontSize: 11, fontWeight: 700, color: "var(--sky2)", background: "none", border: "none", cursor: "pointer" }}>
            Expand ⤢
          </button>
        </div>
        {noLoc.length > 0 && flagsMissingLocation() && (
          <div data-testid="map-no-location" style={{ padding: "8px 16px", fontSize: 12, color: "var(--orange)", borderBottom: "1px solid var(--border)" }}>
            ⚠ {noLoc.length} on site with no clock-in location: {noLoc.map(c => `${crewName(c.crewId)} (${locStatusLabel(c.locIn)})`).join(", ")}
          </div>
        )}
        {pinned.length === 0
          ? <div className="muted" style={{ fontSize: 13, padding: "16px" }}>No one currently checked in with a location on file.</div>
          : <div style={{ height: 200 }}>
              <MapContainer center={center} zoom={11} style={{ height: "100%", width: "100%" }} scrollWheelZoom={false}>
                <TileLayer attribution='&copy; OpenStreetMap contributors' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
                {pinned.map(c => (
                  <Marker key={c.id} position={[c.latIn, c.lngIn]}>
                    <Popup>{crewName(c.crewId)}<br />{jobName(c.jobId)}<br /><span style={{ fontSize: 11, color: "#666" }}>checked in {new Date(c.checkIn).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></Popup>
                  </Marker>
                ))}
              </MapContainer>
            </div>
        }
      </div>

      {expanded && (
        <div style={{ position: "fixed", inset: 0, zIndex: 5000, background: "rgba(0,0,0,.6)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
          onClick={() => setExpanded(false)}>
          <div style={{ background: "var(--card, #1a1a2e)", borderRadius: 12, width: "100%", maxWidth: 900, height: "80vh", display: "flex", flexDirection: "column", overflow: "hidden" }}
            onClick={e => e.stopPropagation()}>
            <div className="flexb" style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
              <span style={{ fontWeight: 700, fontSize: 15 }}>🗺️ Crew Map — {pinned.length} on site</span>
              <button onClick={() => setExpanded(false)} style={{ fontSize: 13, fontWeight: 700, color: "var(--slate)", background: "none", border: "none", cursor: "pointer" }}>✕ Close</button>
            </div>
            <div style={{ flex: 1 }}>
              <MapContainer center={center} zoom={12} style={{ height: "100%", width: "100%" }}>
                <TileLayer attribution='&copy; OpenStreetMap contributors' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
                {pinned.map(c => (
                  <Marker key={c.id} position={[c.latIn, c.lngIn]}>
                    <Popup>{crewName(c.crewId)}<br />{jobName(c.jobId)}<br /><span style={{ fontSize: 11, color: "#666" }}>checked in {new Date(c.checkIn).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></Popup>
                  </Marker>
                ))}
              </MapContainer>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function Dash({ tasks, setTasks, jobs, users, receipts, mats, setMats, setTab, navTo, openJobDetail, settings, logs, setLogs, signoffs, setSignoffs, user, theme, toggleTheme }) {
  const today = localDate();
  const [checkins, setCheckins] = useState([]);
  const [checkinLoading, setCheckinLoading] = useState(true);
  const [issues, setIssues] = useState([]);
  const [replyOpen, setReplyOpen] = useState(null);
  const [replyText, setReplyText] = useState("");

  const loadCheckins = () =>
    sbGet("field_checkins", `work_date=eq.${today}&order=check_in.asc`)
      .then(rows => { if (rows) setCheckins(rows.map(fromCheckin)); })
      .catch(() => {})
      .finally(() => setCheckinLoading(false));

  const loadIssues = () =>
    sbGet("field_logs", `log_date=eq.${today}&text_en=ilike.*ISSUE*&order=created_at.desc`)
      .then(rows => { if (rows) setIssues(rows); })
      .catch(() => {});

  const clockOutCrew = async (ci) => {
    const now = new Date();
    const hrs = Math.round(((now - new Date(ci.checkIn)) / 3600000) * 100) / 100;
    setCheckins(p => p.map(c => c.id === ci.id ? { ...c, checkOut: now.toISOString(), hours: hrs } : c));
    try { await sbFetch(`field_checkins?id=eq.${ci.id}`, { method: "PATCH", body: JSON.stringify({ check_out: now.toISOString(), hours: hrs }), prefer: "return=minimal" }); } catch {}
  };

  const pendingMats = (mats || []).filter(m => !m.fulfilled);

  const fulfillMat = async (id) => {
    setMats(p => p.map(m => m.id === id ? { ...m, fulfilled: true } : m));
    try { await sbFetch(`field_material_requests?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ fulfilled: true }), prefer: "return=minimal" }); } catch {}
    const m = (mats || []).find(x => x.id === id);
    const crewPhone = m && users.find(u => u.id === m.crewId)?.phone;
    if (crewPhone) {
      const j = m ? jobs.find(x => x.id === m.jobId)?.name : "";
      fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: crewPhone, body: `🔧 Your material request has been fulfilled: "${m.en}"${j ? " — " + j : ""}. Check the job site. — G.S. Masters` }) }).catch(() => {});
    }
  };

  const resolveIssue = async (id) => {
    setIssues(p => p.map(i => i.id === id ? { ...i, resolved: true } : i));
    try { await sbFetch(`field_logs?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ resolved: true }), prefer: "return=minimal" }); } catch {}
  };

  const sendReply = async (issue) => {
    if (!replyText.trim()) return;
    const reply = replyText.trim();
    setIssues(p => p.map(i => i.id === issue.id ? { ...i, admin_reply: reply } : i));
    setReplyOpen(null);
    setReplyText("");
    try { await sbFetch(`field_logs?id=eq.${issue.id}`, { method: "PATCH", body: JSON.stringify({ admin_reply: reply }), prefer: "return=minimal" }); } catch {}
    const crewMember = users.find(u => u.id === issue.crewId);
    if (crewMember?.phone) {
      const crewFirstName = crewMember.name?.split(" ")[0] || "Crew";
      const smsBody = `Hi ${crewFirstName}, Admin replied to your issue: "${reply}" — GS Masters Field App`;
      fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: crewMember.phone, body: smsBody }) }).catch(() => {});
    }
    sendPush([issue.crewId], "💬 Admin Reply", reply.slice(0, 100), "/?log=1");
  };

  useEffect(() => {
    loadCheckins();
    loadIssues();
    const iv = setInterval(() => { loadCheckins(); loadIssues(); }, 90000);
    return () => clearInterval(iv);
  }, []);

  const crewName = id => users.find(u => u.id === id)?.name || "Unknown";
  const jobName  = id => jobs.find(j => j.id === id)?.name  || id;
  const fmt = ts => ts ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";

  const onSite = checkins.filter(c => !c.checkOut);
  const activeJobs = jobs.filter(j => j.status !== "closed");
  const done    = tasks.filter(t => t.status === "done").length;
  const overdue = tasks.filter(t => t.status === "pending" && t.dueDate && t.dueDate < today).length;
  const pending = tasks.filter(t => t.status === "pending" && (!t.dueDate || t.dueDate >= today)).length;

  return (
    <div>
      <div className="fade" style={{ display: "flex", alignItems: "flex-start", gap: 12, marginBottom: 14 }}>
        <div style={{ flex: 1 }}>
          <h2 className="h2">Dashboard</h2>
          <div className="muted">{new Date().toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })}</div>
        </div>
        <div className="ld-toggle" title="Light / Dark">
          <button className={theme === "light" ? "on" : ""} onClick={() => theme !== "light" && toggleTheme?.()}>L</button>
          <button className={theme !== "light" ? "on" : ""} onClick={() => theme === "light" && toggleTheme?.()}>D</button>
        </div>
      </div>
      {/* ── WHO'S CLOCKED IN (Scott: first thing on admin dashboard) ────────────────────────────────── */}
      <div className="card fade" style={{ marginBottom: 20, border: onSite.length > 0 ? "1px solid rgba(16,185,129,.4)" : "1px solid var(--border)" }}>
        <div className="flexb" style={{ marginBottom: checkins.length > 0 ? 14 : 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontWeight: 800, fontSize: 19, color: onSite.length > 0 ? "var(--green)" : "var(--silver)" }}>
              {onSite.length > 0 ? "●" : "○"} Who's Clocked In
            </span>
            {onSite.length > 0 && (
              <span style={{ background: "rgba(16,185,129,.18)", color: "var(--green)", fontWeight: 800, fontSize: 12, padding: "2px 8px", borderRadius: 20, fontFamily: "'Barlow Condensed'" }}>
                {onSite.length} on site
              </span>
            )}
          </div>
          <button onClick={loadCheckins} title="Refresh"
            style={{ background: "none", border: "none", color: "var(--slate)", fontSize: 14, cursor: "pointer", padding: "2px 8px", lineHeight: 1 }}>↻</button>
        </div>

        {checkinLoading
          ? <div style={{ padding: "14px 0", textAlign: "center" }}><span className="spin" style={{ width: 20, height: 20, display: "inline-block" }} /></div>
          : checkins.length === 0
            ? <div className="muted" style={{ fontSize: 13 }}>No check-ins yet today.</div>
            : <div style={{ display: "flex", flexDirection: "column", gap: 0 }}>
                {/* Header row */}
                <div className="clock-heading" style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr) 62px 64px 36px 84px", gap: "0 8px", padding: "0 4px 8px", borderBottom: "1px solid var(--border)", marginBottom: 8 }}>
                  {["Name","Job","In","Out","Hrs",""].map(h => (
                    <div key={h} style={{ fontSize: 10, fontWeight: 700, color: "var(--slate)", textTransform: "uppercase", letterSpacing: 1 }}>{h}</div>
                  ))}
                </div>
                {checkins.map(ci => {
                  const open = !ci.checkOut;
                  const hrs = ci.checkOut && !ci.autoClosed
                    ? (+(ci.hours || 0)).toFixed(1)
                    : ci.checkOut && ci.autoClosed ? "—" : null;
                  return (
                    <div key={ci.id}
                      className="clock-person" style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr) 62px 64px 36px 84px", gap: "0 8px", padding: "7px 4px", borderBottom: "1px solid rgba(255,255,255,.04)", cursor: open ? "default" : "pointer", borderRadius: 6 }}
                      onClick={() => !open && setTab("hours")}>
                      {/* Name */}
                      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                        <div style={{ width: 28, height: 28, borderRadius: "50%", flexShrink: 0,
                          background: open ? "linear-gradient(135deg,var(--sky-dim),var(--sky))" : "rgba(255,255,255,.1)",
                          display: "flex", alignItems: "center", justifyContent: "center",
                          fontFamily: "'Barlow Condensed'", fontWeight: 800, fontSize: 13, color: "#fff" }}>
                          {crewName(ci.crewId)[0]}
                        </div>
                        <span style={{ fontSize: 15, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {crewName(ci.crewId)}
                        </span>
                      </div>
                      {/* Job + where the clock-in/out snapshots were */}
                      <div style={{ minWidth: 0, alignSelf: "center" }}>
                        <div style={{ fontSize: 14, color: open ? "var(--white)" : "var(--silver)", fontWeight: open ? 600 : 400, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {jobName(ci.jobId)}
                        </div>
                        {(() => { const ls = locSummary(ci, jobs.find(j => j.id === ci.jobId)); return ls.text && (
                          <div data-testid="loc-summary" title={ls.text} style={{ fontSize: 10, color: ls.warn ? "var(--orange)" : "var(--slate)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {ls.warn ? "⚠ " : "📍 "}{ls.text}
                          </div>); })()}
                      </div>
                      {/* In */}
                      <div style={{ fontSize: 12, color: "var(--sky2)", fontFamily: "'Barlow Condensed'", fontWeight: 700, alignSelf: "center" }}>
                        {fmt(ci.checkIn)}
                      </div>
                      {/* Out */}
                      <div className={open ? "" : "finished"} style={{ fontSize: 12, fontFamily: "'Barlow Condensed'", fontWeight: 700, alignSelf: "center",
                        color: open ? "var(--green)" : ci.autoClosed ? "var(--slate)" : "var(--silver)" }}>
                        {open ? "● on site" : ci.autoClosed ? `${fmt(ci.checkOut)} (auto)` : fmt(ci.checkOut) + lateTag(ci)}
                      </div>
                      {/* Hours */}
                      <div style={{ fontSize: 13, fontFamily: "'Barlow Condensed'", fontWeight: 800, alignSelf: "center",
                        color: open ? "var(--green)" : ci.autoClosed ? "var(--slate)" : "var(--accent)" }}>
                        {open ? "…" : hrs}
                      </div>
                      {/* Clock Out */}
                      <div style={{ alignSelf: "center" }}>
                        {open ? (
                          <button onClick={e => { e.stopPropagation(); clockOutCrew(ci); }}
                            style={{ fontSize: 11, fontWeight: 700, padding: "4px 9px", borderRadius: 7, border: "1px solid rgba(16,185,129,.5)", background: "rgba(16,185,129,.12)", color: "var(--green)", cursor: "pointer", whiteSpace: "nowrap" }}>
                            Clock Out
                          </button>
                        ) : (
                          <span style={{ fontSize: 10, color: "var(--slate)", cursor: "pointer" }} onClick={e => { e.stopPropagation(); setTab("hours"); }}>view →</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
        }
      </div>

      {/* ── CREW MAP -- last known location, not live tracking. Pin comes
          from lat_in/lng_in captured at check-in; it doesn't move again
          until their next check-in/out, so someone driving between jobs
          won't show mid-route. See crew-side Settings for why (no
          background location tracking exists in this app today). ── */}
      <CrewMap onSite={onSite} crewName={crewName} jobName={jobName} jobs={jobs} />

      <div className="admintop">
        <button className="btn scan-gold" onClick={() => requestReceiptScan(setTab)}><Icon n="receipt" s={18} /> Scan receipt</button>
        <button className="btn btn-p" onClick={() => navTo ? navTo("tasks", "all") : setTab("tasks")}><Icon n="plus" s={18} /> Add Task</button>
      </div>
      {(() => { const od = tasks.filter(t => t.status === "pending" && t.dueDate && t.dueDate < today)
          .sort((a, b) => a.dueDate < b.dueDate ? -1 : 1);
        return od.length > 0 && <div className="card fade overdue-panel" style={{ marginBottom: 20 }}>
          <div className="ct" style={{ color: "var(--red)" }}>⚠ Overdue tasks ({od.length})</div>
          {od.slice(0, 8).map(t => <div key={t.id} className="flexb" style={{ padding: "7px 0", borderBottom: "1px solid rgba(239,68,68,.2)", cursor: "pointer" }}
            onClick={() => navTo ? navTo("tasks", "overdue") : setTab("tasks")}>
            <span style={{ fontWeight: 600 }}>{t.title}</span>
            <span style={{ color: "var(--red)", fontSize: 12, fontWeight: 700 }}>{jobName(t.jobId)} · {Math.max(1, Math.round((new Date(today) - new Date(t.dueDate)) / 86400000))}d overdue</span>
          </div>)}
          {od.length > 8 && <button className="btn btn-s btn-sm" style={{ marginTop: 10 }} onClick={() => navTo ? navTo("tasks", "overdue") : setTab("tasks")}>View all overdue</button>}
        </div>; })()}
      <OfficeFollowUps tasks={tasks} setTasks={setTasks} jobs={jobs} users={users} logs={logs} setLogs={setLogs} signoffs={signoffs} setSignoffs={setSignoffs} user={user} />


      {/* ── FLAGGED ISSUES TODAY ─────────────────────────────── */}
      {issues.length > 0 && (
        <div className="card fade" style={{ marginBottom: 20, border: `1px solid ${issues.some(i => !i.resolved) ? "rgba(239,68,68,.4)" : "rgba(16,185,129,.3)"}`, background: issues.some(i => !i.resolved) ? "rgba(239,68,68,.04)" : "rgba(16,185,129,.04)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
            <span style={{ fontSize: 16 }}>🚩</span>
            <span style={{ fontWeight: 800, fontSize: 15, color: issues.some(i => !i.resolved) ? "var(--red)" : "var(--green)" }}>Issues Flagged Today</span>
            {issues.filter(i => !i.resolved).length > 0 && <span style={{ background: "rgba(239,68,68,.18)", color: "var(--red)", fontWeight: 800, fontSize: 12, padding: "2px 8px", borderRadius: 20, fontFamily: "'Barlow Condensed'" }}>{issues.filter(i => !i.resolved).length} open</span>}
            {issues.filter(i => i.resolved).length > 0 && <span style={{ background: "rgba(16,185,129,.18)", color: "var(--green)", fontWeight: 800, fontSize: 12, padding: "2px 8px", borderRadius: 20, fontFamily: "'Barlow Condensed'" }}>{issues.filter(i => i.resolved).length} resolved</span>}
          </div>
          {issues.map(issue => {
            const name = users.find(u => u.id === issue.crew_id)?.name || "Crew";
            const msg = (issue.text_en || "").replace(/^🚩 ISSUE from [^:]+: /, "");
            const isResolved = issue.resolved;
            const isReplyOpen = replyOpen === issue.id;
            return (
              <div key={issue.id} style={{ padding: "10px 12px", background: isResolved ? "rgba(16,185,129,.06)" : "rgba(239,68,68,.07)", borderRadius: 8, marginBottom: 6, borderLeft: `3px solid ${isResolved ? "var(--green)" : "var(--red)"}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 3 }}>
                  <div style={{ fontWeight: 700, fontSize: 13, color: isResolved ? "var(--green)" : "var(--red)" }}>{name}{isResolved ? " ✓" : ""}</div>
                  {!isResolved && (
                    <div style={{ display: "flex", gap: 4, flexShrink: 0, marginLeft: 8 }}>
                      <button onClick={() => { setReplyOpen(isReplyOpen ? null : issue.id); setReplyText(""); }}
                        style={{ fontSize: 11, fontWeight: 700, padding: "3px 8px", borderRadius: 6, border: "1px solid rgba(59,130,246,.4)", background: isReplyOpen ? "rgba(59,130,246,.2)" : "rgba(59,130,246,.1)", color: "var(--sky2)", cursor: "pointer" }}>
                        💬 Reply
                      </button>
                      <button onClick={() => resolveIssue(issue.id)}
                        style={{ fontSize: 11, fontWeight: 700, padding: "3px 8px", borderRadius: 6, border: "1px solid rgba(16,185,129,.4)", background: "rgba(16,185,129,.1)", color: "var(--green)", cursor: "pointer" }}>
                        ✓ Resolved
                      </button>
                    </div>
                  )}
                </div>
                <div style={{ fontSize: 13 }}>{msg}</div>
                {issue.admin_reply && (
                  <div style={{ marginTop: 6, fontSize: 12, color: "var(--sky2)", background: "rgba(59,130,246,.08)", borderRadius: 6, padding: "5px 8px", borderLeft: "2px solid var(--sky2)" }}>
                    <span style={{ fontWeight: 700 }}>Admin:</span> {issue.admin_reply}
                  </div>
                )}
                {isReplyOpen && (
                  <div style={{ marginTop: 8, display: "flex", gap: 6 }}>
                    <input type="text" value={replyText} onChange={e => setReplyText(e.target.value)}
                      onKeyDown={e => e.key === "Enter" && sendReply(issue)}
                      placeholder="Type reply — sends SMS to crew…"
                      style={{ flex: 1, background: "rgba(255,255,255,.07)", border: "1px solid var(--border)", borderRadius: 8, padding: "7px 10px", fontSize: 13, color: "var(--white)" }} />
                    <button onClick={() => sendReply(issue)}
                      style={{ padding: "7px 14px", borderRadius: 8, border: "none", background: "var(--sky)", color: "#fff", fontWeight: 700, fontSize: 12, cursor: "pointer" }}>Send</button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ── MATERIAL REQUESTS ─────────────────────────────────── */}
      {pendingMats.length > 0 && (
        <div className="card fade" style={{ marginBottom: 20, border: "1px solid rgba(245,158,11,.4)", background: "rgba(245,158,11,.04)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
            <span style={{ fontSize: 16 }}>🔧</span>
            <span style={{ fontWeight: 800, fontSize: 15, color: "var(--accent)" }}>Material Requests</span>
            <span style={{ background: "rgba(245,158,11,.18)", color: "var(--accent)", fontWeight: 800, fontSize: 12, padding: "2px 8px", borderRadius: 20, fontFamily: "'Barlow Condensed'" }}>{pendingMats.length} pending</span>
          </div>
          {pendingMats.map(m => {
            const cr = users.find(u => u.id === m.crewId);
            const j  = jobs.find(j => j.id === m.jobId);
            const tk = tasks.find(t => t.id === m.taskId);
            return (
              <div key={m.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", background: "rgba(245,158,11,.07)", borderRadius: 8, marginBottom: 6, borderLeft: "3px solid var(--accent)" }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{m.en}</div>
                  <div style={{ fontSize: 11, color: "var(--slate)", marginTop: 2 }}>
                    {cr?.name}{j ? ` · ${j.name}` : ""}{tk ? ` · ${tk.title}` : ""}
                  </div>
                </div>
                <button onClick={() => fulfillMat(m.id)}
                  style={{ fontSize: 11, fontWeight: 700, padding: "4px 10px", borderRadius: 6, border: "1px solid rgba(16,185,129,.4)", background: "rgba(16,185,129,.1)", color: "var(--green)", cursor: "pointer", whiteSpace: "nowrap" }}>
                  ✓ Fulfilled
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div className="stats">
        {[
          ["Total Tasks",  tasks.length,    "var(--sky2)",    "tasks", "all"],
          ["Completed",    done,            "var(--green)",   "tasks", "done"],
          ["Pending",      pending,         "var(--accent)",  "tasks", "pending"],
          ["Overdue",      overdue,         "var(--red)",     "tasks", "overdue"],
          ["Active Jobs",  activeJobs.length,"var(--silver)", "jobs",  "all"],
        ].map(([l, n, c, dest, filter], i) => (
          <button key={l} className={`stat stat-btn fade fade-${i % 3 + 1}`} onClick={() => navTo ? navTo(dest, filter) : setTab(dest)}>
            <div className="stat-n" style={{ color: c }}>{n}</div>
            <div className="stat-l">{l}</div>
          </button>
        ))}
      </div>
      <div className="card fade">
        <div className="ct">Job Progress</div>
        {activeJobs.filter(job => tasks.some(t => t.jobId === job.id)).length === 0
          ? <div className="empty" style={{ padding: "20px 0" }}><p style={{ fontSize: 13 }}>No tasks assigned yet — add tasks to jobs to see progress.</p></div>
          : activeJobs.map(job => {
              const jt = tasks.filter(t => t.jobId === job.id);
              if (!jt.length) return null;
              const jd = jt.filter(t => t.status === "done").length;
              const pct = Math.round(jd / jt.length * 100);
              const allDone = jd === jt.length;
              return <div key={job.id} className="job-prog" onClick={() => openJobDetail ? openJobDetail(job.id) : setTab("tasks")} style={{ marginBottom: 14, cursor: "pointer" }}>
                <div className="flexb" style={{ marginBottom: 6 }}>
                  <span style={{ fontWeight: 600 }}>{job.name}</span>
                  <span className="muted">{jd}/{jt.length} · {pct}%{allDone ? " ✓" : ""}</span>
                </div>
                <div className="bar"><div className="bar-f" style={{ width: pct + "%", background: allDone ? "linear-gradient(90deg,#059669,var(--green))" : "linear-gradient(90deg,var(--sky-dim),var(--sky))" }} /></div>
              </div>;
            })
        }
      </div>
    </div>
  );
}

function AdminTasks(props) {
  const { tasks, setTasks, jobs, users, t, lang, settings, statusFilter = "all", setStatusFilter, photos, setPhotos, user, mats, setMats, logs, setLogs, signoffs, setSignoffs } = props;
  const [replyText, setReplyText] = useState({}); // { [logId]: text }
  const [replyBusy, setReplyBusy] = useState(null);
  const [jobFilter, setJobFilter] = useState("all");
  const [modal, setModal] = useState(false);
  const [nt, setNt] = useState({ title: "", titleEs: "", notes: "", jobId: "", assignedTo: [], dueDate: "", priority: "normal", recurring: false, photoRequired: false, checklistText: "" });
  const [editTask, setEditTask] = useState(null); // task being edited
  const [editForm, setEditForm] = useState({});
  const [busy, setBusy] = useState(false);
  const [detailTask, setDetailTask] = useState(null); // task being viewed in the click-through detail modal
  const [refPhoto, setRefPhoto] = useState(null); // { dataUrl, sizeKB } pending admin reference photo
  const [refPhotoNote, setRefPhotoNote] = useState("");
  const [refPhotoBusy, setRefPhotoBusy] = useState(false);
  const refPhotoRef = useRef();
  const today = localDate();
  // Photo attachment on task creation
  const [taskPhoto, setTaskPhoto] = useState(null);   // { dataUrl, sizeKB }
  const [taskPhotoNote, setTaskPhotoNote] = useState("");
  const [taskPhotoType, setTaskPhotoType] = useState("before");
  const photoRef = useRef();
  const captureTaskPhoto = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try { const { dataUrl, sizeKB } = await compressImage(file); setTaskPhoto({ dataUrl, sizeKB }); }
    catch { alert("Could not process image. Try again."); }
    e.target.value = "";
  };

  // Apply status filter first, then job filter
  // Done tasks older than 24h are archived — never shown here
  const adminCutoff24h = new Date(Date.now() - 24 * 3600000).toISOString();
  const statusFiltered = tasks.filter(task => {
    if (task.status === "done" && task.completedAt && task.completedAt < adminCutoff24h) return false;
    if (statusFilter === "done")    return task.status === "done";
    if (statusFilter === "overdue") return task.status === "pending" && task.dueDate && task.dueDate < today;
    if (statusFilter === "pending") return task.status === "pending" && (!task.dueDate || task.dueDate >= today);
    return true;
  });
  const jobsWithTasks = jobs.filter(j => statusFiltered.some(t => t.jobId === j.id));
  const shown = jobFilter === "all" ? jobsWithTasks : jobsWithTasks.filter(j => j.id === jobFilter);

  const filterLabel = { all: "All Tasks", done: "Completed Only", pending: "Pending Only", overdue: "Overdue Only" };

  const toggleCrew = (id) => setNt(p => ({ ...p, assignedTo: p.assignedTo.includes(id) ? p.assignedTo.filter(x => x !== id) : [...p.assignedTo, id] }));

  const add = async () => {
    if (!nt.title || !nt.jobId) return;
    if (!nt.recurring && !nt.assignedTo.length) return;
    setBusy(true);
    let es, notesEs = "";
    try { es = settings?.gtKey ? await translateText(nt.title, "es", settings.gtKey) : nt.title; }
    catch { es = nt.title; }
    if (nt.notes && settings?.gtKey) {
      try { notesEs = await translateText(nt.notes, "es", settings.gtKey); } catch { notesEs = nt.notes; }
    } else notesEs = nt.notes;
    const id = "t" + Date.now();
    const checklist = checklistFromText(nt.checklistText);
    const task = { id, jobId: nt.jobId, title: nt.title, titleEs: es || nt.title, notes: nt.notes, notesEs, assignedTo: nt.assignedTo, dueDate: nt.dueDate, status: "pending", createdAt: today, priority: nt.priority, recurring: nt.recurring, photoRequired: nt.photoRequired, checklist };
    setTasks(p => [...p, task]);
    const row = { id, job_id: nt.jobId, title: nt.title, title_es: es || nt.title, notes: nt.notes || null, notes_es: notesEs || null, assigned_to: nt.assignedTo, due_date: nt.dueDate || null, status: "pending", priority: toPriority(nt.priority), recurring: nt.recurring, photo_required: nt.photoRequired, checklist };
    try { await sbPost("field_tasks", row); } catch { enqueue({ table: "field_tasks", payload: row }); }
    // Save attached photo if provided
    if (taskPhoto && nt.jobId) {
      const pid = "p" + Date.now();
      let storagePath = null;
      try { storagePath = await uploadToStorage(taskPhoto.dataUrl, `${user?.id||"admin"}/${pid}.jpg`, nt.jobId, "photo"); } catch {}
      const prow = { id: pid, data_url: storagePath ? mediaUrl(storagePath) : taskPhoto.dataUrl, storage_path: storagePath, photo_type: taskPhotoType, task_id: id, job_id: nt.jobId, crew_id: user?.id || "admin", size_kb: taskPhoto.sizeKB, note: taskPhotoNote || null };
      if (setPhotos) setPhotos(p => [...p, { id: pid, dataUrl: taskPhoto.dataUrl, type: taskPhotoType, taskId: id, jobId: nt.jobId, crewId: user?.id || "admin", sizeKB: taskPhoto.sizeKB, note: taskPhotoNote, date: new Date().toISOString() }]);
      try { await sbPost("field_photos", prow); } catch { enqueue({ table: "field_photos", payload: prow }); }
    }
    // Notify each assigned crew member — SMS + Web Push
    const jobName = jobs.find(j => j.id === nt.jobId)?.name || "";
    const appUrl = settings?.appUrl || window.location.origin;
    const pushTitle = `📋 New Task: ${nt.title}`;
    const pushBody = `Job: ${jobName}${nt.dueDate ? ` · Due ${nt.dueDate}` : ""}`;
    for (const crewId of nt.assignedTo) {
      const member = users.find(u => u.id === crewId);
      if (member?.phone) {
        const msg = `New task assigned to you: "${nt.title}"\nJob: ${jobName}${nt.dueDate ? `\nDue: ${nt.dueDate}` : ""}\nOpen your crew app: ${appUrl}/?tab=tasks`;
        fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: member.phone, body: msg }) }).catch(() => {});
      }
    }
    sendPush(nt.assignedTo, pushTitle, pushBody, "/?tab=tasks");
    setNt({ title: "", titleEs: "", notes: "", jobId: "", assignedTo: [], dueDate: "", priority: "normal", recurring: false, photoRequired: false, checklistText: "" });
    setTaskPhoto(null); setTaskPhotoNote(""); setTaskPhotoType("before");
    setModal(false); setBusy(false);
  };
  const openEdit = (task) => { setEditTask(task); setEditForm({ title: task.title, notes: task.notes || "", dueDate: task.dueDate, priority: task.priority || "normal", recurring: task.recurring || false, assignedTo: task.assignedTo || [], checklistText: (task.checklist || []).map(c => c.text).join("\n") }); };
  const saveEdit = async () => {
    if (!editTask) return;
    let es = editTask.titleEs;
    if (editForm.title !== editTask.title && settings?.gtKey) {
      try { es = await translateText(editForm.title, "es", settings.gtKey); }
      catch { es = editForm.title; }
    }
    let notesEs = editTask.notesEs || "";
    if ((editForm.notes || "") !== (editTask.notes || "") && settings?.gtKey && editForm.notes) {
      try { notesEs = await translateText(editForm.notes, "es", settings.gtKey); } catch { notesEs = editForm.notes; }
    } else if (!editForm.notes) notesEs = "";
    const checklist = checklistFromText(editForm.checklistText, editTask.checklist || []);
    const patch = { title: editForm.title, title_es: es || editForm.title, notes: editForm.notes || null, notes_es: notesEs || null, due_date: editForm.dueDate || null, priority: toPriority(editForm.priority), recurring: editForm.recurring, assigned_to: editForm.assignedTo, checklist };
    // These columns are locked for direct field-app writes (2026-09-23
    // lockdown); this edit used to fail silently and revert on reload.
    try { await officeAction("task_patch", { task_id: editTask.id, patch }); }
    catch (e) { alert("Task changes did not save: " + e.message); return; }
    setTasks(p => p.map(t => t.id === editTask.id ? { ...t, title: editForm.title, titleEs: es || editForm.title, notes: editForm.notes || "", notesEs, dueDate: editForm.dueDate, priority: editForm.priority, recurring: editForm.recurring, assignedTo: editForm.assignedTo, checklist } : t));
    setEditTask(null);
  };
  const toggleEditCrew = (id) => setEditForm(p => ({ ...p, assignedTo: p.assignedTo.includes(id) ? p.assignedTo.filter(x => x !== id) : [...p.assignedTo, id] }));
  const toggle = async (id) => {
    const task = tasks.find(t => t.id === id);
    const next = task.status === "done" ? "pending" : "done";
    const at = next === "done" ? new Date().toISOString() : null;
    setTasks(p => p.map(t => t.id === id ? { ...t, status: next, completedAt: at } : t));
    if (!await saveTaskStatus(id, { status: next, completed_at: at })) setTasks(p => p.map(t => t.id === id ? { ...t, status: task.status, completedAt: task.completedAt } : t));
  };
  const deleteTask = async (id) => {
    if (tasks.find(t => t.id === id)?.status === "done") return;
    setTasks(p => p.filter(t => t.id !== id));
    try { await sbDelete("field_tasks", id); } catch {}
  };
  const st = task => task.status === "done" ? "done" : (task.dueDate && task.dueDate < today ? "overdue" : "pending");

  const replyToLogComment = async (logId) => {
    const text = (replyText[logId] || "").trim();
    if (!text) return;
    setReplyBusy(logId);
    setLogs(p => p.map(l => l.id === logId ? { ...l, adminReply: text } : l));
    try { await sbPatch("field_logs", logId, { admin_reply: text }); } catch {}
    setReplyText(p => ({ ...p, [logId]: "" }));
    setReplyBusy(null);
  };

  const fulfillDetailMat = async (id) => {
    setMats(p => p.map(m => m.id === id ? { ...m, fulfilled: true } : m));
    try { await sbFetch(`field_material_requests?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ fulfilled: true }), prefer: "return=minimal" }); } catch {}
    const m = (mats || []).find(x => x.id === id);
    const crewPhone = m && users.find(u => u.id === m.crewId)?.phone;
    if (crewPhone) {
      const j = m ? jobs.find(x => x.id === m.jobId)?.name : "";
      fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: crewPhone, body: `🔧 Your material request has been fulfilled: "${m.en}"${j ? " — " + j : ""}. Check the job site. — G.S. Masters` }) }).catch(() => {});
    }
  };

  // Office reference photo — distinct from crew's own before/after/concern
  // documentation. Shows crew what the finished/expected work should look
  // like, right on the task, permanently tied to it (task_id), same as
  // every other task photo.
  const captureRefPhoto = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try { const { dataUrl, sizeKB } = await compressImage(file); setRefPhoto({ dataUrl, sizeKB }); }
    catch { alert("Could not process image. Try again."); }
    e.target.value = "";
  };
  const saveRefPhoto = async () => {
    if (!refPhoto || !detailTask) return;
    setRefPhotoBusy(true);
    const pid = "p" + Date.now();
    let storagePath = null;
    try { storagePath = await uploadToStorage(refPhoto.dataUrl, `${user?.id || "admin"}/${pid}.jpg`, detailTask.jobId, "photo"); } catch {}
    const photo = { id: pid, dataUrl: refPhoto.dataUrl, type: "reference", taskId: detailTask.id, jobId: detailTask.jobId, crewId: user?.id || "admin", sizeKB: refPhoto.sizeKB, note: refPhotoNote || "", date: new Date().toISOString() };
    const row = { id: pid, data_url: storagePath ? mediaUrl(storagePath) : refPhoto.dataUrl, storage_path: storagePath, photo_type: "reference", task_id: detailTask.id, job_id: detailTask.jobId, crew_id: user?.id || "admin", size_kb: refPhoto.sizeKB, note: refPhotoNote || null };
    if (setPhotos) setPhotos(p => [...p, photo]);
    try { await sbPost("field_photos", row); } catch { enqueue({ table: "field_photos", payload: row }); }
    setRefPhoto(null); setRefPhotoNote(""); setRefPhotoBusy(false);
  };

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 20 }}><h2 className="h2">{t.tasks}</h2>
        <button className="btn btn-p" onClick={() => setModal(true)}><Icon n="plus" s={16} /> Add Task</button></div>

      <div className="toolbar">
        <Icon n="filter" s={16} c="var(--silver)" />
        {statusFilter !== "all" && (
          <span style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 10px", borderRadius: 20, fontSize: 12, fontWeight: 700,
            background: statusFilter === "done" ? "rgba(16,185,129,.15)" : statusFilter === "overdue" ? "rgba(239,68,68,.15)" : "rgba(245,158,11,.15)",
            color: statusFilter === "done" ? "var(--green)" : statusFilter === "overdue" ? "var(--red)" : "var(--accent)" }}>
            {filterLabel[statusFilter]}
            <button onClick={() => setStatusFilter("all")} style={{ background: "none", border: "none", cursor: "pointer", color: "inherit", padding: 0, lineHeight: 1, fontSize: 14 }}>✕</button>
          </span>
        )}
        <select className="fi" style={{ width: "auto", padding: "8px 13px" }} value={jobFilter} onChange={e => setJobFilter(e.target.value)}>
          <option value="all">All Jobs</option>{jobs.map(j => <option key={j.id} value={j.id}>{j.name}</option>)}</select>
      </div>

      {shown.length === 0 && <div className="empty"><p>No {filterLabel[statusFilter].toLowerCase()} for the selected job.</p></div>}
      {shown.map(job => {
        const allJobTasks = tasks.filter(t => t.jobId === job.id);
        const recurringTasks = allJobTasks.filter(t => t.recurring);
        const regularTasks = statusFiltered
          .filter(t => t.jobId === job.id && !t.recurring)
          .sort((a, b) => {
            if (a.priority === "urgent" && b.priority !== "urgent") return -1;
            if (a.priority !== "urgent" && b.priority === "urgent") return 1;
            return 0;
          });
        if (!recurringTasks.length && !regularTasks.length) return null;
        return (
          <div key={job.id} className="jobsec">
            <div className="jobhead">
              <div><div className="jobname">{job.name}</div><MapAddr addr={job.address} /></div>
              <span className="tag-l">{allJobTasks.length} task{allJobTasks.length !== 1 ? "s" : ""}</span>
            </div>

            {/* ── Recurring subsection ── */}
            {recurringTasks.length > 0 && (
              <div style={{ margin: "0 0 12px", borderRadius: 10, overflow: "hidden", border: "1px solid rgba(245,158,11,.4)" }}>
                <div style={{ padding: "8px 14px", background: "rgba(245,158,11,.15)", display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 13 }}>🔁</span>
                  <span style={{ fontWeight: 800, fontSize: 12, color: "var(--accent)", textTransform: "uppercase", letterSpacing: 1, fontFamily: "'Barlow Condensed'" }}>
                    Recurring Tasks
                  </span>
                  <span style={{ fontSize: 11, color: "var(--accent)", opacity: .7 }}>— crew checks daily, never removed unless deleted</span>
                </div>
                {recurringTasks.map(task => {
                  const crew = (task.assignedTo || []).map(id => users.find(u => u.id === id)).filter(Boolean);
                  const doneToday = task.completedAt && localDateOf(task.completedAt) === today;
                  const taskPhotoCount = (photos || []).filter(p => p.taskId === task.id).length;
                  return (
                    <div key={task.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 14px", cursor: "pointer",
                      background: doneToday ? "rgba(245,158,11,.08)" : "rgba(245,158,11,.04)",
                      borderTop: "1px solid rgba(245,158,11,.2)" }} onClick={() => setDetailTask(task)}>
                      <div style={{ width: 10, height: 10, borderRadius: "50%", background: "var(--accent)", flexShrink: 0 }} />
                      <div className="tinfo" style={{ flex: 1 }}>
                        <div className="ten">
                          {lang === "es" && task.titleEs && task.titleEs !== task.title ? task.titleEs : task.title}
                        </div>
                        {task.titleEs && task.titleEs !== task.title && (
                          <div style={{ fontSize: 11, color: "var(--slate)", fontStyle: "italic", marginTop: 1 }}>
                            {lang === "es" ? task.title : task.titleEs}
                          </div>
                        )}
                        <div className="tmeta">
                          {crew.length > 0
                            ? crew.map(a => <span key={a.id} className="tag-l" style={{ marginRight: 3 }}>{a.name}</span>)
                            : <span className="muted" style={{ fontSize: 11 }}>All crew</span>}
                          {doneToday && <span style={{ fontSize: 10, color: "var(--green)", fontWeight: 700, marginLeft: 4 }}>✓ Done today</span>}
                          {taskPhotoCount > 0 && <span className="tag" style={{ background: "rgba(59,130,246,.12)", color: "var(--sky2)" }}>📷 {taskPhotoCount}</span>}
                          {task.notes && <span className="tag" style={{ background: "rgba(245,158,11,.12)", color: "var(--accent)" }}>📝 Instructions</span>}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 4, flexShrink: 0 }} onClick={e => e.stopPropagation()}>
                        <button className="btn btn-s btn-sm btn-ic" title="Edit" onClick={() => openEdit(task)}><Icon n="pen" s={14} /></button>
                        {task.status !== "done" && <button className="btn btn-s btn-sm btn-ic" style={{ color: "var(--red)" }} title="Delete" onClick={() => deleteTask(task.id)}><Icon n="x" s={14} /></button>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* ── Regular tasks subsection ── */}
            {regularTasks.length > 0 && (
              <div className="jobbody">{regularTasks.map(task => {
                const s = st(task), crew = (task.assignedTo || []).map(id => users.find(u => u.id === id)).filter(Boolean);
                const rowClass = `trow${task.priority === "urgent" ? " trow-urgent" : ""}`;
                const taskPhotoCount = (photos || []).filter(p => p.taskId === task.id).length;
                const taskMatCount = (mats || []).filter(m => m.taskId === task.id && !m.fulfilled).length;
                const taskUnrepliedCount = (logs || []).filter(l => l.taskId === task.id && !l.adminReply && !/^(?:Worked on|Completed): /.test(l.en || "")).length;
                return <div key={task.id} className={rowClass} style={{ cursor: "pointer" }} onClick={() => setDetailTask(task)}>
                  <div className="tchk" onClick={e => e.stopPropagation()}><input type="checkbox" checked={task.status === "done"} onChange={() => toggle(task.id)} /></div>
                  <div className="tinfo">
                    <div className="ten" style={{ textDecoration: task.status === "done" ? "line-through" : "none", opacity: task.status === "done" ? .6 : 1 }}>
                      {lang === "es" && task.titleEs && task.titleEs !== task.title ? task.titleEs : task.title}
                    </div>
                    {task.titleEs && task.titleEs !== task.title && (
                      <div style={{ fontSize: 11, color: "var(--slate)", marginTop: 1, fontStyle: "italic" }}>
                        {lang === "es" ? task.title : task.titleEs}
                      </div>
                    )}
                    <div className="tmeta">
                      {task.priority === "urgent" && <span className="tag tag-urgent">⚡ Urgent</span>}
                      <span className={`tag tag-${s}`}>{t[s]}</span>
                      {task.dueDate && <span className="tag" style={{ background: "rgba(255,255,255,.06)", color: "var(--silver)" }}>Due {task.dueDate}</span>}
                      {crew.map(a => <span key={a.id} className="tag-l" style={{ marginRight: 3 }}>{a.name}</span>)}
                      {taskPhotoCount > 0 && <span className="tag" style={{ background: "rgba(59,130,246,.12)", color: "var(--sky2)" }}>📷 {taskPhotoCount}</span>}
                      {task.notes && <span className="tag" style={{ background: "rgba(245,158,11,.12)", color: "var(--accent)" }}>📝 Instructions</span>}
                      {taskMatCount > 0 && <span className="tag" style={{ background: "rgba(239,68,68,.12)", color: "var(--red)" }}>🔧 {taskMatCount} material{taskMatCount!==1?"s":""}</span>}
                      {taskUnrepliedCount > 0 && <span className="tag" style={{ background: "rgba(59,130,246,.12)", color: "var(--sky2)" }}>💬 {taskUnrepliedCount} awaiting reply</span>}
                      {(task.checklist || []).length > 0 && <span className="tag" style={{ background: "rgba(255,255,255,.06)", color: "var(--silver)" }}>☑ {(task.checklist || []).filter(c => c.done).length}/{task.checklist.length}</span>}
                      {task.status === "done" && (taskSignoff(signoffs, task.id)
                        ? <span className="tag tag-done">✅ Verified</span>
                        : <span className="tag" style={{ background: "rgba(245,158,11,.14)", color: "var(--accent)" }}>Needs sign-off</span>)}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 4, flexShrink: 0 }} onClick={e => e.stopPropagation()}>
                    <button className="btn btn-s btn-sm btn-ic" title="Edit" onClick={() => openEdit(task)}><Icon n="pen" s={14} /></button>
                    {task.status !== "done" && <button className="btn btn-s btn-sm btn-ic" style={{ color: "var(--red)" }} title="Delete" onClick={() => deleteTask(task.id)}><Icon n="x" s={14} /></button>}
                  </div>
                </div>;
              })}</div>
            )}
          </div>
        );
      })}

      {/* ── Edit Task Modal ── */}
      {editTask && <div className="modal-bg" onClick={e => e.target === e.currentTarget && setEditTask(null)}>
        <div className="modal"><div className="mt">Edit Task</div>
          <div className="fg"><label className="fl">Task Description</label>
            <input className="fi" value={editForm.title} onChange={e => setEditForm(p => ({ ...p, title: e.target.value }))} />
            {settings?.gtKey && <p style={{ fontSize:11, color:"var(--slate)", marginTop:5 }}>Auto-translates to Spanish for crew</p>}</div>
          <div className="fg"><label className="fl">Special Instructions <span style={{ color:"var(--silver)", fontWeight:400, textTransform:"none", letterSpacing:0 }}>— optional, shown to crew on this task</span></label>
            <textarea className="fi" rows={3} value={editForm.notes || ""} onChange={e => setEditForm(p => ({ ...p, notes: e.target.value }))}
              placeholder="e.g. Use the leftover brick from the porch, match existing mortar color..." style={{ resize:"none" }} />
            {settings?.gtKey && <p style={{ fontSize:11, color:"var(--slate)", marginTop:5 }}>Auto-translates to Spanish for crew</p>}</div>
          <div className="fg"><label className="fl">Checklist Steps <span style={{ color:"var(--silver)", fontWeight:400, textTransform:"none", letterSpacing:0 }}>— one per line, crew check them off</span></label>
            <textarea className="fi" rows={4} value={editForm.checklistText || ""} onChange={e => setEditForm(p => ({ ...p, checklistText: e.target.value }))}
              placeholder={"Snap lines\nSet bottom plates\nFrame walls\nSheath"} style={{ resize:"vertical" }} /></div>
          <div className="fg"><label className="fl">Due Date</label>
            <input className="fi" type="date" value={editForm.dueDate} onChange={e => setEditForm(p => ({ ...p, dueDate: e.target.value }))} /></div>
          <div className="grid2" style={{ marginBottom: 18 }}>
            <div>
              <label className="fl">Priority</label>
              <div style={{ display:"flex", gap:8 }}>
                {["normal","urgent"].map(p => (
                  <button key={p} type="button" onClick={() => setEditForm(n => ({ ...n, priority: p }))}
                    style={{ flex:1, padding:"9px 0", borderRadius:10, border:`1px solid ${editForm.priority===p?(p==="urgent"?"var(--red)":"var(--border)"):"var(--border)"}`,
                      background: editForm.priority===p?(p==="urgent"?"rgba(239,68,68,.18)":"rgba(59,130,246,.12)"):"rgba(255,255,255,.04)",
                      color: editForm.priority===p?(p==="urgent"?"var(--red)":"var(--sky2)"):"var(--silver)",
                      fontFamily:"'Barlow Condensed'", fontWeight:700, fontSize:13, letterSpacing:1, textTransform:"uppercase", cursor:"pointer" }}>
                    {p === "urgent" ? "⚡ Urgent" : "Normal"}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="fl">Type</label>
              <button type="button" onClick={() => setEditForm(n => ({ ...n, recurring: !n.recurring }))}
                style={{ width:"100%", padding:"9px 0", borderRadius:10,
                  border:`1px solid ${editForm.recurring?"var(--accent)":"var(--border)"}`,
                  background: editForm.recurring?"rgba(245,158,11,.15)":"rgba(255,255,255,.04)",
                  color: editForm.recurring?"var(--accent)":"var(--silver)",
                  fontFamily:"'Barlow Condensed'", fontWeight:700, fontSize:13, letterSpacing:1, textTransform:"uppercase", cursor:"pointer" }}>
                🔁 {editForm.recurring ? "Recurring" : "One-Time"}
              </button>
            </div>
          </div>
          <div className="fg"><label className="fl">Assigned To</label>
            <div style={{ background:"rgba(0,0,0,.15)", borderRadius:10, padding:"6px 4px", border:"1px solid var(--border)" }}>
              {users.filter(u => u.active && !u.archived).sort((a,b) => (a.role==="crew"?0:1)-(b.role==="crew"?0:1) || a.name.localeCompare(b.name)).map(u => (
                <label key={u.id} style={{ display:"flex", alignItems:"center", gap:11, padding:"8px 12px", cursor:"pointer", borderRadius:8,
                  background: editForm.assignedTo.includes(u.id) ? "rgba(59,130,246,.12)" : "transparent" }}>
                  <input type="checkbox" checked={editForm.assignedTo.includes(u.id)} onChange={() => toggleEditCrew(u.id)}
                    style={{ width:17, height:17, accentColor:"var(--sky)", flexShrink:0 }} />
                  <span style={{ fontSize:14, fontWeight:500 }}>{u.name}</span>
                  {u.role === "admin" && <span style={{ fontSize:10, color:"var(--accent)", marginLeft:4, fontWeight:700 }}>ADMIN</span>}
                </label>
              ))}
            </div>
          </div>
          <div className="macts">
            <button className="btn btn-s" onClick={() => setEditTask(null)}>Cancel</button>
            <button className="btn btn-p" onClick={saveEdit}>Save Changes</button>
          </div>
        </div>
      </div>}

      {modal && <div className="modal-bg" onClick={e => e.target === e.currentTarget && setModal(false)}>
        <div className="modal"><div className="mt">Add Task</div>
          <div className="fg"><label className="fl">Job</label>
            <select className="fi" value={nt.jobId} onChange={e => setNt(p => ({ ...p, jobId: e.target.value }))}>
              <option value="">Select Job</option>{jobs.map(j => <option key={j.id} value={j.id}>{j.name}</option>)}</select></div>
          <div className="fg"><label className="fl">Task Description</label>
            <input className="fi" value={nt.title} onChange={e => setNt(p => ({ ...p, title: e.target.value }))} placeholder="Task..." />
            {settings?.gtKey && <p style={{ fontSize:11, color:"var(--slate)", marginTop:5 }}>Auto-translates to Spanish for crew</p>}</div>
          <div className="fg"><label className="fl">Special Instructions <span style={{ color:"var(--silver)", fontWeight:400, textTransform:"none", letterSpacing:0 }}>— optional, shown to crew on this task</span></label>
            <textarea className="fi" rows={3} value={nt.notes} onChange={e => setNt(p => ({ ...p, notes: e.target.value }))}
              placeholder="e.g. Use the leftover brick from the porch, match existing mortar color..." style={{ resize:"none" }} />
            {settings?.gtKey && <p style={{ fontSize:11, color:"var(--slate)", marginTop:5 }}>Auto-translates to Spanish for crew</p>}</div>
          <div className="fg"><label className="fl">Checklist Steps <span style={{ color:"var(--silver)", fontWeight:400, textTransform:"none", letterSpacing:0 }}>— optional, one per line</span></label>
            <textarea className="fi" rows={3} value={nt.checklistText} onChange={e => setNt(p => ({ ...p, checklistText: e.target.value }))}
              placeholder={"Snap lines\nSet bottom plates\nFrame walls"} style={{ resize:"vertical" }} /></div>
          <div className="fg">
            <label className="fl">Assign To <span style={{ color: "var(--silver)", fontWeight: 400, textTransform: "none", letterSpacing: 0 }}>— select one or more</span></label>
            <div style={{ background: "rgba(0,0,0,.15)", borderRadius: 10, padding: "6px 4px", border: "1px solid var(--border)" }}>
              {users.filter(u => u.active && !u.archived).sort((a,b) => (a.role==="crew"?0:1)-(b.role==="crew"?0:1) || a.name.localeCompare(b.name)).map(u => (
                <label key={u.id} style={{ display: "flex", alignItems: "center", gap: 11, padding: "8px 12px", cursor: "pointer", borderRadius: 8,
                  background: nt.assignedTo.includes(u.id) ? "rgba(59,130,246,.12)" : "transparent", transition: ".15s" }}>
                  <input type="checkbox" checked={nt.assignedTo.includes(u.id)} onChange={() => toggleCrew(u.id)}
                    style={{ width: 17, height: 17, accentColor: "var(--sky)", flexShrink: 0 }} />
                  <div style={{ width: 32, height: 32, borderRadius: "50%", background: nt.assignedTo.includes(u.id) ? "linear-gradient(135deg,var(--sky-dim),var(--sky))" : "rgba(255,255,255,.1)",
                    display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "'Barlow Condensed'", fontWeight: 800, fontSize: 14, flexShrink: 0 }}>{initials(u.name)}</div>
                  <span style={{ fontSize: 14, fontWeight: 500 }}>{u.name}</span>
                  {u.role === "admin" && <span style={{ fontSize: 10, color: "var(--accent)", fontWeight: 700 }}>ADMIN</span>}
                  {nt.assignedTo.includes(u.id) && <span style={{ marginLeft: "auto", fontSize: 11, color: "var(--sky2)" }}>✓ assigned</span>}
                </label>
              ))}
              {!users.filter(u => u.active && !u.archived).length && <p className="muted" style={{ padding: "10px 12px", fontSize: 13 }}>No users added yet.</p>}
            </div>
            {!nt.assignedTo.length && !nt.recurring && <p style={{ fontSize: 11, color: "var(--orange)", marginTop: 6 }}>Select at least one person (or toggle 🔁 Recurring for all-crew tasks)</p>}
            {!nt.assignedTo.length && nt.recurring && <p style={{ fontSize: 11, color: "var(--accent)", marginTop: 6 }}>🔁 Recurring tasks show for all crew — no assignment needed</p>}
          </div>
          <div className="fg"><label className="fl">Due Date</label>
            <input className="fi" type="date" value={nt.dueDate} onChange={e => setNt(p => ({ ...p, dueDate: e.target.value }))} /></div>

          <div className="grid2" style={{ marginBottom: 18 }}>
            <div>
              <label className="fl">Priority</label>
              <div style={{ display: "flex", gap: 8 }}>
                {["normal","urgent"].map(p => (
                  <button key={p} type="button" onClick={() => setNt(n => ({ ...n, priority: p }))}
                    style={{ flex: 1, padding: "9px 0", borderRadius: 10, border: `1px solid ${nt.priority === p ? (p === "urgent" ? "var(--red)" : "var(--border)") : "var(--border)"}`,
                      background: nt.priority === p ? (p === "urgent" ? "rgba(239,68,68,.18)" : "rgba(59,130,246,.12)") : "rgba(255,255,255,.04)",
                      color: nt.priority === p ? (p === "urgent" ? "var(--red)" : "var(--sky2)") : "var(--silver)",
                      fontFamily: "'Barlow Condensed'", fontWeight: 700, fontSize: 13, letterSpacing: 1, textTransform: "uppercase", cursor: "pointer" }}>
                    {p === "urgent" ? "⚡ Urgent" : "Normal"}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="fl">Type</label>
              <button type="button" onClick={() => setNt(n => ({ ...n, recurring: !n.recurring }))}
                style={{ width: "100%", padding: "9px 0", borderRadius: 10,
                  border: `1px solid ${nt.recurring ? "var(--accent)" : "var(--border)"}`,
                  background: nt.recurring ? "rgba(245,158,11,.15)" : "rgba(255,255,255,.04)",
                  color: nt.recurring ? "var(--accent)" : "var(--silver)",
                  fontFamily: "'Barlow Condensed'", fontWeight: 700, fontSize: 13, letterSpacing: 1, textTransform: "uppercase", cursor: "pointer" }}>
                🔁 {nt.recurring ? "Recurring" : "One-Time"}
              </button>
              <button type="button" onClick={() => setNt(n => ({ ...n, photoRequired: !n.photoRequired }))}
                style={{ flex: 1, padding: "9px 0", borderRadius: 10,
                  border: `1px solid ${nt.photoRequired ? "var(--sky)" : "var(--border)"}`,
                  background: nt.photoRequired ? "rgba(59,130,246,.15)" : "rgba(255,255,255,.04)",
                  color: nt.photoRequired ? "var(--sky2)" : "var(--silver)",
                  fontFamily: "'Barlow Condensed'", fontWeight: 700, fontSize: 13, letterSpacing: 1, textTransform: "uppercase", cursor: "pointer" }}>
                📷 {nt.photoRequired ? "Photo Required" : "Photo Optional"}
              </button>
            </div>
          </div>

          {/* ── Photo at task creation ── */}
          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 14, marginTop: 4 }}>
            <label className="fl" style={{ marginBottom: 8 }}>📷 Attach a Photo (optional)</label>
            <input ref={photoRef} type="file" accept="image/*" style={{ display:"none" }} onChange={captureTaskPhoto} />
            {!taskPhoto ? (
              <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:8 }}>
                <button className="btn btn-s btn-sm" style={{ justifyContent:"center" }}
                  onClick={() => { photoRef.current?.setAttribute("capture","environment"); photoRef.current?.click(); }}>
                  <Icon n="camera" s={15}/> Open Camera
                </button>
                <button className="btn btn-s btn-sm" style={{ justifyContent:"center" }}
                  onClick={() => openGallery(captureTaskPhoto)}>
                  <Icon n="photo" s={15}/> From Library
                </button>
              </div>
            ) : (
              <div>
                <div style={{ display:"flex", gap:10, marginBottom:10, alignItems:"flex-start" }}>
                  <img src={taskPhoto.dataUrl} alt="preview" style={{ width:72, height:72, objectFit:"cover", borderRadius:8, border:"2px solid var(--border)", flexShrink:0 }} />
                  <div style={{ flex:1 }}>
                    <div style={{ display:"flex", gap:6, marginBottom:8 }}>
                      {["before","after","concern"].map(k => (
                        <button key={k} onClick={() => setTaskPhotoType(k)}
                          style={{ padding:"4px 10px", borderRadius:6, border:`1px solid ${taskPhotoType===k?k==="before"?"var(--orange)":k==="after"?"var(--green)":"var(--red)":"transparent"}`,
                            background: taskPhotoType===k?`rgba(${k==="before"?"249,115,22":k==="after"?"16,185,129":"239,68,68"},.18)`:"rgba(255,255,255,.06)",
                            color: taskPhotoType===k?k==="before"?"var(--orange)":k==="after"?"var(--green)":"var(--red)":"var(--silver)",
                            fontSize:11, fontWeight:700, cursor:"pointer", textTransform:"capitalize" }}>
                          {k}
                        </button>
                      ))}
                    </div>
                    <input className="fi" value={taskPhotoNote} onChange={e => setTaskPhotoNote(e.target.value)}
                      placeholder="Describe what this photo shows..." style={{ padding:"7px 10px", fontSize:12 }} />
                  </div>
                </div>
                <button className="btn btn-s btn-sm" style={{ color:"var(--red)" }} onClick={() => setTaskPhoto(null)}>✕ Remove photo</button>
              </div>
            )}
          </div>

          <div className="macts"><button className="btn btn-s" onClick={() => { setModal(false); setTaskPhoto(null); }}>Cancel</button>
            <button className="btn btn-p" onClick={add} disabled={busy}>{busy ? <span className="spin" /> : "Add Task"}</button></div>
        </div></div>}

      {/* ── Task Detail — click any task row to open ── */}
      {detailTask && (() => {
        const task = tasks.find(t => t.id === detailTask.id) || detailTask;
        const job = jobs.find(j => j.id === task.jobId);
        const crew = (task.assignedTo || []).map(id => users.find(u => u.id === id)).filter(Boolean);
        const taskPhotos = (photos || []).filter(p => p.taskId === task.id);
        const taskMats = (mats || []).filter(m => m.taskId === task.id);
        const taskComments = (logs || []).filter(l => l.taskId === task.id && !/^(?:Worked on|Completed): /.test(l.en || "")).sort((a,b) => (a.date||"").localeCompare(b.date||""));
        const typeColor = k => k === "before" ? "var(--orange)" : k === "after" ? "var(--green)" : k === "reference" ? "var(--sky2)" : "var(--red)";
        return (
          <div className="modal-bg" onClick={e => e.target === e.currentTarget && setDetailTask(null)}>
            <div className="modal" style={{ maxWidth: 480 }}>
              <div className="flexb" style={{ marginBottom: 4 }}>
                <div className="mt" style={{ marginBottom: 0 }}>{task.title}</div>
                <button onClick={() => setDetailTask(null)} style={{ background: "none", border: "none", color: "var(--slate)", cursor: "pointer", fontSize: 20 }}>✕</button>
              </div>
              {task.titleEs && task.titleEs !== task.title && <div style={{ fontSize: 12, color: "var(--slate)", fontStyle: "italic", marginBottom: 10 }}>{task.titleEs}</div>}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
                <span className="tag-l">{job?.name}</span>
                <span className={`tag tag-${st(task)}`}>{t[st(task)]}</span>
                {task.dueDate && <span className="tag" style={{ background: "rgba(255,255,255,.06)", color: "var(--silver)" }}>Due {task.dueDate}</span>}
                {crew.map(a => <span key={a.id} className="tag-l">{a.name}</span>)}
              </div>

              {/* Special instructions */}
              {task.notes && (
                <div style={{ marginBottom: 16, padding: "10px 12px", background: "rgba(245,158,11,.08)", border: "1px solid rgba(245,158,11,.25)", borderRadius: 8 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "var(--accent)", textTransform: "uppercase", letterSpacing: .6, marginBottom: 4 }}>📝 Special Instructions</div>
                  <div style={{ fontSize: 13 }}>{task.notes}</div>
                  {task.notesEs && task.notesEs !== task.notes && <div style={{ fontSize: 12, color: "var(--slate)", fontStyle: "italic", marginTop: 4 }}>{task.notesEs}</div>}
                </div>
              )}

              {/* Crew comments/questions on this task */}
              {taskComments.length > 0 && (
                <div style={{ marginBottom: 16 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "var(--sky2)", textTransform: "uppercase", letterSpacing: .6, marginBottom: 6 }}>💬 Crew Comments</div>
                  {taskComments.map(l => (
                    <div key={l.id} style={{ marginBottom: 8, padding: "8px 10px", background: "rgba(59,130,246,.06)", borderRadius: 8 }}>
                      <div style={{ fontSize: 11, color: "var(--slate)", marginBottom: 2 }}>{users.find(u => u.id === l.crewId)?.name || l.crewId} · {l.date}</div>
                      <div style={{ fontSize: 13 }}>{l.en}</div>
                      {l.adminReply ? (
                        <div style={{ marginTop: 6, padding: "6px 8px", background: "rgba(16,185,129,.1)", borderRadius: 6, fontSize: 12 }}>
                          <strong style={{ color: "var(--green)" }}>You replied:</strong> {l.adminReply}
                        </div>
                      ) : (
                        <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                          <input className="fi" style={{ flex: 1, padding: "6px 10px", fontSize: 12 }} placeholder="Reply to crew..."
                            value={replyText[l.id] || ""} onChange={e => setReplyText(p => ({ ...p, [l.id]: e.target.value }))}
                            onKeyDown={e => e.key === "Enter" && replyToLogComment(l.id)} />
                          <button className="btn btn-p btn-sm" disabled={replyBusy === l.id || !(replyText[l.id] || "").trim()} onClick={() => replyToLogComment(l.id)}>
                            {replyBusy === l.id ? <span className="spin" /> : "Reply"}
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* Materials requested for this task */}
              {taskMats.length > 0 && (
                <div style={{ marginBottom: 16 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "var(--red)", textTransform: "uppercase", letterSpacing: .6, marginBottom: 6 }}>🔧 Materials Requested</div>
                  {taskMats.map(m => (
                    <div key={m.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 10px", marginBottom: 4, background: m.fulfilled ? "rgba(16,185,129,.08)" : "rgba(239,68,68,.08)", borderRadius: 8 }}>
                      <span style={{ flex: 1, fontSize: 13, textDecoration: m.fulfilled ? "line-through" : "none", opacity: m.fulfilled ? .6 : 1 }}>{m.en}</span>
                      {!m.fulfilled && <button className="btn btn-g btn-sm" onClick={() => fulfillDetailMat(m.id)}>✓ Fulfilled</button>}
                    </div>
                  ))}
                </div>
              )}

              {/* Photos — crew's before/after/concern, plus an office reference photo */}
              <div style={{ marginBottom: 16 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "var(--sky2)", textTransform: "uppercase", letterSpacing: .6, marginBottom: 6 }}>📷 Photos ({taskPhotos.length})</div>
                {taskPhotos.length === 0
                  ? <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>No photos yet — crew's before/after photos will show here, or add a reference photo below so crew knows what's expected.</div>
                  : <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
                      {taskPhotos.map(p => (
                        <div key={p.id} style={{ width: 70, position: "relative" }}>
                          <img src={p.dataUrl || ""} alt={p.type} style={{ width: 70, height: 70, objectFit: "cover", borderRadius: 8, border: `2px solid ${typeColor(p.type)}` }} />
                          <div style={{ position: "absolute", bottom: 0, left: 0, right: 0, background: "rgba(0,0,0,.65)", fontSize: 8, textAlign: "center", color: "#fff", padding: "1px 0", fontWeight: 700, textTransform: "uppercase" }}>{p.type}</div>
                        </div>
                      ))}
                    </div>
                }

                <input ref={refPhotoRef} type="file" accept="image/*" style={{ display: "none" }} onChange={captureRefPhoto} />
                {!refPhoto ? (
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    <button className="btn btn-s btn-sm" style={{ justifyContent: "center" }}
                      onClick={() => { refPhotoRef.current?.setAttribute("capture", "environment"); refPhotoRef.current?.click(); }}>
                      <Icon n="camera" s={15} /> Reference Photo (Camera)
                    </button>
                    <button className="btn btn-s btn-sm" style={{ justifyContent: "center" }} onClick={() => openGallery(captureRefPhoto)}>
                      <Icon n="photo" s={15} /> From File
                    </button>
                  </div>
                ) : (
                  <div>
                    <div style={{ display: "flex", gap: 10, marginBottom: 8, alignItems: "flex-start" }}>
                      <img src={refPhoto.dataUrl} alt="preview" style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 8, border: "2px solid var(--sky2)" }} />
                      <input className="fi" value={refPhotoNote} onChange={e => setRefPhotoNote(e.target.value)} placeholder="What should this show crew..." style={{ padding: "7px 10px", fontSize: 12 }} />
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button className="btn btn-p btn-sm" disabled={refPhotoBusy} onClick={saveRefPhoto}>{refPhotoBusy ? <span className="spin" /> : "💾 Save Reference Photo"}</button>
                      <button className="btn btn-s btn-sm" onClick={() => { setRefPhoto(null); setRefPhotoNote(""); }}>Cancel</button>
                    </div>
                  </div>
                )}
              </div>

              {(task.checklist || []).length > 0 && (
                <div style={{ marginBottom: 16 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "var(--silver)", textTransform: "uppercase", letterSpacing: .6, marginBottom: 6 }}>☑ Checklist ({task.checklist.filter(c => c.done).length}/{task.checklist.length})</div>
                  {task.checklist.map(c => (
                    <div key={c.id} style={{ fontSize: 13, padding: "3px 0", color: c.done ? "var(--green)" : "var(--white)" }}>
                      {c.done ? "✓" : "○"} {c.text}{c.done && c.doneBy ? <span className="muted" style={{ fontSize: 11 }}> — {c.doneBy}</span> : null}
                    </div>
                  ))}
                </div>
              )}
              {task.status === "done" && (
                <div style={{ marginBottom: 16, padding: "10px 12px", borderRadius: 8, background: taskSignoff(signoffs, task.id) ? "rgba(16,185,129,.1)" : "rgba(245,158,11,.08)", border: `1px solid ${taskSignoff(signoffs, task.id) ? "rgba(16,185,129,.3)" : "rgba(245,158,11,.3)"}` }}>
                  {taskSignoff(signoffs, task.id)
                    ? <div style={{ fontSize: 13, color: "var(--green)", fontWeight: 700 }}>✅ Verified by {taskSignoff(signoffs, task.id).name} · {new Date(taskSignoff(signoffs, task.id).date).toLocaleDateString()}</div>
                    : <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                        <span style={{ fontSize: 13, fontWeight: 700, color: "var(--accent)", flex: 1 }}>Crew marked this done — check it.</span>
                        <button className="btn btn-g btn-sm" onClick={() => verifyTask(task, user, setSignoffs)}>✅ Verify</button>
                        <button className="btn btn-s btn-sm" style={{ color: "var(--red)" }} onClick={() => sendBackTask(task, users, setTasks)}>↩ Send back</button>
                      </div>}
                </div>
              )}
              <div className="macts">
                <button className="btn btn-s" onClick={() => { setDetailTask(null); openEdit(task); }}>✎ Edit Task</button>
                <button className="btn btn-p" onClick={() => setDetailTask(null)}>Close</button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

// Office verification of a finished task (field_signoffs row).
async function verifyTask(task, user, setSignoffs) {
  const row = { id: "s" + Date.now(), task_id: task.id, job_id: task.jobId, signed_name: user?.name || "Office", signature_data: "office-verified" };
  try { await sbPost("field_signoffs", row); }
  catch (e) { alert("Verification did not save: " + e.message); return; }
  setSignoffs?.(p => [fromSignoff({ ...row, created_at: new Date().toISOString() }), ...(p || [])]);
  sendPush(task.assignedTo || [], "✅ Task verified", `${task.title} — office signed off. Nice work.`, "/?tab=tasks");
}
// Office rejects a "done": reopen it and tell the crew why.
async function sendBackTask(task, users, setTasks) {
  const reason = window.prompt(`Send "${task.title}" back to the crew? Tell them what still needs doing:`, "");
  if (reason === null) return;
  try { await sbPatch("field_tasks", task.id, { status: "pending", completed_at: null }); }
  catch (e) { alert("Could not reopen task: " + e.message); return; }
  setTasks(p => p.map(t => t.id === task.id ? { ...t, status: "pending", completedAt: null } : t));
  const msg = `↩ Office sent back "${task.title}"${reason.trim() ? `: ${reason.trim()}` : ""}. It's open again in your app.`;
  for (const id of task.assignedTo || []) {
    const phone = users.find(u => u.id === id)?.phone;
    if (phone) fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: phone, body: msg }) }).catch(() => {});
  }
  sendPush(task.assignedTo || [], "↩ Task sent back", msg.slice(0, 120), "/?tab=tasks");
}

// Dashboard card: finished tasks waiting for office sign-off, and crew task
// suggestions waiting to be turned into tasks.
function OfficeFollowUps({ tasks, setTasks, jobs, users, logs, setLogs, signoffs, setSignoffs, user }) {
  const cutoff = new Date(Date.now() - 14 * 86400000).toISOString();
  const needSignoff = tasks.filter(t => t.status === "done" && !t.recurring && (!t.completedAt || t.completedAt >= cutoff) && !taskSignoff(signoffs, t.id));
  const suggestions = (logs || []).filter(l => isSuggestion(l) && !l.resolved);
  const jobName = id => jobs.find(j => j.id === id)?.name || "—";
  const crewName = id => users.find(u => u.id === id)?.name || id;
  const resolveLog = async (l) => {
    try { await sbPatch("field_logs", l.id, { resolved: true }); }
    catch (e) { alert("Could not update: " + e.message); return false; }
    setLogs(p => p.map(x => x.id === l.id ? { ...x, resolved: true } : x));
    return true;
  };
  const makeTask = async (l) => {
    const title = l.en.slice(SUGGEST_PREFIX.length).trim();
    const id = "t" + Date.now();
    const row = { id, job_id: l.jobId, title, title_es: title, notes: null, notes_es: null, assigned_to: [l.crewId], due_date: null, status: "pending", priority: 3, recurring: false, photo_required: false, checklist: [] };
    try { await sbPost("field_tasks", row); }
    catch (e) { alert("Could not create task: " + e.message); return; }
    setTasks(p => [...p, fromTask({ ...row, created_at: new Date().toISOString() })]);
    await resolveLog(l);
    sendPush([l.crewId], "💡 Your idea is now a task", title.slice(0, 100), "/?tab=tasks");
  };
  if (!needSignoff.length && !suggestions.length) return null;
  return (
    <div className="card fade" style={{ marginBottom: 20, border: "1px solid rgba(245,158,11,.4)" }}>
      {needSignoff.length > 0 && <>
        <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 10 }}>✅ Needs sign-off ({needSignoff.length})</div>
        {needSignoff.slice(0, 12).map(t => (
          <div key={t.id} className="flexb" style={{ gap: 8, padding: "7px 0", borderTop: "1px solid var(--border)", flexWrap: "wrap" }}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontWeight: 600, fontSize: 14 }}>{t.title}</div>
              <div className="muted" style={{ fontSize: 11 }}>{jobName(t.jobId)} · {(t.assignedTo || []).map(crewName).join(", ")}{t.completedAt ? ` · done ${new Date(t.completedAt).toLocaleDateString()}` : ""}{(t.checklist || []).length ? ` · ☑ ${t.checklist.filter(c => c.done).length}/${t.checklist.length}` : ""}</div>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn btn-g btn-sm" onClick={() => verifyTask(t, user, setSignoffs)}>✅ Verify</button>
              <button className="btn btn-s btn-sm" style={{ color: "var(--red)" }} onClick={() => sendBackTask(t, users, setTasks)}>↩ Send back</button>
            </div>
          </div>
        ))}
      </>}
      {suggestions.length > 0 && <>
        <div style={{ fontWeight: 700, fontSize: 15, margin: needSignoff.length ? "16px 0 10px" : "0 0 10px" }}>💡 Crew suggestions ({suggestions.length})</div>
        {suggestions.map(l => (
          <div key={l.id} className="flexb" style={{ gap: 8, padding: "7px 0", borderTop: "1px solid var(--border)", flexWrap: "wrap" }}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontWeight: 600, fontSize: 14 }}>{l.en.slice(SUGGEST_PREFIX.length)}</div>
              <div className="muted" style={{ fontSize: 11 }}>{crewName(l.crewId)} · {jobName(l.jobId)} · {l.date}</div>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn btn-p btn-sm" onClick={() => makeTask(l)}>+ Make task</button>
              <button className="btn btn-s btn-sm" onClick={() => resolveLog(l)}>Dismiss</button>
            </div>
          </div>
        ))}
      </>}
    </div>
  );
}

function AdminArchive({ tasks, jobs, users, signoffs }) {
  const fmtDone = iso => iso ? `${localDateOf(iso)} ${new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "";
  const cutoff = new Date(Date.now() - 24 * 3600000).toISOString();
  const allArchived = tasks.filter(t => t.status === "done" && t.completedAt && t.completedAt < cutoff);
  // Search by date completed or date entered (local dates, inclusive range)
  const [dateMode, setDateMode] = useState("completed");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [q, setQ] = useState("");
  const crewName = id => users.find(u => u.id === id)?.name || id;
  const dayOf = t => localDateOf(dateMode === "completed" ? t.completedAt : t.createdTs);
  const lo = from && to && from > to ? to : from, hi = from && to && from > to ? from : to;
  const ql = q.trim().toLowerCase();
  const archived = allArchived.filter(t => {
    const d = dayOf(t);
    if (lo && (!d || d < lo)) return false;
    if (hi && (!d || d > hi)) return false;
    if (ql) {
      const jn = jobs.find(j => j.id === t.jobId)?.name || "";
      const hay = [t.title, t.titleEs, t.notes, jn, ...(t.assignedTo || []).map(crewName), t.completedBy ? crewName(t.completedBy) : ""].join(" ").toLowerCase();
      if (!hay.includes(ql)) return false;
    }
    return true;
  });
  const filtering = !!(lo || hi || ql);
  const byJob = jobs
    .map(j => ({ job: j, jt: archived.filter(t => t.jobId === j.id) }))
    .filter(x => x.jt.length > 0);

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 6 }}><h2 className="h2">Archive</h2></div>
      <p className="muted" style={{ fontSize: 13, marginBottom: 14 }}>Completed tasks older than 24 hours — read-only record for payroll and reporting. Tasks here can never be deleted.</p>
      <div className="card" style={{ padding: 12, marginBottom: 16 }}>
        <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
          {[["completed", "Date completed"], ["entered", "Date entered"]].map(([k, l]) => (
            <button key={k} className={`btn btn-sm ${dateMode === k ? "btn-p" : "btn-s"}`} onClick={() => setDateMode(k)}>{l}</button>
          ))}
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}>
          <div style={{ flex: "1 1 130px" }}><label className="fl">From</label><input className="fi" type="date" value={from} onChange={e => setFrom(e.target.value)} /></div>
          <div style={{ flex: "1 1 130px" }}><label className="fl">To</label><input className="fi" type="date" value={to} onChange={e => setTo(e.target.value)} /></div>
          <div style={{ flex: "2 1 180px" }}><label className="fl">Search</label><input className="fi" placeholder="Task, job, or crew…" value={q} onChange={e => setQ(e.target.value)} /></div>
          {filtering && <button className="btn btn-s btn-sm" onClick={() => { setFrom(""); setTo(""); setQ(""); }}>Clear</button>}
        </div>
        <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
          {filtering ? `${archived.length} of ${allArchived.length} archived tasks match` : `${allArchived.length} archived tasks`}
        </div>
      </div>
      {byJob.length === 0
        ? <div className="empty"><p>{filtering ? "No archived tasks match that search." : "No archived tasks yet."}</p></div>
        : byJob.map(({ job, jt }) => (
          <div key={job.id} className="jobsec">
            <div className="jobhead">
              <div><div className="jobname">{job.name}</div><MapAddr addr={job.address} /></div>
              <span className="tag-l">{jt.length} archived</span>
            </div>
            {jt.sort((a, b) => (b.completedAt || "").localeCompare(a.completedAt || "")).map(task => {
              const crew = (task.assignedTo || []).map(id => crewName(id));
              const so = taskSignoff(signoffs, task.id);
              const cl = task.checklist || [];
              return (
                <div key={task.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 14px", borderTop: "1px solid rgba(255,255,255,.05)" }}>
                  <Icon n="check" s={14} c="var(--green)" />
                  <div className="tinfo" style={{ flex: 1 }}>
                    <div className="ten" style={{ opacity: 0.9 }}>{task.title}</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "4px 0" }}>
                      <span className="tag" style={{ background: "rgba(16,185,129,.18)", color: "var(--green)", fontWeight: 800 }}>
                        ✓ COMPLETED{task.completedAt ? ` · ${fmtDone(task.completedAt)}` : ""}
                      </span>
                      <span className="tag" style={{ background: "rgba(255,255,255,.06)", color: task.completedBy ? "var(--green)" : "var(--slate)", fontWeight: 700 }}>
                        {task.completedBy ? `Checked done by ${crewName(task.completedBy)}` : "Checked done by: not recorded"}
                      </span>
                      {so
                        ? <span className="tag" style={{ background: "rgba(16,185,129,.12)", color: "var(--green)", fontWeight: 700 }}>✅ Verified by {so.name || "office"} · {localDateOf(so.date)}</span>
                        : <span className="tag" style={{ background: "rgba(245,158,11,.12)", color: "var(--accent)", fontWeight: 700 }}>Not verified by office</span>}
                      {cl.length > 0 && <span className="tag" style={{ background: "rgba(255,255,255,.06)", color: "var(--silver)" }}>☑ {cl.filter(c => c.done).length}/{cl.length} steps</span>}
                      {task.createdTs && <span className="tag" style={{ background: "rgba(255,255,255,.06)", color: "var(--silver)" }}>Entered {localDateOf(task.createdTs)}</span>}
                    </div>
                    <div className="tmeta">
                      {crew.map((n, i) => <span key={i} className="tag-l" style={{ marginRight: 3 }}>{n}</span>)}
                      {task.dueDate && <span className="tag" style={{ background: "rgba(255,255,255,.06)", color: "var(--silver)" }}>Due {task.dueDate}</span>}
                    </div>
                  </div>
                  <Icon n="lock" s={13} c="var(--slate)" />
                </div>
              );
            })}
          </div>
        ))
      }
    </div>
  );
}

function CalendarReport({ rangeStart, rangeEnd, reportJob, setReportJob, onClose, tasks, receipts, jobs, users, today, photos }) {
  const lo = rangeStart < rangeEnd ? rangeStart : rangeEnd;
  const hi = rangeStart < rangeEnd ? rangeEnd   : rangeStart;
  const rTasks    = tasks.filter(t => (reportJob === "all" || t.jobId === reportJob) && t.dueDate && t.dueDate >= lo && t.dueDate <= hi);
  const rReceipts = receipts.filter(r => (reportJob === "all" || r.jobId === reportJob) && r.createdAt >= lo && r.createdAt <= hi);
  const rPhotos   = (photos||[]).filter(p => (reportJob === "all" || p.jobId === reportJob) && (p.date||"").slice(0,10) >= lo && (p.date||"").slice(0,10) <= hi);
  const totalSpend = rReceipts.reduce((s, r) => s + (+r.amount || 0), 0);
  const jobName = reportJob === "all" ? "All Jobs" : jobs.find(j => j.id === reportJob)?.name || reportJob;
  const [lightbox, setLightbox] = useState(null);
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 700, width: "100%", maxHeight: "90vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
        <div className="flexb" style={{ marginBottom: 18 }}>
          <div>
            <div className="mt" style={{ marginBottom: 4 }}>📊 Job Report</div>
            <div className="muted" style={{ fontSize: 12 }}>{lo} → {hi} · {jobName}</div>
          </div>
          <button className="btn btn-p btn-sm" onClick={() => window.print()}><Icon n="print" s={14} /> Print</button>
        </div>
        <div className="fg"><label className="fl">Filter by Job</label>
          <select className="fi" value={reportJob} onChange={e => setReportJob(e.target.value)}>
            <option value="all">All Jobs</option>{jobs.map(j => <option key={j.id} value={j.id}>{j.name}</option>)}
          </select>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10, marginBottom: 18 }}>
          {[["Tasks", rTasks.length, "var(--sky2)"], ["Complete", rTasks.filter(t=>t.status==="done").length, "var(--green)"], [`$${totalSpend.toFixed(2)} spent`, "", "var(--accent)"]].map(([l,n,c]) => (
            <div key={l} style={{ textAlign:"center",padding:"12px 8px",background:"rgba(0,0,0,.2)",borderRadius:10 }}>
              <div style={{ fontFamily:"'Barlow Condensed'",fontSize:24,fontWeight:800,color:c }}>{n}</div>
              <div className="muted" style={{ fontSize:11 }}>{l}</div>
            </div>
          ))}
        </div>
        {rTasks.length > 0 && (
          <div style={{ marginBottom: 18 }}>
            <div style={{ fontFamily:"'Barlow Condensed'",fontSize:15,fontWeight:700,marginBottom:10,color:"var(--sky2)" }}>TASKS</div>
            <div className="tbl-wrap"><table><thead><tr><th>Job</th><th>Task</th><th>Assigned</th><th>Due</th><th>Status</th></tr></thead>
              <tbody>{rTasks.map(t => {
                const job = jobs.find(j=>j.id===t.jobId);
                const assigned = (t.assignedTo||[]).map(id=>users.find(u=>u.id===id)?.name?.split(" ")[0]).filter(Boolean).join(", ");
                const s = t.status==="done"?"done":(t.dueDate&&t.dueDate<today?"overdue":"pending");
                return <tr key={t.id}>
                  <td data-l="Job"><span className="tag-l" style={{ fontSize:11 }}>{job?.name}</span></td>
                  <td data-l="Task" style={{ fontWeight:600 }}>{t.title}</td>
                  <td data-l="Assigned" className="muted">{assigned}</td>
                  <td data-l="Due" className="muted">{t.dueDate}</td>
                  <td data-l="Status"><span className={`tag tag-${s}`}>{s}</span></td>
                </tr>;
              })}</tbody>
            </table></div>

          </div>
        )}
        {rReceipts.length > 0 && (
          <div>
            <div style={{ fontFamily:"'Barlow Condensed'",fontSize:15,fontWeight:700,marginBottom:10,color:"var(--accent)" }}>RECEIPTS</div>
            <div className="tbl-wrap"><table><thead><tr><th>Date</th><th>Job</th><th>Vendor</th><th>By</th><th>Paid By</th><th style={{ textAlign:"right" }}>Amount</th></tr></thead>
              <tbody>{rReceipts.map(r => {
                const j=jobs.find(x=>x.id===r.jobId), cr=users.find(u=>u.id===r.crewId);
                return <tr key={r.id}>
                  <td data-l="Date" className="muted">{r.createdAt}</td>
                  <td data-l="Job"><span className="tag-l" style={{ fontSize:11 }}>{j?.name}</span></td>
                  <td data-l="Vendor">{r.store}</td>
                  <td data-l="By" className="muted">{cr?.name}</td>
                  <td data-l="Paid"><span className={"tag "+(r.paidBy==="crew"?"tag-overdue":"tag-done")}>{r.paidBy==="crew"?"Crew":"Company"}</span></td>
                  <td data-l="Amount" style={{ textAlign:"right",fontWeight:700,color:"var(--accent)",fontFamily:"'Barlow Condensed'",fontSize:15 }}>${(+r.amount).toFixed(2)}</td>
                </tr>;
              })}</tbody>
            </table></div>
            <div style={{ textAlign:"right",marginTop:10,fontFamily:"'Barlow Condensed'",fontSize:20,fontWeight:800,color:"var(--accent)" }}>Total: ${totalSpend.toFixed(2)}</div>
          </div>
        )}
        {/* Photos */}
        {rPhotos.length > 0 && (
          <div style={{ marginBottom: 18 }}>
            <div style={{ fontFamily:"'Barlow Condensed'",fontSize:15,fontWeight:700,marginBottom:10,color:"var(--sky2)" }}>
              PHOTOS ({rPhotos.length})
            </div>
            <div style={{ display:"flex", flexWrap:"wrap", gap:8 }}>
              {rPhotos.map((p, i) => (
                <div key={i} onClick={() => setLightbox(p)}
                  style={{ position:"relative", width:72, height:72, borderRadius:8, overflow:"hidden", cursor:"zoom-in", flexShrink:0,
                    border:`2px solid ${p.type==="before"?"var(--orange)":p.type==="after"?"var(--green)":"var(--red)"}` }}>
                  {p.dataUrl
                    ? <img src={p.dataUrl} alt={p.type} style={{ width:"100%", height:"100%", objectFit:"cover" }} />
                    : <div style={{ width:"100%", height:"100%", display:"flex", alignItems:"center", justifyContent:"center", background:"rgba(0,0,0,.3)" }}><Icon n="camera" s={22} c="var(--slate)" /></div>}
                  <div style={{ position:"absolute", bottom:0, left:0, right:0, background:"rgba(0,0,0,.65)", fontSize:9, textAlign:"center", color:"#fff", padding:"1px 0", fontWeight:700, textTransform:"uppercase" }}>
                    {p.type}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {rTasks.length === 0 && rReceipts.length === 0 && rPhotos.length === 0 && (
          <div className="empty"><p>No data in this range for {jobName}.</p></div>
        )}
        <div className="macts"><button className="btn btn-s" onClick={onClose}>Close</button></div>

        {/* Lightbox */}
        {lightbox && (
          <div style={{ position:"fixed", inset:0, background:"rgba(0,0,0,.92)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:400, padding:18 }}
            onClick={() => setLightbox(null)}>
            <div style={{ maxWidth:"90vw", textAlign:"center" }} onClick={e => e.stopPropagation()}>
              <img src={lightbox.dataUrl} alt={lightbox.type} style={{ maxWidth:"100%", maxHeight:"75vh", borderRadius:12, objectFit:"contain" }} />
              {lightbox.note && <div style={{ marginTop:10, color:"var(--white)", fontSize:14, background:"rgba(0,0,0,.5)", padding:"6px 14px", borderRadius:8, display:"inline-block" }}>{lightbox.note}</div>}
              <div style={{ marginTop:12 }}><button className="btn btn-s" onClick={() => setLightbox(null)}>Close</button></div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Calendar({ tasks, setTasks, jobs, users, receipts, photos, logs }) {
  const [d, setD]         = useState(new Date());
  const [view, setView]   = useState("job");
  const [filter, setFilter] = useState("all");
  const [rangeStart, setRangeStart] = useState(null);
  const [rangeEnd,   setRangeEnd]   = useState(null);
  const [dragging,   setDragging]   = useState(false);
  const [reportModal, setReportModal] = useState(false);
  const [reportJob,  setReportJob]  = useState("all");
  const [selectedDay, setSelectedDay] = useState(null); // date string — day detail panel
  const [checkins, setCheckins] = useState([]); // field_checkins for the visible month
  const [editTask,   setEditTask]   = useState(null);   // task being edited
  const [editForm,   setEditForm]   = useState({});
  const [confirmDel, setConfirmDel] = useState(null);   // taskId to delete
  const [addForDay,  setAddForDay]  = useState(null);   // date string — add task for day
  const [newTask,    setNewTask]    = useState({ jobId:"", title:"", assignedTo:[] });
  const y = d.getFullYear(), mo = d.getMonth();
  const first = new Date(y, mo, 1).getDay(), days = new Date(y, mo + 1, 0).getDate();
  const today = localDate();
  const mn = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  const dn = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];

  const ds = (day) => `${y}-${String(mo+1).padStart(2,"0")}-${String(day).padStart(2,"0")}`;

  useEffect(() => {
    const lo = `${y}-${String(mo+1).padStart(2,"0")}-01`;
    const hi = `${y}-${String(mo+1).padStart(2,"0")}-${String(days).padStart(2,"0")}`;
    sbGet("field_checkins", `work_date=gte.${lo}&work_date=lte.${hi}&order=check_in.asc`)
      .then(rows => setCheckins((rows || []).map(fromCheckin)))
      .catch(() => setCheckins([]));
  }, [y, mo, days]);

  const inRange = (dateStr) => {
    if (!rangeStart || !rangeEnd) return false;
    const lo = rangeStart < rangeEnd ? rangeStart : rangeEnd;
    const hi = rangeStart < rangeEnd ? rangeEnd   : rangeStart;
    return dateStr >= lo && dateStr <= hi;
  };
  const isRangeEdge = (dateStr) => dateStr === rangeStart || dateStr === rangeEnd;

  const handleDayDown = (day) => { const ds2 = ds(day); setRangeStart(ds2); setRangeEnd(ds2); setDragging(true); };
  const handleDayEnter = (day) => { if (dragging) setRangeEnd(ds(day)); };
  const handleDayUp = () => setDragging(false);

  const clearRange = () => { setRangeStart(null); setRangeEnd(null); };

  const openDay = (dateStr, e) => {
    // Don't open day panel while doing range drag
    if (dragging) return;
    setSelectedDay(dateStr);
    setAddForDay(null);
  };

  const todayStr = localDate();

  const toggleTaskStatus = async (task) => {
    const next = task.status === "done" ? "pending" : "done";
    const at = next === "done" ? new Date().toISOString() : null;
    setTasks(p => p.map(t => t.id === task.id ? { ...t, status: next, completedAt: at } : t));
    if (!await saveTaskStatus(task.id, { status: next, completed_at: at })) setTasks(p => p.map(t => t.id === task.id ? { ...t, status: task.status, completedAt: task.completedAt } : t));
  };

  const deleteCalTask = async (id) => {
    if (tasks.find(t => t.id === id)?.status === "done") { setConfirmDel(null); return; }
    setTasks(p => p.filter(t => t.id !== id));
    try { await sbDelete("field_tasks", id); } catch {}
    setConfirmDel(null);
  };

  const saveEditTask = async () => {
    if (!editTask) return;
    // Was never re-translating on a title change (unlike saveEdit(), the
    // task-list edit path a few lines up) -- title_es just went stale,
    // showing whatever Spanish text existed for the OLD title forever.
    let titleEs = editTask.titleEs;
    if (editForm.title !== editTask.title && settings?.gtKey) {
      try { titleEs = await translateText(editForm.title, "es", settings.gtKey); }
      catch { titleEs = editForm.title; }
    }
    setTasks(p => p.map(t => t.id === editTask.id ? { ...t, ...editForm, titleEs: titleEs || editForm.title } : t));
    const patch = {};
    if (editForm.title)   { patch.title = editForm.title; patch.title_es = titleEs || editForm.title; }
    if (editForm.dueDate !== undefined) patch.due_date = editForm.dueDate || null;
    try { await sbFetch(`field_tasks?id=eq.${editTask.id}`, { method:"PATCH", body: JSON.stringify(patch), prefer:"return=minimal" }); } catch {}
    setEditTask(null);
  };

  const addTaskForDay = async () => {
    if (!newTask.title || !newTask.jobId) return;
    const id = "t" + Date.now();
    // Was never translating at all (unlike add()/saveTask() elsewhere) --
    // titleEs was just a copy of the English title, so a Spanish-language
    // device showed the same English text as everyone else for any task
    // created from this calendar day-view screen.
    let titleEs = newTask.title;
    if (settings?.gtKey) { try { titleEs = (await translateText(newTask.title, "es", settings.gtKey)) || newTask.title; } catch {} }
    const task = { id, jobId: newTask.jobId, title: newTask.title, titleEs, assignedTo: newTask.assignedTo, dueDate: addForDay, status:"pending", createdAt: todayStr };
    setTasks(p => [...p, task]);
    const row = { id, job_id: newTask.jobId, title: newTask.title, title_es: titleEs, assigned_to: newTask.assignedTo, due_date: addForDay, status:"pending" };
    try { await sbPost("field_tasks", row); } catch { enqueue({ table:"field_tasks", payload: row }); }
    setNewTask({ jobId:"", title:"", assignedTo:[] });
    setAddForDay(null);
  };

  // Status colors (primary visual language)
  const statusColor = task => {
    if (task.status === "done")    return "#10b981"; // green
    if (task.dueDate && task.dueDate < today) return "#ef4444"; // red overdue
    return "#3b82f6"; // blue pending
  };

  // Per-worker palette for worker view legend
  const crew = users.filter(u => u.role === "crew" && !u.archived);
  const workerColors = ["#3b82f6","#10b981","#f59e0b","#8b5cf6","#ec4899","#06b6d4","#f97316","#84cc16"];
  const workerColor  = id => workerColors[crew.findIndex(u => u.id === id) % workerColors.length] || "#64748b";

  // Filtered tasks
  const ft = tasks.filter(task => {
    if (filter === "all") return true;
    if (view === "job")    return task.jobId === filter;
    if (view === "worker") return (Array.isArray(task.assignedTo) ? task.assignedTo.includes(filter) : task.assignedTo === filter);
    return true;
  });

  // Events per day: assigned, due, and actual completion date.
  // completedAt already exists on historical tasks, so completion events are retroactive.
  const eventsForDay = (day) => {
    const date = ds(day);
    const evs = [];
    ft.forEach(task => {
      const completedDate = task.completedAt ? localDateOf(task.completedAt) : "";
      if (completedDate === date) evs.push({ task, kind: "completed" });
      if (task.dueDate === date && completedDate !== date) evs.push({ task, kind: "due" });
      else if (task.createdAt === date && completedDate !== date && task.dueDate !== date) evs.push({ task, kind: "issued" });
    });
    return evs;
  };

  const checkinsForDay = (date) => checkins.filter(c => c.date === date)
    .sort((a,b) => (a.checkIn||"").localeCompare(b.checkIn||""));

  const noteForCheckin = (ci) => (logs || [])
    .filter(l => l.crewId === ci.crewId && l.date === ci.date && (!l.jobId || l.jobId === ci.jobId))
    .map(l => l.en).filter(Boolean).join(" — ");

  const fmtTime = iso => iso ? new Date(iso).toLocaleTimeString([], { hour:"2-digit", minute:"2-digit" }) : "";

  const chipColor = (ev) => {
    if (ev.kind === "completed") return "#10b981"; // green = completed that day
    if (ev.kind === "issued") return "#64748b"; // grey = issued/assigned
    return statusColor(ev.task);               // status color on due date
  };

  const chipLabel = (ev) => {
    const base = ev.task.title.slice(0, 14);
    const suffix = view === "job"
      ? (ev.task.assignedTo?.[0] ? " · " + (users.find(u=>u.id===ev.task.assignedTo[0])?.name?.split(" ")[0]||"") : "")
      : (" · " + (jobs.find(j=>j.id===ev.task.jobId)?.name?.slice(0,10)||""));
    const prefix = ev.kind === "completed" ? "✓ " : ev.kind === "issued" ? "📋 " : "";
    return prefix + base + suffix;
  };

  return (
    <div>
      {/* ── Controls ── */}
      <div className="flexb" style={{ marginBottom: 16, flexWrap: "wrap", gap: 10 }}>
        <h2 className="h2">Calendar</h2>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          {/* View toggle */}
          <div style={{ display: "flex", borderRadius: 8, overflow: "hidden", border: "1px solid var(--border)" }}>
            <button onClick={() => { setView("job");    setFilter("all"); }}
              style={{ padding: "7px 14px", fontSize: 12, fontWeight: 700, fontFamily: "'Barlow Condensed'", border: "none", cursor: "pointer",
                background: view==="job" ? "var(--sky-dim)" : "rgba(255,255,255,.06)", color: view==="job" ? "#fff" : "var(--silver)" }}>
              By Job
            </button>
            <button onClick={() => { setView("worker"); setFilter("all"); }}
              style={{ padding: "7px 14px", fontSize: 12, fontWeight: 700, fontFamily: "'Barlow Condensed'", border: "none", cursor: "pointer",
                background: view==="worker" ? "var(--sky-dim)" : "rgba(255,255,255,.06)", color: view==="worker" ? "#fff" : "var(--silver)" }}>
              By Worker
            </button>
          </div>
          {/* Filter dropdown */}
          <select className="fi" style={{ width: "auto", padding: "8px 13px" }} value={filter} onChange={e => setFilter(e.target.value)}>
            <option value="all">{view === "job" ? "All Jobs" : "All Workers"}</option>
            {view === "job"
              ? jobs.map(j => <option key={j.id} value={j.id}>{j.name}</option>)
              : crew.map(u => <option key={u.id} value={u.id}>{u.name}</option>)
            }
          </select>
          {/* Month nav */}
          <button className="btn btn-s btn-sm" onClick={() => setD(new Date(y, mo-1, 1))}>‹</button>
          <span style={{ padding: "8px 14px", fontFamily: "'Barlow Condensed'", fontWeight: 700, fontSize: 17, whiteSpace: "nowrap" }}>{mn[mo]} {y}</span>
          <button className="btn btn-s btn-sm" onClick={() => setD(new Date(y, mo+1, 1))}>›</button>
          <button className="btn btn-s btn-sm" onClick={() => window.print()}><Icon n="print" s={14} /> Print</button>
          {rangeStart && rangeEnd && rangeStart !== rangeEnd && (
            <button className="btn btn-a btn-sm" onClick={() => { setReportJob("all"); setReportModal(true); }}>
              📊 Report ({rangeStart} → {rangeEnd})
            </button>
          )}
          {rangeStart && <button className="btn btn-s btn-sm" onClick={clearRange}>✕ Clear</button>}
        </div>
      </div>

      {/* ── Calendar grid ── */}
      <div className="card" style={{ padding: 14 }}
        onMouseLeave={() => { if (dragging) setDragging(false); }}
        onMouseUp={handleDayUp}>
        <p style={{ fontSize: 11, color: "var(--slate)", marginBottom: 8 }}>Click + drag days to select a date range, then click <strong>Report</strong>.</p>
        <div className="cal-grid">
          {dn.map(x => <div key={x} className="cal-h">{x}</div>)}
          {Array(first).fill(0).map((_, i) => <div key={"e"+i} className="cal-d" style={{ opacity: .2 }} />)}
          {Array(days).fill(0).map((_, i) => {
            const day = i + 1, evs = eventsForDay(day), date = ds(day);
            const dayCheckins = checkinsForDay(date);
            const ranged = inRange(date), edge = isRangeEdge(date);
            const isSelected = selectedDay === date;
            return <div key={day}
              className={`cal-d ${date === today ? "today" : ""}`}
              style={{ cursor:"pointer", userSelect:"none",
                background: isSelected ? "rgba(245,158,11,.18)" : edge ? "rgba(59,130,246,.35)" : ranged ? "rgba(59,130,246,.15)" : undefined,
                borderColor: isSelected ? "var(--accent)" : edge ? "var(--sky)" : ranged ? "rgba(59,130,246,.4)" : undefined }}
              onMouseDown={() => handleDayDown(day)}
              onMouseEnter={() => handleDayEnter(day)}
              onMouseUp={() => { handleDayUp(); openDay(date); }}>
              <div style={{ fontWeight:700, color: isSelected ? "var(--accent)" : edge ? "var(--sky2)" : "var(--silver)", marginBottom:3 }}>{day}</div>
              {evs.slice(0, 3).map((ev, ei) => (
                <div key={ei} className="cal-ev"
                  title={`${ev.task.title} — ${ev.kind === "issued" ? "Issued" : ev.task.status}`}
                  style={{ background: chipColor(ev), opacity: ev.kind === "issued" ? .75 : 1, cursor:"pointer" }}
                  onClick={e => { e.stopPropagation(); setSelectedDay(date); }}>
                  {chipLabel(ev).slice(0, 18)}
                </div>
              ))}
              {evs.length > 3 && <div style={{ fontSize:9, color:"var(--slate)", marginTop:2 }}>+{evs.length-3} more</div>}
              {dayCheckins.length > 0 && (
                <div style={{ fontSize:9, color:"var(--accent)", marginTop:3, fontWeight:700 }}
                  onClick={e => { e.stopPropagation(); setSelectedDay(date); }}>
                  🕐 {dayCheckins.length} check-in{dayCheckins.length!==1?"s":""}
                </div>
              )}
            </div>;
          })}
        </div>
      </div>

      {/* ── Day Detail Panel ── */}
      {selectedDay && (() => {
        const dayTasks = ft.filter(t => t.dueDate === selectedDay || t.createdAt === selectedDay || (t.completedAt && localDateOf(t.completedAt) === selectedDay));
        const dayCheckins = checkinsForDay(selectedDay);
        const dn2 = new Date(selectedDay + "T12:00:00").toLocaleDateString([], { weekday:"long", month:"long", day:"numeric" });
        return (
          <div className="card" style={{ marginBottom: 16, borderLeft:"4px solid var(--accent)" }}>
            <div className="flexb" style={{ marginBottom:12 }}>
              <div>
                <div style={{ fontFamily:"'Barlow Condensed'", fontSize:18, fontWeight:800, color:"var(--accent)" }}>{dn2}</div>
                <div className="muted" style={{ fontSize:12 }}>{dayTasks.length} task{dayTasks.length!==1?"s":""} · {dayCheckins.length} check-in{dayCheckins.length!==1?"s":""} on this date</div>
              </div>
              <div style={{ display:"flex", gap:8 }}>
                <button className="btn btn-p btn-sm" onClick={() => { setAddForDay(selectedDay); setNewTask({ jobId:"", title:"", assignedTo:[] }); }}>
                  + Add Task
                </button>
                <button className="btn btn-s btn-sm" onClick={() => setSelectedDay(null)}>✕</button>
              </div>
            </div>

            {dayCheckins.length > 0 && (
              <div style={{ marginBottom:16 }}>
                <div style={{ fontSize:11, fontWeight:700, textTransform:"uppercase", letterSpacing:.6, color:"var(--accent)", marginBottom:6 }}>🕐 Check-ins</div>
                {dayCheckins.map(ci => {
                  const crewName = users.find(u => u.id === ci.crewId)?.name || ci.crewId;
                  const jobName = jobs.find(j => j.id === ci.jobId)?.name || "—";
                  const note = noteForCheckin(ci);
                  return (
                    <div key={ci.id} style={{ padding:"8px 10px", marginBottom:6, background:"rgba(255,255,255,.03)", borderRadius:8 }}>
                      <div style={{ display:"flex", justifyContent:"space-between", flexWrap:"wrap", gap:6 }}>
                        <span style={{ fontWeight:600, fontSize:13 }}>{crewName} <span style={{ color:"var(--silver)", fontWeight:400 }}>· {jobName}</span></span>
                        <span style={{ fontSize:12, fontFamily:"monospace", color:"var(--silver)" }}>
                          {fmtTime(ci.checkIn)} – {ci.checkOut ? fmtTime(ci.checkOut) : "still on site"} ({(+ci.hours||0).toFixed(1)}h)
                        </span>
                      </div>
                      {note && <div style={{ fontSize:12, color:"var(--mist)", marginTop:4 }}>{note}</div>}
                    </div>
                  );
                })}
              </div>
            )}

            {dayTasks.length === 0
              ? <div className="empty" style={{ padding:"12px 0" }}><p style={{ fontSize:13 }}>No tasks due or created on this day.</p></div>
              : dayTasks.map(task => {
                  const job = jobs.find(j => j.id === task.jobId);
                  const assigned = (task.assignedTo||[]).map(id => users.find(u => u.id === id)?.name?.split(" ")[0]).filter(Boolean).join(", ");
                  const s = task.status === "done" ? "done" : (task.dueDate && task.dueDate < todayStr ? "overdue" : "pending");
                  return (
                    <div key={task.id} style={{ display:"flex", alignItems:"flex-start", gap:10, padding:"10px 0", borderBottom:"1px solid rgba(255,255,255,.05)" }}>
                      <input type="checkbox" checked={task.status === "done"} onChange={() => toggleTaskStatus(task)}
                        style={{ width:18, height:18, accentColor:"var(--sky)", marginTop:2, flexShrink:0 }} />
                      <div style={{ flex:1 }}>
                        <div style={{ fontWeight:600, fontSize:14, textDecoration:task.status==="done"?"line-through":"none", opacity:task.status==="done"?.6:1 }}>{task.title}</div>
                        <div style={{ fontSize:11, color:"var(--silver)", marginTop:2 }}>
                          <span className={`tag tag-${s}`} style={{ marginRight:6 }}>{s}</span>
                          {job?.name && <span className="tag-l" style={{ fontSize:10, marginRight:6 }}>{job.name}</span>}
                          {assigned && <span style={{ color:"var(--slate)" }}>{assigned}</span>}
                        </div>
                      </div>
                      <div style={{ display:"flex", gap:6, flexShrink:0 }}>
                        <button className="btn btn-s btn-sm btn-ic" title="Edit" onClick={() => { setEditTask(task); setEditForm({ title:task.title, dueDate:task.dueDate||"" }); }}>
                          <Icon n="pen" s={13}/>
                        </button>
                        {task.status !== "done" && <button className="btn btn-s btn-sm btn-ic" style={{ color:"var(--red)" }} title="Delete" onClick={() => setConfirmDel(task.id)}>
                          <Icon n="x" s={13}/>
                        </button>}
                      </div>
                    </div>
                  );
                })
            }
          </div>
        );
      })()}

      {/* ── Legend ── */}
      <div className="card">
        <div className="ct">Legend</div>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 12 }}>
          {[["#64748b","📋 Issued / Assigned"],["#3b82f6","Pending (due)"],["#10b981","✓ Complete"],["#ef4444","⚠ Overdue"]].map(([c,l]) => (
            <div key={l} style={{ display: "flex", alignItems: "center", gap: 7 }}>
              <div style={{ width: 13, height: 13, borderRadius: 3, background: c }} /><span style={{ fontSize: 13 }}>{l}</span>
            </div>
          ))}
        </div>
        {view === "worker" && (
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", paddingTop: 10, borderTop: "1px solid var(--border)" }}>
            {crew.map(u => (
              <div key={u.id} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
                <div style={{ width: 10, height: 10, borderRadius: "50%", background: workerColor(u.id) }} />{u.name}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Edit Task Modal ── */}
      {editTask && (
        <div className="modal-bg" onClick={() => setEditTask(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="mt">Edit Task</div>
            <div className="fg"><label className="fl">Task Title</label>
              <input className="fi" value={editForm.title} onChange={e => setEditForm(p=>({...p,title:e.target.value}))} /></div>
            <div className="fg"><label className="fl">Due Date</label>
              <input className="fi" type="date" value={editForm.dueDate} onChange={e => setEditForm(p=>({...p,dueDate:e.target.value}))} /></div>
            <div className="macts">
              {editTask?.status !== "done" && <button className="btn btn-s" style={{ marginRight:"auto", color:"var(--red)" }} onClick={() => { setConfirmDel(editTask.id); setEditTask(null); }}>Delete</button>}
              <button className="btn btn-s" onClick={() => setEditTask(null)}>Cancel</button>
              <button className="btn btn-p" onClick={saveEditTask}>Save</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Delete Confirm ── */}
      {confirmDel && (
        <div className="modal-bg" onClick={() => setConfirmDel(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="mt">Delete this task?</div>
            <p className="muted" style={{ lineHeight:1.6 }}>Permanently removes the task and all its history. Cannot be undone.</p>
            <div className="macts">
              <button className="btn btn-s" onClick={() => setConfirmDel(null)}>Cancel</button>
              <button className="btn" style={{ background:"linear-gradient(135deg,#dc2626,var(--red))",color:"#fff" }} onClick={() => deleteCalTask(confirmDel)}>Delete</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Add Task for Day ── */}
      {addForDay && (
        <div className="modal-bg" onClick={() => setAddForDay(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="mt">Add Task — {new Date(addForDay+"T12:00:00").toLocaleDateString([], { month:"long", day:"numeric" })}</div>
            <div className="fg"><label className="fl">Job</label>
              <select className="fi" value={newTask.jobId} onChange={e => setNewTask(p=>({...p,jobId:e.target.value}))}>
                <option value="">Select job...</option>
                {jobs.filter(j=>j.status!=="closed").map(j=><option key={j.id} value={j.id}>{j.name}</option>)}
              </select></div>
            <div className="fg"><label className="fl">Task Description</label>
              <input className="fi" value={newTask.title} onChange={e => setNewTask(p=>({...p,title:e.target.value}))} placeholder="What needs to be done..." /></div>
            <div className="fg"><label className="fl">Assign To</label>
              <div style={{ background:"rgba(0,0,0,.15)", borderRadius:10, padding:"4px", border:"1px solid var(--border)" }}>
                {users.filter(u=>u.role==="crew"&&!u.archived).map(u => (
                  <label key={u.id} style={{ display:"flex", alignItems:"center", gap:10, padding:"7px 10px", cursor:"pointer", borderRadius:8,
                    background:newTask.assignedTo.includes(u.id)?"rgba(59,130,246,.1)":"transparent" }}>
                    <input type="checkbox" checked={newTask.assignedTo.includes(u.id)}
                      onChange={() => setNewTask(p=>({...p, assignedTo: p.assignedTo.includes(u.id)?p.assignedTo.filter(x=>x!==u.id):[...p.assignedTo,u.id] }))}
                      style={{ accentColor:"var(--sky)", width:16, height:16 }} />
                    <span style={{ fontSize:14 }}>{u.name}</span>
                  </label>
                ))}
              </div></div>
            <div className="macts">
              <button className="btn btn-s" onClick={() => setAddForDay(null)}>Cancel</button>
              <button className="btn btn-p" disabled={!newTask.title||!newTask.jobId} onClick={addTaskForDay}>Add Task</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Report Modal ── */}
      {reportModal && rangeStart && rangeEnd && (
        <CalendarReport rangeStart={rangeStart} rangeEnd={rangeEnd} reportJob={reportJob}
          setReportJob={setReportJob} onClose={() => setReportModal(false)}
          tasks={tasks} receipts={receipts || []} photos={photos || []} jobs={jobs} users={users} today={today} />
      )}

      {/* ── Print-only task list ── */}
      <div style={{ display: "none" }} className="print-task-list">
        <h3 style={{ marginBottom: 12 }}>{mn[mo]} {y} — {view === "job" ? "By Job" : "By Worker"}{filter !== "all" ? ` — ${view==="job" ? jobs.find(j=>j.id===filter)?.name : users.find(u=>u.id===filter)?.name}` : ""}</h3>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
          <thead><tr style={{ borderBottom: "2px solid #000" }}><th style={{ textAlign:"left",padding:"4px 8px" }}>Task</th><th style={{ textAlign:"left",padding:"4px 8px" }}>Job</th><th style={{ textAlign:"left",padding:"4px 8px" }}>Worker</th><th style={{ textAlign:"left",padding:"4px 8px" }}>Issued</th><th style={{ textAlign:"left",padding:"4px 8px" }}>Due</th><th style={{ textAlign:"left",padding:"4px 8px" }}>Status</th></tr></thead>
          <tbody>{ft.sort((a,b)=>(a.dueDate||"").localeCompare(b.dueDate||"")).map(task => {
            const job = jobs.find(j=>j.id===task.jobId);
            const assigned = (task.assignedTo||[]).map(id=>users.find(u=>u.id===id)?.name).filter(Boolean).join(", ");
            const s = task.status === "done" ? "✓ Done" : (task.dueDate && task.dueDate < today ? "Overdue" : "Pending");
            return <tr key={task.id} style={{ borderBottom: "1px solid #ddd" }}>
              <td style={{ padding:"4px 8px" }}>{task.title}</td>
              <td style={{ padding:"4px 8px" }}>{job?.name}</td>
              <td style={{ padding:"4px 8px" }}>{assigned}</td>
              <td style={{ padding:"4px 8px" }}>{task.createdAt}</td>
              <td style={{ padding:"4px 8px" }}>{task.dueDate||"—"}</td>
              <td style={{ padding:"4px 8px", fontWeight: 700 }}>{s}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </div>
  );
}

function Report({ tasks, jobs, users, logs, photos, receipts, signoffs }) {
  const today = localDate();
  const offsetDay = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
  const [rangeStart, setRangeStart] = useState(offsetDay(-6));
  const [rangeEnd,   setRangeEnd]   = useState(today);
  const [jobFilter,  setJobFilter]  = useState("all");
  const [expandedJob, setExpandedJob] = useState(null);
  const [lightbox, setLightbox] = useState(null);

  const lo = rangeStart || "0000-00-00";
  const hi = rangeEnd   || "9999-99-99";
  const inRange = (d) => d && d.slice(0,10) >= lo && d.slice(0,10) <= hi;

  const rTasks    = tasks.filter(tk => (jobFilter === "all" || tk.jobId === jobFilter) && inRange(tk.dueDate || tk.createdAt));
  // Crew task suggestions aren't site notes -- keep them off the report.
  const rLogs     = (logs    || []).filter(l => (jobFilter === "all" || l.jobId  === jobFilter) && inRange(l.date) && !isSuggestion(l));
  const rPhotos   = (photos  || []).filter(p => (jobFilter === "all" || p.jobId  === jobFilter) && inRange((p.date||"").slice(0,10)));
  const rReceipts = (receipts|| []).filter(r => (jobFilter === "all" || r.jobId  === jobFilter) && inRange(r.createdAt));

  const shownJobs = jobs.filter(j => jobFilter === "all" || j.id === jobFilter)
    .filter(j => rTasks.some(t=>t.jobId===j.id) || rLogs.some(l=>l.jobId===j.id) || rPhotos.some(p=>p.jobId===j.id) || rReceipts.some(r=>r.jobId===j.id));

  const userName = id => users.find(u=>u.id===id)?.name || "Unknown";
  const statusColor = s => s==="done"?"#16a34a":s==="overdue"?"#dc2626":"#d97706";
  const verifiedBy = tk => taskSignoff(signoffs, tk.id);
  const stepsText = tk => (tk.checklist || []).length ? `${tk.checklist.filter(c => c.done).length}/${tk.checklist.length} steps` : "";

  const printReport = () => {
    const w = window.open("", "_blank", "width=950,height=1200");
    const logoUrl = `${window.location.origin}/icon-admin.png`;

    const photoHtml = (ph) => ph.map(p => `
      <div style="width:130px;flex-shrink:0">
        <img src="${p.dataUrl||''}" style="width:130px;height:100px;object-fit:cover;border-radius:6px;border:2px solid ${p.type==="before"?"#f97316":p.type==="after"?"#16a34a":"#ef4444"}" onerror="this.style.display='none'"/>
        <div style="font-size:9px;font-weight:700;text-transform:uppercase;color:${p.type==="before"?"#f97316":p.type==="after"?"#16a34a":"#ef4444"};margin-top:3px">${p.type}${p.note?` — ${p.note}`:""}</div>
        <div style="font-size:8px;color:#999">${(p.date||"").slice(0,10)} · ${userName(p.crewId)}</div>
      </div>`).join("");

    const jobBlocks = shownJobs.map(job => {
      const jTasks    = rTasks.filter(t=>t.jobId===job.id);
      const jLogs     = rLogs.filter(l=>l.jobId===job.id);
      const jPhotos   = rPhotos.filter(p=>p.jobId===job.id);
      const jReceipts = rReceipts.filter(r=>r.jobId===job.id);
      const done = jTasks.filter(t=>t.status==="done").length;

      const taskRows = jTasks.map(tk => {
        const s = tk.status==="done"?"done":(tk.dueDate&&tk.dueDate<today?"overdue":"pending");
        const tphotos = jPhotos.filter(p=>p.taskId===tk.id);
        const crew = (Array.isArray(tk.assignedTo)?tk.assignedTo:[tk.assignedTo]).map(id=>userName(id)).join(", ");
        return `
          <tr style="page-break-inside:avoid">
            <td style="padding:8px 10px;vertical-align:top;font-size:13px;font-weight:600;border-bottom:1px solid #e5e7eb">${tk.title}</td>
            <td style="padding:8px 10px;vertical-align:top;font-size:11px;color:#6b7280;font-style:italic;border-bottom:1px solid #e5e7eb">${tk.titleEs||""}</td>
            <td style="padding:8px 10px;vertical-align:top;font-size:11px;color:#6b7280;border-bottom:1px solid #e5e7eb;white-space:nowrap">${crew}</td>
            <td style="padding:8px 10px;vertical-align:top;font-size:11px;color:#6b7280;border-bottom:1px solid #e5e7eb;white-space:nowrap">${tk.dueDate||tk.createdAt||""}</td>
            <td style="padding:8px 10px;vertical-align:top;border-bottom:1px solid #e5e7eb"><span style="background:${statusColor(s)}22;color:${statusColor(s)};padding:2px 8px;border-radius:4px;font-size:10px;font-weight:700;text-transform:uppercase">${s}</span>${s==="done"?`<div style="font-size:9px;margin-top:3px;color:${verifiedBy(tk)?"#16a34a":"#d97706"}">${verifiedBy(tk)?`✓ Verified — ${verifiedBy(tk).name||"office"}`:"Not yet verified"}</div>`:""}${stepsText(tk)?`<div style="font-size:9px;margin-top:2px;color:#6b7280">☑ ${stepsText(tk)}</div>`:""}</td>
          </tr>
          ${tphotos.length?`<tr style="page-break-inside:avoid"><td colspan="5" style="padding:6px 10px 12px;border-bottom:1px solid #e5e7eb;background:#fafafa">
            <div style="font-size:10px;color:#9ca3af;margin-bottom:6px">📷 ${tphotos.length} photo${tphotos.length!==1?"s":""}</div>
            <div style="display:flex;gap:10px;flex-wrap:wrap">${photoHtml(tphotos)}</div>
          </td></tr>`:""}`;
      }).join("");

      const jobOnlyPhotos = jPhotos.filter(p=>!p.taskId);
      const logRows = jLogs.map(l => {
        const lphoto = jPhotos.find(p=>p.taskId===null&&Math.abs(new Date(p.date)-new Date(l.date+"T00:00:00"))<86400000*2&&!l.consumed);
        return `<div style="padding:8px 14px;border-bottom:1px solid #e5e7eb">
          <div style="font-size:11px;color:#6b7280;margin-bottom:3px">${l.date} — <strong>${userName(l.crewId)}</strong></div>
          <div style="font-size:13px">${l.en||""}</div>
          ${lphoto?`<div style="margin-top:6px"><img src="${lphoto.dataUrl||''}" style="width:100px;height:75px;object-fit:cover;border-radius:6px" onerror="this.style.display='none'"/></div>`:""}
        </div>`;
      }).join("");

      const receiptRows = jReceipts.map(r => `
        <tr>
          <td style="padding:6px 10px;font-size:12px;border-bottom:1px solid #e5e7eb">${r.createdAt||""}</td>
          <td style="padding:6px 10px;font-size:12px;border-bottom:1px solid #e5e7eb">${r.store||""}</td>
          <td style="padding:6px 10px;font-size:12px;border-bottom:1px solid #e5e7eb">${userName(r.crewId)}</td>
          <td style="padding:6px 10px;font-size:12px;border-bottom:1px solid #e5e7eb">${r.note||""}</td>
          <td style="padding:6px 10px;font-size:12px;text-align:right;font-weight:700;border-bottom:1px solid #e5e7eb;color:${r.paidBy==="crew"?"#f97316":"#1a1a1a"}">$${(+r.amount||0).toFixed(2)}</td>
          <td style="padding:6px 10px;font-size:11px;border-bottom:1px solid #e5e7eb">${r.paidBy==="crew"?"Crew/Reimb":`Company${r.paymentMethod?` — ${r.paymentMethod}`:""}`}</td>
          <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb">${r.dataUrl?`<img src="${r.dataUrl}" style="width:48px;height:36px;object-fit:cover;border-radius:4px" onerror="this.style.display='none'"/>`:"—"}</td>
        </tr>`).join("");

      return `
        <div style="margin-bottom:32px;page-break-inside:avoid">
          <div style="background:#4a2c1a;color:#fff;padding:10px 16px;border-radius:8px 8px 0 0;display:flex;justify-content:space-between;align-items:center">
            <div style="font-size:16px;font-weight:bold">${job.name}</div>
            <div style="font-size:11px;opacity:.75">${done}/${jTasks.length} tasks done · ${jTasks.filter(t=>t.status==="done"&&verifiedBy(t)).length} verified${job.address?` · ${job.address}`:""}</div>
          </div>

          ${jTasks.length?`
          <div style="background:#fdf8f3;padding:6px 14px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.8px;color:#7c3f1e;border:1px solid #e8d5c4;border-top:none">Tasks</div>
          <table style="width:100%;border-collapse:collapse;border:1px solid #e8d5c4;border-top:none;border-radius:0 0 0 0">
            <thead><tr style="background:#f9f5f1">
              <th style="padding:7px 10px;text-align:left;font-size:11px;color:#7c3f1e;border-bottom:2px solid #e8d5c4">Task</th>
              <th style="padding:7px 10px;text-align:left;font-size:11px;color:#7c3f1e;border-bottom:2px solid #e8d5c4">Tarea (ES)</th>
              <th style="padding:7px 10px;text-align:left;font-size:11px;color:#7c3f1e;border-bottom:2px solid #e8d5c4">Assigned</th>
              <th style="padding:7px 10px;text-align:left;font-size:11px;color:#7c3f1e;border-bottom:2px solid #e8d5c4">Due</th>
              <th style="padding:7px 10px;text-align:left;font-size:11px;color:#7c3f1e;border-bottom:2px solid #e8d5c4">Status</th>
            </tr></thead>
            <tbody>${taskRows}</tbody>
          </table>
          `:""}

          ${jobOnlyPhotos.length?`
          <div style="background:#f0f4ff;padding:6px 14px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.8px;color:#3b82f6;border:1px solid #dbeafe;border-top:none">Job Photos (No Specific Task)</div>
          <div style="border:1px solid #dbeafe;border-top:none;padding:10px 14px"><div style="display:flex;gap:10px;flex-wrap:wrap">${photoHtml(jobOnlyPhotos)}</div></div>
          `:""}

          ${jLogs.length?`
          <div style="background:#f0fdf4;padding:6px 14px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.8px;color:#16a34a;border:1px solid #bbf7d0;border-top:none">Site Notes</div>
          <div style="border:1px solid #bbf7d0;border-top:none">${logRows}</div>
          `:""}

          ${jReceipts.length?`
          <div style="background:#fffbeb;padding:6px 14px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.8px;color:#d97706;border:1px solid #fde68a;border-top:none">Receipts — Total: $${jReceipts.reduce((s,r)=>s+(+r.amount||0),0).toFixed(2)}</div>
          <table style="width:100%;border-collapse:collapse;border:1px solid #fde68a;border-top:none">
            <thead><tr style="background:#fffdf0">
              <th style="padding:5px 10px;text-align:left;font-size:10px;color:#d97706;border-bottom:1px solid #fde68a">Date</th>
              <th style="padding:5px 10px;text-align:left;font-size:10px;color:#d97706;border-bottom:1px solid #fde68a">Vendor</th>
              <th style="padding:5px 10px;text-align:left;font-size:10px;color:#d97706;border-bottom:1px solid #fde68a">By</th>
              <th style="padding:5px 10px;text-align:left;font-size:10px;color:#d97706;border-bottom:1px solid #fde68a">Note</th>
              <th style="padding:5px 10px;text-align:right;font-size:10px;color:#d97706;border-bottom:1px solid #fde68a">Amount</th>
              <th style="padding:5px 10px;text-align:left;font-size:10px;color:#d97706;border-bottom:1px solid #fde68a">Paid By</th>
              <th style="padding:5px 10px;text-align:left;font-size:10px;color:#d97706;border-bottom:1px solid #fde68a">Photo</th>
            </tr></thead>
            <tbody>${receiptRows}</tbody>
          </table>
          `:""}
        </div>`;
    }).join("");

    w.document.write(`<!DOCTYPE html><html><head><title>GSM Field Report — ${lo} to ${hi}</title>
<style>
@page{size:8.5in 11in;margin:.4in}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Helvetica Neue',Arial,sans-serif;color:#1a1a1a;background:#fff;font-size:13px}
@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body>
<div style="display:flex;align-items:center;gap:14px;padding-bottom:12px;border-bottom:3px solid #7c3f1e;margin-bottom:20px">
  <img src="${logoUrl}" style="width:52px;height:52px;object-fit:contain;border-radius:8px"/>
  <div>
    <div style="font-size:20px;font-weight:bold;color:#4a2c1a">G.S. MASTERS, INC.</div>
    <div style="font-size:11px;color:#888">255 Grande View Pkwy, Maylene AL 35114 · (205) 620-1698</div>
  </div>
  <div style="margin-left:auto;text-align:right">
    <div style="font-size:14px;font-weight:700;color:#4a2c1a">Field Report</div>
    <div style="font-size:11px;color:#888">${lo} – ${hi}</div>
    <div style="font-size:10px;color:#bbb">Printed ${new Date().toLocaleString()}</div>
  </div>
</div>
${jobBlocks || '<p style="color:#888;text-align:center;padding:40px">No activity in selected date range.</p>'}
<script>window.onload=function(){window.print();}</script>
</body></html>`);
    w.document.close();
  };

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 16 }}>
        <h2 className="h2">Reports</h2>
        <button className="btn btn-p" onClick={printReport}><Icon n="print" s={15} /> Generate &amp; Print Report</button>
      </div>
      <div className="card" style={{ display:"flex", gap:12, flexWrap:"wrap", alignItems:"flex-end", marginBottom:16 }}>
        <div className="fg" style={{ flex:"none" }}><label className="fl">From</label>
          <input type="date" className="fi" value={rangeStart} onChange={e=>setRangeStart(e.target.value)} style={{ width:"auto" }} /></div>
        <div className="fg" style={{ flex:"none" }}><label className="fl">To</label>
          <input type="date" className="fi" value={rangeEnd} onChange={e=>setRangeEnd(e.target.value)} style={{ width:"auto" }} /></div>
        <div className="fg" style={{ flex:"none" }}><label className="fl">Job</label>
          <select className="fi" style={{ width:"auto" }} value={jobFilter} onChange={e=>setJobFilter(e.target.value)}>
            <option value="all">All Jobs</option>
            {jobs.map(j=><option key={j.id} value={j.id}>{j.name}</option>)}
          </select></div>
      </div>
      <div className="card" style={{ padding:"14px 18px" }}>
        <div style={{ fontFamily:"'Barlow Condensed'", fontWeight:700, fontSize:13, letterSpacing:1, color:"var(--slate)", marginBottom:12 }}>REPORT PREVIEW — {lo} to {hi}</div>
        {shownJobs.length === 0
          ? <div className="empty"><Icon n="report" s={40} c="var(--slate)" /><p>No activity in selected date range.</p></div>
          : shownJobs.map(job => {
              const jt = rTasks.filter(t=>t.jobId===job.id);
              const jl = rLogs.filter(l=>l.jobId===job.id);
              const jp = rPhotos.filter(p=>p.jobId===job.id);
              const jr = rReceipts.filter(r=>r.jobId===job.id);
              const isOpen = expandedJob === job.id;
              return <div key={job.id} style={{ marginBottom:14, padding:"10px 14px", background:"rgba(255,255,255,.04)", borderRadius:10, border:"1px solid var(--border)" }}>
                <div
                  onClick={() => setExpandedJob(isOpen ? null : job.id)}
                  style={{ cursor:"pointer", display:"flex", justifyContent:"space-between", alignItems:"center" }}
                >
                  <div style={{ fontFamily:"'Barlow Condensed'", fontWeight:800, fontSize:15, marginBottom:6 }}>{job.name}</div>
                  <span style={{ fontSize:14, color:"var(--silver)", transform: isOpen ? "rotate(180deg)" : "none", display:"inline-block" }}>▾</span>
                </div>
                <div
                  onClick={() => setExpandedJob(isOpen ? null : job.id)}
                  style={{ cursor:"pointer", display:"flex", gap:14, fontSize:12, color:"var(--silver)", flexWrap:"wrap" }}
                >
                  {jt.length > 0 && <span>✓ {jt.length} task{jt.length!==1?"s":""} ({jt.filter(t=>t.status==="done").length} done)</span>}
                  {jp.length > 0 && <span>📷 {jp.length} photo{jp.length!==1?"s":""}</span>}
                  {jl.length > 0 && <span>📝 {jl.length} note{jl.length!==1?"s":""}</span>}
                  {jr.length > 0 && <span>🧾 {jr.length} receipt{jr.length!==1?"s":""} (${jr.reduce((s,r)=>s+(+r.amount||0),0).toFixed(2)})</span>}
                </div>

                {isOpen && <div style={{ marginTop:12, paddingTop:12, borderTop:"1px solid var(--border)" }}>
                  {jl.length > 0 && <div style={{ marginBottom:14 }}>
                    <div style={{ fontSize:11, fontWeight:700, textTransform:"uppercase", letterSpacing:.6, color:"var(--sky2)", marginBottom:6 }}>📝 Notes</div>
                    {jl.map(l => (
                      <div key={l.id} style={{ padding:"8px 10px", marginBottom:6, background:"rgba(255,255,255,.03)", borderRadius:8 }}>
                        <div style={{ fontSize:11, color:"var(--silver)", marginBottom:3 }}>{l.date} — <strong>{userName(l.crewId)}</strong>{l.weather ? ` · ${l.weather}` : ""}</div>
                        <div style={{ fontSize:13 }}>{l.en || l.es || ""}</div>
                        {l.es && l.es !== l.en && <div style={{ fontSize:12, color:"var(--sky2)", fontStyle:"italic", marginTop:2 }}>{l.es}</div>}
                        {l.adminReply && <div style={{ fontSize:12, marginTop:6, padding:"6px 8px", background:"rgba(255,255,255,.05)", borderRadius:6 }}><strong>Office reply:</strong> {l.adminReply}</div>}
                      </div>
                    ))}
                  </div>}

                  {jt.length > 0 && <div style={{ marginBottom:14 }}>
                    <div style={{ fontSize:11, fontWeight:700, textTransform:"uppercase", letterSpacing:.6, color:"var(--slate)", marginBottom:6 }}>✓ Tasks</div>
                    {jt.map(tk => (
                      <div key={tk.id} style={{ display:"flex", justifyContent:"space-between", padding:"6px 10px", marginBottom:4, background:"rgba(255,255,255,.03)", borderRadius:8, fontSize:13 }}>
                        <span>{tk.title}{stepsText(tk) ? <span style={{ fontSize:11, color:"var(--silver)" }}> · ☑ {stepsText(tk)}</span> : null}</span>
                        <span style={{ fontSize:11, fontWeight:700, textTransform:"uppercase", color: statusColor(tk.status==="done"?"done":(tk.dueDate&&tk.dueDate<today?"overdue":"pending")) }}>
                          {tk.status==="done"?"done":(tk.dueDate&&tk.dueDate<today?"overdue":"pending")}
                          {tk.status==="done" && <span style={{ marginLeft:6, color: verifiedBy(tk) ? "var(--green)" : "var(--accent)" }}>{verifiedBy(tk) ? "✓ verified" : "· unverified"}</span>}
                        </span>
                      </div>
                    ))}
                  </div>}

                  {jp.length > 0 && <div style={{ marginBottom:14 }}>
                    <div style={{ fontSize:11, fontWeight:700, textTransform:"uppercase", letterSpacing:.6, color:"#3b82f6", marginBottom:6 }}>📷 Photos</div>
                    <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
                      {jp.map(p => (
                        <img key={p.id} src={p.dataUrl||""} onClick={()=>setLightbox(p)} alt={p.type||"photo"}
                          style={{ width:80, height:60, objectFit:"cover", borderRadius:6, cursor:"pointer", border:`2px solid ${p.type==="before"?"#f97316":p.type==="after"?"#16a34a":"#ef4444"}` }} />
                      ))}
                    </div>
                  </div>}

                  {jr.length > 0 && <div>
                    <div style={{ fontSize:11, fontWeight:700, textTransform:"uppercase", letterSpacing:.6, color:"#d97706", marginBottom:6 }}>🧾 Receipts</div>
                    {jr.map(r => (
                      <div key={r.id} style={{ display:"flex", justifyContent:"space-between", padding:"6px 10px", marginBottom:4, background:"rgba(255,255,255,.03)", borderRadius:8, fontSize:12 }}>
                        <span>{r.createdAt} · {r.store} {r.note ? `— ${r.note}` : ""} ({userName(r.crewId)}){r.paidBy === "company" && r.paymentMethod ? ` · 💳 ${r.paymentMethod}` : ""}</span>
                        <span style={{ fontWeight:700 }}>${(+r.amount||0).toFixed(2)}</span>
                      </div>
                    ))}
                  </div>}
                </div>}
              </div>;
            })
        }
      </div>

      {lightbox && (
        <div onClick={()=>setLightbox(null)} style={{ position:"fixed", inset:0, background:"rgba(0,0,0,.85)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:9999, padding:20 }}>
          <img src={lightbox.dataUrl||""} alt={lightbox.type||"photo"} style={{ maxWidth:"100%", maxHeight:"90vh", borderRadius:10 }} />
        </div>
      )}
    </div>
  );
}

function AdminReceipts({ receipts, setReceipts, jobs, tasks, users, user, deleteReceipt, reassignReceipt, editReceipt }) {
  const [modal, setModal] = useState(false);
  const [nr, setNr] = useState({ dest: "job", customCat: "", jobId: "", taskId: "", crewId: "", store: "", amount: "", note: "", paidBy: "company", paymentMethod: "", dataUrl: null });
  const [busy, setBusy] = useState(false);
  const fileRef = useRef();
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState("");
  const [lightbox, setLightbox] = useState(null);
  const [confirmDel, setConfirmDel] = useState(null);
  const [reassign, setReassign] = useState(null); // receipt object
  const [reassignJob, setReassignJob] = useState("");
  const [reassignTask, setReassignTask] = useState("");
  const [reassignConfirm, setReassignConfirm] = useState(false);
  const [editing, setEditing] = useState(null); // receipt object being edited
  const [ef, setEf] = useState(null); // edit form state
  const [efNewPhoto, setEfNewPhoto] = useState(undefined); // undefined=no change, null=removed, dataUrl=replaced
  const [efScanning, setEfScanning] = useState(false);
  const [efScanMsg, setEfScanMsg] = useState("");
  const [efBusy, setEfBusy] = useState(false);
  const efFileRef = useRef();
  const today = localDate();
  const jobTasks = tasks.filter(t => t.jobId === nr.jobId);
  const efJobTasks = tasks.filter(t => t.jobId === ef?.jobId);

  const CAT_TO_DEST = { Office: "office", Auto: "auto", Tools: "tools", "Side Job": "side" };
  const scanCamRef = useRef();
  const jobPickRef = useRef();
  const blankReceipt = { dest: "job", customCat: "", jobId: "", taskId: "", crewId: "", store: "", amount: "", note: "", paidBy: "company", paymentMethod: "", dataUrl: null };
  // Scan receipt: open a fresh Add Receipt form and the camera in the same tap.
  // The AI reads the photo and fills the form, then asks which job.
  const startScan = () => {
    setNr(blankReceipt); setScanMsg(""); setScanning(false); setModal(true);
    try { scanCamRef.current?.click(); } catch {}
  };
  useEffect(() => {
    receiptScan.start = startScan;
    return () => { if (receiptScan.start === startScan) receiptScan.start = null; };
  });
  useEffect(() => {
    const at = receiptScan.pendingAt; receiptScan.pendingAt = 0;
    if (at && Date.now() - at < 5000) startScan();
  }, []);

  const openEdit = (r) => {
    // Map the saved category back to a dest button key: known overhead category
    // -> its key, a job -> "job", anything else custom-typed -> "custom"
    const destKey = r.jobId ? "job" : r.category === "Office" ? "office" : r.category === "Auto" ? "auto"
      : r.category === "Tools" ? "tools" : r.category === "Side Job" ? "side" : r.category ? "custom" : "job";
    setEditing(r);
    setEf({
      dest: destKey, jobId: r.jobId || "", taskId: r.taskId || "",
      customCat: destKey === "custom" ? (r.category || "") : "",
      store: r.store || "", amount: r.amount != null ? String(r.amount) : "", note: r.note || "", paidBy: r.paidBy || "company",
      paymentMethod: r.paymentMethod || "",
    });
    setEfNewPhoto(undefined);
    setEfScanMsg(""); setEfScanning(false);
  };
  const closeEdit = () => { setEditing(null); setEf(null); setEfNewPhoto(undefined); };

  const efPhotoCapture = async e => {
    const file = e.target.files[0]; if (!file) return;
    try {
      const { dataUrl } = await compressImage(file, 1000, 0.6);
      setEfNewPhoto(dataUrl);
      setEfScanning(true); setEfScanMsg("");
      const scan = await scanReceiptPhoto(dataUrl);
      setEfScanning(false);
      if (scan.ok && scan.result) {
        const r = scan.result;
        setEf(p => ({ ...p,
          store: r.vendor || p.store,
          amount: r.amount ? cleanScanAmount(r.amount) : p.amount,
          note: r.note || p.note,
          dest: CAT_TO_DEST[r.category] || p.dest,
        }));
        setEfScanMsg(`✓ AI filled ${r.vendor || "vendor"}${r.amount ? " · $" + Number(cleanScanAmount(r.amount)).toFixed(2) : ""} — review before saving`);
      } else { console.error("scan-receipt failed:", scan.error); setEfScanMsg(`AI read failed: ${scan.error || "unknown error"} — fill in manually`); }
    } catch { alert("Could not process image. Try again."); }
  };

  const saveEdit = async () => {
    if (!ef || !editing) return;
    const usingJob = ef.dest === "job";
    if ((usingJob && !ef.jobId) || !ef.store || !ef.amount) return;
    if (ef.dest === "custom" && !ef.customCat.trim()) return;
    setEfBusy(true);
    const category = rcDestCategory(ef.dest, ef.customCat);
    const patch = {
      store: ef.store, amount: ef.amount, note: ef.note, paidBy: ef.paidBy,
      category, jobId: usingJob ? ef.jobId : null, taskId: usingJob ? (ef.taskId || null) : null,
      paymentMethod: ef.paidBy === "company" ? (ef.paymentMethod || "") : "",
    };
    if (!confirmNotDuplicate(receipts, ef.store, ef.amount, "en", editing.id)) { setEfBusy(false); return; }
    await editReceipt(editing.id, patch, efNewPhoto);
    setEfBusy(false);
    closeEdit();
  };

  const addReceipt = async () => {
    const usingJob = nr.dest === "job";
    if ((usingJob && !nr.jobId) || !nr.store || !nr.amount) return;
    if (nr.dest === "custom" && !nr.customCat.trim()) return;
    const category = rcDestCategory(nr.dest, nr.customCat);
    const jobIdVal = usingJob ? nr.jobId : null;
    if (!confirmNotDuplicate(receipts, nr.store, nr.amount, "en")) return;
    setBusy(true);
    const id = "r" + Date.now();
    let storagePath = null;
    if (nr.dataUrl) { try { storagePath = await uploadToStorage(nr.dataUrl, `${nr.crewId||user.id}/${id}.jpg`, jobIdVal, "receipt"); } catch {} }
    const receipt = { id, jobId: jobIdVal, category, taskId: usingJob ? nr.taskId || null : null, crewId: nr.crewId || user.id,
      dataUrl: nr.dataUrl, store: nr.store, amount: nr.amount, note: nr.note,
      paidBy: nr.paidBy, reimbursementStatus: nr.paidBy === "crew" ? "pending" : "na", createdAt: today, paymentMethod: nr.paidBy === "company" ? nr.paymentMethod : "" };
    setReceipts(p => [...p, receipt]);
    const row = { id, job_id: jobIdVal, category, task_id: usingJob ? nr.taskId || null : null, crew_id: nr.crewId || user.id,
      data_url: storagePath ? mediaUrl(storagePath) : nr.dataUrl, storage_path: storagePath, store: nr.store, amount: parseFloat(nr.amount) || 0, note: nr.note,
      paid_by: nr.paidBy, reimbursement_status: nr.paidBy === "crew" ? "pending" : "na", payment_method: nr.paidBy === "company" ? (nr.paymentMethod || null) : null };
    try { await sbPost("field_receipts", row); } catch { enqueue({ table: "field_receipts", payload: row }); }
    setNr({ dest: "job", customCat: "", jobId: "", taskId: "", crewId: "", store: "", amount: "", note: "", paidBy: "company", paymentMethod: "", dataUrl: null });
    setScanMsg(""); setModal(false); setBusy(false);
  };

  const photoCapture = async e => {
    const file = e.target.files?.[0]; try { e.target.value = ""; } catch {} if (!file) return;
    try {
      const { dataUrl } = await compressImage(file, 1000, 0.6);
      setNr(p => ({ ...p, dataUrl }));
      setScanning(true); setScanMsg("");
      const scan = await scanReceiptPhoto(dataUrl);
      setScanning(false);
      if (scan.ok && scan.result) {
        const r = scan.result;
        const dest = CAT_TO_DEST[r.category] || "job";
        setNr(p => ({ ...p,
          store: r.vendor || p.store,
          amount: r.amount ? cleanScanAmount(r.amount) : p.amount,
          note: r.note || p.note,
          dest: p.jobId ? p.dest : dest,
        }));
        const filled = `✓ AI filled ${r.vendor || "vendor"}${r.amount ? " · $" + Number(cleanScanAmount(r.amount)).toFixed(2) : ""}`;
        setScanMsg(dest === "job" ? `${filled} — which job does it go to?` : `${filled} — review before saving`);
        if (dest === "job") setTimeout(() => { const el = jobPickRef.current; if (el && !el.value) { el.scrollIntoView({ block: "center", behavior: "smooth" }); el.focus(); } }, 150);
      } else { console.error("scan-receipt failed:", scan.error); setScanMsg(`AI read failed: ${scan.error || "unknown error"} — fill in manually`); }
    }
    catch { setScanning(false); alert("Could not process image. Try again."); }
  };

  const markReimbursed = async (id) => {
    // reimbursement_* is locked for direct field-app writes; this used to
    // fail silently and leave the receipt "unpaid" on reload.
    try { await officeAction("mark_reimbursed", { receipt_id: id }); }
    catch (e) { alert("Could not mark paid: " + e.message); return; }
    setReceipts(p => p.map(r => r.id === id ? { ...r, reimbursementStatus: "paid", reimbursementDate: today } : r));
    const r = receipts.find(x => x.id === id);
    const crewPhone = r && users.find(u => u.id === r.crewId)?.phone;
    if (crewPhone) {
      const j = r ? jobs.find(x => x.id === r.jobId)?.name : "";
      fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: crewPhone, body: `✅ Your receipt has been reimbursed: ${r.store} $${(+r.amount||0).toFixed(2)}${j ? " — " + j : ""}. — G.S. Masters` }) }).catch(() => {});
    }
  };

  const exportBills = () => {
    const payload = receipts.map(r => ({
      receipt_id: r.id, vendor: r.store || "", amount: +r.amount || 0,
      job_id: r.jobId, job_name: jobs.find(j => j.id === r.jobId)?.name || "", category: r.category || null,
      memo: r.note || "", receipt_date: r.createdAt,
      payment_method: r.paidBy === "company" ? (r.paymentMethod || "") : "",
      submitted_by: users.find(u => u.id === r.crewId)?.name || "Admin",
      image: r.dataUrl ? "[base64 attached]" : null, status: "pending_review",
    }));
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url;
    a.download = "gsm-bills-export-" + today + ".json"; a.click(); URL.revokeObjectURL(url);
  };

  const printReceipt = (r) => {
    const j    = jobs.find(x => x.id === r.jobId);
    const cr   = users.find(u => u.id === r.crewId);
    const tk   = tasks.find(t => t.id === r.taskId);
    const reimb = r.paidBy === "crew" ? (r.reimbursementStatus === "paid" ? "Crew — Reimbursed ✓" : "Crew — Pending Reimbursement") : `Company${r.paymentMethod ? " — " + r.paymentMethod : ""}`;
    const extras = [tk ? `Task: ${tk.title}` : "", r.note ? `Note: ${r.note}` : ""].filter(Boolean).join("  ·  ");
    const w = window.open("", "_blank", "width=850,height=1100");
    w.document.write(`<!DOCTYPE html><html><head><title>Receipt — ${r.store || ""}</title>
<style>
@page{size:8.5in 11in;margin:.35in}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:100%;height:10.3in;max-height:10.3in;overflow:hidden}
body{font-family:'Helvetica Neue',Arial,sans-serif;color:#1a1a1a;background:#fff;display:flex;flex-direction:column;overflow:hidden}
.hdr{display:flex;align-items:center;gap:12px;padding-bottom:8px;border-bottom:2px solid #7c3f1e;flex-shrink:0}
.logo{width:44px;height:44px;object-fit:contain;border-radius:6px;flex-shrink:0}
.co-name{font-size:16px;font-weight:bold;color:#4a2c1a;letter-spacing:.3px}
.co-sub{font-size:9px;color:#888;margin-top:1px}
.badge{margin-left:auto;background:#4a2c1a;color:#fff;font-size:9px;font-weight:bold;text-transform:uppercase;letter-spacing:1.5px;padding:4px 10px;border-radius:4px;white-space:nowrap}
.info{display:flex;gap:0;border:1px solid #d4b896;border-radius:6px;overflow:hidden;margin:8px 0;flex-shrink:0}
.cell{flex:1;padding:7px 10px;background:#fdf8f3;border-right:1px solid #d4b896}
.cell:last-child{border-right:none}
.cell.wide{flex:2}
.cell .lbl{font-size:7px;font-weight:bold;color:#7c3f1e;text-transform:uppercase;letter-spacing:.8px;display:block;margin-bottom:2px}
.cell .val{font-size:11px;font-weight:600;color:#1a1a1a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.amt-row{display:flex;align-items:center;gap:10px;margin-bottom:8px;flex-shrink:0}
.amt-box{background:#4a2c1a;color:#fff;padding:6px 18px;border-radius:6px;display:flex;align-items:baseline;gap:6px}
.amt-lbl{font-size:8px;text-transform:uppercase;letter-spacing:1px;opacity:.75}
.amt-val{font-size:26px;font-weight:bold;line-height:1}
.extras{font-size:10px;color:#666;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.photo-wrap{flex:1 1 0;min-height:0;max-height:100%;overflow:hidden;border-radius:6px;border:1px solid #ddd;display:flex;align-items:center;justify-content:center;background:#f7f7f7}
.photo-wrap img{max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;display:block;margin:0 auto}
.no-photo{flex:1;display:flex;align-items:center;justify-content:center;color:#aaa;font-style:italic;font-size:13px;border:1px dashed #ddd;border-radius:6px}
.foot{flex-shrink:0;margin-top:6px;font-size:7.5px;color:#bbb;text-align:center}
@media print{
  html,body{height:10.3in!important;max-height:10.3in!important;overflow:hidden!important}
  body{-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .photo-wrap,.hdr,.info,.amt-row,.foot{page-break-inside:avoid}
}
</style></head><body>
<div class="hdr">
  <img class="logo" src="https://quiet-seahorse-2ba028.netlify.app/icon-admin.png" alt="GSM"/>
  <div>
    <div class="co-name">G.S. MASTERS, INC.</div>
    <div class="co-sub">255 Grande View Pkwy, Maylene AL 35114 &nbsp;&middot;&nbsp; (205) 620-1698</div>
  </div>
  <div class="badge">Field Receipt</div>
</div>
<div class="info">
  <div class="cell"><span class="lbl">Date</span><span class="val">${r.createdAt}</span></div>
  <div class="cell wide"><span class="lbl">${j ? "Job" : "Category"}</span><span class="val">${j?.name || r.category || "—"}</span></div>
  <div class="cell wide"><span class="lbl">Vendor</span><span class="val">${r.store || "—"}</span></div>
  <div class="cell"><span class="lbl">Submitted By</span><span class="val">${cr?.name || "Admin"}</span></div>
  <div class="cell"><span class="lbl">Paid By</span><span class="val">${reimb}</span></div>
</div>
<div class="amt-row">
  <div class="amt-box"><span class="amt-lbl">Amount</span><span class="amt-val">$${(+r.amount || 0).toFixed(2)}</span></div>
  ${extras ? `<div class="extras">${extras}</div>` : ""}
</div>
${r.dataUrl
  ? `<div class="photo-wrap"><img src="${r.dataUrl}" alt="Receipt"/></div>`
  : `<div class="no-photo">No photo attached</div>`}
<div class="foot">GS Masters Field App &nbsp;&middot;&nbsp; Printed ${new Date().toLocaleString()} &nbsp;&middot;&nbsp; ID: ${r.id}</div>
<script>window.onload=function(){window.print();window.onafterprint=function(){window.close();}}</script>
</body></html>`);
    w.document.close();
  };

  const pendingReimb = receipts.filter(r => r.paidBy === "crew" && r.reimbursementStatus !== "paid");
  const total = receipts.reduce((s, r) => s + (+r.amount || 0), 0);


  return (
    <div>
      <div className="flexb" style={{ marginBottom: 8 }}>
        <h2 className="h2">Receipts</h2>
        <div style={{ display: "flex", gap: 8 }}>
          {receipts.length > 0 && <button className="btn btn-s btn-sm" onClick={exportBills}><Icon n="receipt" s={14} /> Export for Bills</button>}
          <button className="btn btn-p" onClick={() => { setScanMsg(""); setModal(true); }}><Icon n="plus" s={16} /> Add Receipt</button>
          <input ref={scanCamRef} type="file" accept="image/*" capture="environment" style={{ display:"none" }} onChange={photoCapture} />
        </div>
      </div>

      {pendingReimb.length > 0 && (
        <div style={{ marginBottom: 16, padding: "10px 16px", background: "rgba(249,115,22,.1)", border: "1px solid rgba(249,115,22,.3)", borderRadius: 10, color: "var(--orange)", fontSize: 13 }}>
          Crew reimbursement owed: <strong>${pendingReimb.reduce((s,r)=>s+(+r.amount||0),0).toFixed(2)}</strong> across {pendingReimb.length} receipt{pendingReimb.length!==1?"s":""}
        </div>
      )}

      {receipts.length === 0
        ? <div className="empty"><Icon n="receipt" s={48} c="var(--slate)" /><p>No receipts yet. Add one above or have crew capture in the field.</p></div>
        : <div className="card">
          <div className="flexb" style={{ marginBottom: 14, paddingBottom: 14, borderBottom: "1px solid var(--border)" }}>
            <span className="muted">{receipts.length} receipt{receipts.length!==1?"s":""}</span>
            <span style={{ fontFamily: "'Barlow Condensed'", fontWeight: 800, fontSize: 20, color: "var(--accent)" }}>${total.toFixed(2)}</span>
          </div>
          {(() => {
            const byJob = {}, byCrew = {};
            receipts.forEach(r => {
              const jk = r.jobId || (r.category ? "cat:" + r.category : "unknown");
              if (!byJob[jk]) byJob[jk] = { name: r.jobId ? (jobs.find(j=>j.id===r.jobId)?.name||"Unknown Job") : (r.category ? `📌 ${r.category}` : "Uncategorized"), total:0 };
              byJob[jk].total += +r.amount||0;
              const ck = r.crewId || "unknown";
              if (!byCrew[ck]) byCrew[ck] = { name: users.find(u=>u.id===ck)?.name||"Unknown", total:0 };
              byCrew[ck].total += +r.amount||0;
            });
            return (
              <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:10, marginBottom:16 }}>
                <div style={{ padding:"10px 14px", background:"rgba(255,255,255,.03)", borderRadius:10, border:"1px solid var(--border)" }}>
                  <div style={{ fontFamily:"'Barlow Condensed'", fontWeight:700, fontSize:12, letterSpacing:1, marginBottom:8, color:"var(--slate)" }}>BY JOB</div>
                  {Object.values(byJob).sort((a,b)=>b.total-a.total).map((j,i)=>(
                    <div key={i} style={{ display:"flex", justifyContent:"space-between", fontSize:13, padding:"2px 0" }}>
                      <span className="muted" style={{ fontSize:12 }}>{j.name}</span>
                      <span style={{ fontWeight:700, color:"var(--accent)" }}>${j.total.toFixed(2)}</span>
                    </div>
                  ))}
                </div>
                <div style={{ padding:"10px 14px", background:"rgba(255,255,255,.03)", borderRadius:10, border:"1px solid var(--border)" }}>
                  <div style={{ fontFamily:"'Barlow Condensed'", fontWeight:700, fontSize:12, letterSpacing:1, marginBottom:8, color:"var(--slate)" }}>BY CREW</div>
                  {Object.values(byCrew).sort((a,b)=>b.total-a.total).map((c,i)=>(
                    <div key={i} style={{ display:"flex", justifyContent:"space-between", fontSize:13, padding:"2px 0" }}>
                      <span className="muted" style={{ fontSize:12 }}>{c.name}</span>
                      <span style={{ fontWeight:700, color:"var(--accent)" }}>${c.total.toFixed(2)}</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}
          <div className="tbl-wrap"><table><thead><tr>
            <th>Photo</th><th>Date</th><th>By</th><th>Job</th><th>Vendor</th><th>Memo</th>
            <th>Paid By</th><th>Reimburse</th><th>GSM Builder</th><th style={{ textAlign: "right" }}>Amount</th><th></th>
          </tr></thead>
          <tbody>{receipts.map(r => {
            const j=jobs.find(x=>x.id===r.jobId), cr=users.find(u=>u.id===r.crewId);
            const needsReimb=r.paidBy==="crew"&&r.reimbursementStatus!=="paid";
            return <tr key={r.id}>
              <td data-l="Photo">
                {r.dataUrl
                  ? <img src={r.dataUrl} alt="rcpt" onClick={() => setLightbox(r.dataUrl)}
                      style={{ width:48,height:48,objectFit:"cover",borderRadius:6,cursor:"zoom-in",border:"2px solid var(--border)" }} />
                  : <span className="muted">—</span>}
              </td>
              <td data-l="Date" className="muted">{r.createdAt}</td>
              <td data-l="By">{cr?.name||"Admin"}</td>
              <td data-l="Job">
                <button onClick={() => { setReassign(r); setReassignJob(r.jobId||""); setReassignTask(r.taskId||""); setReassignConfirm(false); }}
                  style={{ background:"none",border:"none",cursor:"pointer",color:"var(--sky2)",fontSize:12,textDecoration:"underline",padding:0 }}>
                  {j?.name || (r.category ? `📌 ${r.category}` : "—")}
                </button>
              </td>
              <td data-l="Vendor">{r.store}</td>
              <td data-l="Memo" className="muted">{r.note}</td>
              <td data-l="Paid By"><span className={"tag " + (r.paidBy==="crew"?"tag-overdue":"tag-done")}>{r.paidBy==="crew"?"Crew":"Company"}</span></td>
              <td data-l="Reimburse">{r.paidBy==="crew"
                ?needsReimb
                  ?<button className="btn btn-sm" style={{ background:"rgba(249,115,22,.15)",color:"var(--orange)",padding:"4px 10px",fontSize:11,border:"1px solid rgba(249,115,22,.4)" }} onClick={()=>markReimbursed(r.id)}>Mark Paid</button>
                  :<span className="tag tag-done">Reimbursed</span>
                :<span className="muted">—</span>}</td>
              <td data-l="GSM Builder">
                {r.billStatus === "posted"
                  ? <span className="tag tag-done" style={{ fontSize: 10 }}>✓ Posted</span>
                  : <span className="muted" style={{ fontSize: 10 }} title="Post it from GSM Builder → Bills → Field Receipts">Not posted</span>}
              </td>
              <td data-l="Amount" style={{ textAlign:"right",fontWeight:700,color:needsReimb?"var(--orange)":"var(--accent)" }}>${(+r.amount).toFixed(2)}</td>
              <td style={{ whiteSpace:"nowrap" }}>
                <button onClick={() => openEdit(r)} title="Edit receipt" style={{ background:"none",border:"none",cursor:"pointer",color:"var(--accent)",fontSize:14,padding:"2px 5px" }}>✏️</button>
                <button onClick={() => printReceipt(r)} title="Print receipt" style={{ background:"none",border:"none",cursor:"pointer",color:"var(--sky2)",fontSize:15,padding:"2px 5px" }}>🖨</button>
                <button onClick={() => setConfirmDel(r.id)} style={{ background:"none",border:"none",cursor:"pointer",color:"var(--red)",fontSize:16,padding:"2px 5px" }}>✕</button>
              </td>
            </tr>;
          })}</tbody></table></div>
        </div>
      }

      {/* Lightbox */}
      {lightbox && (
        <div className="modal-bg" onClick={() => setLightbox(null)}>
          <div style={{ position: "relative", maxWidth: "90vw" }} onClick={e => e.stopPropagation()}>
            <img src={lightbox} alt="receipt" style={{ maxWidth: "100%", maxHeight: "80vh", borderRadius: 12 }} />
            <div style={{ display: "flex", gap: 10, justifyContent: "center", marginTop: 14 }}>
              <button className="btn btn-s" onClick={() => setLightbox(null)}>Close</button>
              <button className="btn btn-p" onClick={() => { const w = window.open("","_blank"); w.document.write(`<html><body style="margin:0"><img src="${lightbox}" style="max-width:100%;display:block"/></body></html>`); w.print(); }}><Icon n="print" s={14} /> Print Receipt</button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirm */}
      {confirmDel && (
        <div className="modal-bg" onClick={() => setConfirmDel(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="mt">Delete this receipt?</div>
            <p className="muted" style={{ lineHeight: 1.6 }}>Permanently removes the receipt and cannot be undone.</p>
            <div className="macts">
              <button className="btn btn-s" onClick={() => setConfirmDel(null)}>Cancel</button>
              <button className="btn" style={{ background: "linear-gradient(135deg,#dc2626,var(--red))", color: "#fff" }} onClick={() => { deleteReceipt(confirmDel); setConfirmDel(null); }}>Delete</button>
            </div>
          </div>
        </div>
      )}

      {/* Reassign receipt */}
      {reassign && (() => {
        const jobTasks2 = tasks.filter(t => t.jobId === reassignJob);
        return (
          <div className="modal-bg" onClick={() => { setReassign(null); setReassignConfirm(false); }}>
            <div className="modal" onClick={e => e.stopPropagation()}>
              <div className="mt">Reassign Receipt</div>
              <p className="muted" style={{ marginBottom: 14 }}>Currently: <strong>{jobs.find(j=>j.id===reassign.jobId)?.name || (reassign.category ? `📌 ${reassign.category}` : "—")}</strong></p>
              {!reassignConfirm ? (
                <>
                  <div className="fg"><label className="fl">Move to</label>
                    <select className="fi" value={reassignJob} onChange={e => { setReassignJob(e.target.value); setReassignTask(""); }}>
                      <option value="">Select Job or Category</option>
                      <optgroup label="Jobs">{jobs.filter(j=>j.status!=="closed").map(j=><option key={j.id} value={j.id}>{j.name}</option>)}</optgroup>
                      <optgroup label="Overhead (no job)">{RC_OVERHEAD.map(([k,label,cat])=><option key={k} value={"cat:"+cat}>{label}</option>)}</optgroup>
                    </select></div>
                  {!reassignJob.startsWith("cat:") && <div className="fg"><label className="fl">Task (optional)</label>
                    <select className="fi" value={reassignTask} onChange={e => setReassignTask(e.target.value)} disabled={!reassignJob}>
                      <option value="">No specific task</option>{jobTasks2.map(t=><option key={t.id} value={t.id}>{t.title}</option>)}
                    </select></div>}
                  <div className="macts">
                    <button className="btn btn-s" onClick={() => { setReassign(null); }}>Cancel</button>
                    <button className="btn btn-p" disabled={!reassignJob} onClick={() => setReassignConfirm(true)}>Apply Change</button>
                  </div>
                </>
              ) : (
                <>
                  <p style={{ color: "var(--orange)", marginBottom: 14, fontWeight: 600 }}>
                    ⚠ Move receipt to "{reassignJob.startsWith("cat:") ? reassignJob.slice(4) : jobs.find(j=>j.id===reassignJob)?.name}"? This cannot be undone.
                  </p>
                  <div className="macts">
                    <button className="btn btn-s" onClick={() => setReassignConfirm(false)}>No — Go Back</button>
                    <button className="btn btn-g" onClick={() => {
                      const patch = reassignJob.startsWith("cat:")
                        ? { jobId: null, taskId: null, category: reassignJob.slice(4) }
                        : { jobId: reassignJob, taskId: reassignTask || null, category: null };
                      reassignReceipt(reassign.id, patch); setReassign(null); setReassignConfirm(false);
                    }}>Yes — Move It</button>
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* Edit receipt */}
      {editing && ef && <div className="modal-bg" onClick={e=>e.target===e.currentTarget&&closeEdit()}>
        <div className="modal"><div className="mt">Edit Receipt</div>
          {(editing.billStatus === "posted" || editing.reimbursementStatus === "paid") && (
            <p style={{ background:"rgba(249,115,22,.12)", border:"1px solid rgba(249,115,22,.35)", borderRadius:8, padding:"8px 12px", fontSize:12, color:"var(--orange)", marginBottom:14 }}>
              ⚠ {editing.billStatus === "posted" && "Already posted to GSM Builder. "}
              {editing.reimbursementStatus === "paid" && "Already marked reimbursed. "}
              Changes here do NOT update GSM Builder or the paid check — fix those separately if needed.
            </p>
          )}
          <div className="fg"><label className="fl">Receipt Photo</label>
            <input ref={efFileRef} type="file" accept="image/*" capture="environment" style={{ display:"none" }} onChange={efPhotoCapture} />
            {(() => {
              const shown = efNewPhoto === null ? null : (efNewPhoto || editing.dataUrl);
              return shown
                ? <div style={{ display:"flex",gap:10,alignItems:"center" }}>
                    <img src={shown} alt="receipt" style={{ width:64,height:64,objectFit:"cover",borderRadius:8 }} />
                    <button className="btn btn-s btn-sm" onClick={()=>{setEfNewPhoto(null);setEfScanMsg("");}}>Remove</button>
                    <button className="btn btn-s btn-sm" onClick={()=>efFileRef.current?.click()}><Icon n="camera" s={14} /> Retake</button>
                  </div>
                : <div style={{ display:"flex",gap:8 }}>
                    <button className="btn btn-s btn-sm" onClick={()=>efFileRef.current?.click()}><Icon n="camera" s={14} /> Take Photo</button>
                    <button className="btn btn-s btn-sm" onClick={() => openGallery(efPhotoCapture)}><Icon n="photo" s={14} /> From Library</button>
                  </div>;
            })()}
            {(efScanning || efScanMsg) && <div style={{ marginTop:8, fontSize:12, display:"flex", alignItems:"center", gap:8,
              color: efScanning ? "var(--sky2)" : efScanMsg.startsWith("✓") ? "var(--green)" : "var(--orange)" }}>
              {efScanning ? <><span className="spin" /> Reading receipt…</> : efScanMsg}
            </div>}
          </div>
          <div className="fg"><label className="fl">Charge this to</label>
            <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
              {[["job","🏗 Job"],...RC_OVERHEAD.map(([k,label])=>[k,label]),["custom","📌 Custom"]].map(([k,label]) => (
                <button key={k} className={`btn btn-sm ${ef.dest===k?"btn-a":"btn-s"}`} onClick={()=>setEf(p=>({...p,dest:k}))}>{label}</button>
              ))}
            </div>
            {ef.dest === "custom" && (
              <input className="fi" value={ef.customCat} onChange={e=>setEf(p=>({...p,customCat:e.target.value}))} placeholder="e.g. Marketing, Legal, Storage Unit" style={{ marginTop:8 }} />
            )}
          </div>
          {ef.dest === "job" && <div className="grid2">
            <div className="fg"><label className="fl">Job</label>
              <select className="fi" value={ef.jobId} onChange={e=>setEf(p=>({...p,jobId:e.target.value,taskId:""}))}>
                <option value="">Select Job</option>{jobs.map(j=><option key={j.id} value={j.id}>{j.name}</option>)}</select></div>
            <div className="fg"><label className="fl">Task (optional)</label>
              <select className="fi" value={ef.taskId} onChange={e=>setEf(p=>({...p,taskId:e.target.value}))} disabled={!ef.jobId}>
                <option value="">General / No task</option>{efJobTasks.map(t=><option key={t.id} value={t.id}>{t.title}</option>)}</select></div>
          </div>}
          <div className="grid2">
            <div className="fg"><label className="fl">Vendor / Store</label>
              <input className="fi" value={ef.store} onChange={e=>setEf(p=>({...p,store:e.target.value}))} placeholder="Home Depot" /></div>
            <div className="fg"><label className="fl">Amount ($)</label>
              <input className="fi" type="number" value={ef.amount} onChange={e=>setEf(p=>({...p,amount:e.target.value}))} placeholder="0.00" /></div>
          </div>
          <div className="fg"><label className="fl">Notes / Memo</label>
            <input className="fi" value={ef.note} onChange={e=>setEf(p=>({...p,note:e.target.value}))} placeholder="What was purchased" /></div>
          <div className="fg"><label className="fl">Who Paid?</label>
            <div style={{ display:"flex",gap:8,flexWrap:"wrap" }}>
              <button className={"btn btn-sm " + (ef.paidBy==="company"?"btn-p":"btn-s")} onClick={()=>setEf(p=>({...p,paidBy:"company"}))}>Company Card</button>
              <button className={"btn btn-sm " + (ef.paidBy==="crew"?"btn-a":"btn-s")} onClick={()=>setEf(p=>({...p,paidBy:"crew"}))}>Crew Paid — Needs Reimbursement</button>
            </div></div>
          {ef.paidBy === "company" && <CardField value={ef.paymentMethod} onChange={v => setEf(p => ({ ...p, paymentMethod: v }))} receipts={receipts} lang="en" />}
          <div className="macts">
            <button className="btn btn-s" onClick={closeEdit}>Cancel</button>
            <button className="btn btn-p" onClick={saveEdit} disabled={efBusy||!ef.store||!ef.amount||(ef.dest==="job"&&!ef.jobId)||(ef.dest==="custom"&&!ef.customCat.trim())}>
              {efBusy?<span className="spin" />:<><Icon n="check" s={14} /> Save Changes</>}
            </button>
          </div>
        </div>
      </div>}

      {modal && <div className="modal-bg" onClick={e=>e.target===e.currentTarget&&setModal(false)}>
        <div className="modal"><div className="mt">Add Receipt</div>
          <div className="fg"><label className="fl">Receipt Photo (optional)</label>
            <input ref={fileRef} type="file" accept="image/*" capture="environment" style={{ display:"none" }} onChange={photoCapture} />
            {nr.dataUrl
              ?<div style={{ display:"flex",gap:10,alignItems:"center" }}>
                  <img src={nr.dataUrl} alt="receipt" style={{ width:64,height:64,objectFit:"cover",borderRadius:8 }} />
                  <button className="btn btn-s btn-sm" onClick={()=>{setNr(p=>({...p,dataUrl:null}));setScanMsg("");}}>Remove</button>
                </div>
              :<div style={{ display:"flex",gap:8 }}>
                  <button className="btn btn-s btn-sm" onClick={()=>fileRef.current?.click()}><Icon n="camera" s={14} /> Take Photo</button>
                  <button className="btn btn-s btn-sm" onClick={() => openGallery(photoCapture)}><Icon n="photo" s={14} /> From Library</button>
                </div>
            }
            {(scanning || scanMsg) && <div style={{ marginTop:8, fontSize:12, display:"flex", alignItems:"center", gap:8,
              color: scanning ? "var(--sky2)" : scanMsg.startsWith("✓") ? "var(--green)" : "var(--orange)" }}>
              {scanning ? <><span className="spin" /> Reading receipt…</> : scanMsg}
            </div>}
          </div>

          <div className="fg"><label className="fl">Charge this to</label>
            <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
              {[["job","🏗 Job"],...RC_OVERHEAD.map(([k,label])=>[k,label]),["custom","📌 Custom"]].map(([k,label]) => (
                <button key={k} className={`btn btn-sm ${nr.dest===k?"btn-a":"btn-s"}`} onClick={()=>setNr(p=>({...p,dest:k}))}>{label}</button>
              ))}
            </div>
            {nr.dest === "custom" && (
              <input className="fi" value={nr.customCat} onChange={e=>setNr(p=>({...p,customCat:e.target.value}))} placeholder="e.g. Marketing, Legal, Storage Unit" style={{ marginTop:8 }} />
            )}
          </div>
          {nr.dest === "job" && <div className="grid2">
            <div className="fg"><label className="fl">Job</label>
              <select ref={jobPickRef} className="fi" value={nr.jobId} onChange={e=>setNr(p=>({...p,jobId:e.target.value,taskId:""}))}
                style={nr.dataUrl && !nr.jobId && scanMsg.startsWith("✓") ? { borderColor:"var(--gold)", boxShadow:"0 0 0 2px rgba(212,175,55,.35)" } : undefined}>
                <option value="">Select Job</option>{jobs.filter(j=>j.status!=="closed").map(j=><option key={j.id} value={j.id}>{j.name}</option>)}</select></div>
            <div className="fg"><label className="fl">Task (optional)</label>
              <select className="fi" value={nr.taskId} onChange={e=>setNr(p=>({...p,taskId:e.target.value}))} disabled={!nr.jobId}>
                <option value="">General / No task</option>{jobTasks.map(t=><option key={t.id} value={t.id}>{t.title}</option>)}</select></div>
          </div>}
          <div className="fg"><label className="fl">Submitted By</label>
            <select className="fi" value={nr.crewId} onChange={e=>setNr(p=>({...p,crewId:e.target.value}))}>
              <option value="">Admin (me)</option>
              {users.filter(u=>u.role==="crew").map(u=><option key={u.id} value={u.id}>{u.name}</option>)}
            </select></div>
          <div className="grid2">
            <div className="fg"><label className="fl">Vendor / Store</label>
              <input className="fi" value={nr.store} onChange={e=>setNr(p=>({...p,store:e.target.value}))} placeholder="Home Depot" /></div>
            <div className="fg"><label className="fl">Amount ($)</label>
              <input className="fi" type="number" value={nr.amount} onChange={e=>setNr(p=>({...p,amount:e.target.value}))} placeholder="0.00" /></div>
          </div>
          <div className="fg"><label className="fl">Notes / Memo</label>
            <input className="fi" value={nr.note} onChange={e=>setNr(p=>({...p,note:e.target.value}))} placeholder="What was purchased" /></div>
          <div className="fg"><label className="fl">Who Paid?</label>
            <div style={{ display:"flex",gap:8,flexWrap:"wrap" }}>
              <button className={"btn btn-sm " + (nr.paidBy==="company"?"btn-p":"btn-s")} onClick={()=>setNr(p=>({...p,paidBy:"company"}))}>Company Card</button>
              <button className={"btn btn-sm " + (nr.paidBy==="crew"?"btn-a":"btn-s")} onClick={()=>setNr(p=>({...p,paidBy:"crew"}))}>Crew Paid — Needs Reimbursement</button>
            </div></div>
          {nr.paidBy === "company" && <CardField value={nr.paymentMethod} onChange={v => setNr(p => ({ ...p, paymentMethod: v }))} receipts={receipts} lang="en" />}
          <div className="macts">
            <button className="btn btn-s" onClick={()=>setModal(false)}>Cancel</button>
            <button className="btn btn-p" onClick={addReceipt} disabled={busy||!nr.store||!nr.amount||(nr.dest==="job"&&!nr.jobId)||(nr.dest==="custom"&&!nr.customCat.trim())}>
              {busy?<span className="spin" />:<><Icon n="check" s={14} /> Save Receipt</>}
            </button>
          </div>
        </div>
      </div>}
    </div>
  );
}


function AdminPhotos({ photos, setPhotos, tasks, jobs, users, user, deletePhoto, reassignPhoto }) {
  const [jobFilter, setJobFilter] = useState("all");
  const [uploadJob, setUploadJob] = useState("");
  const [uploadTask, setUploadTask] = useState("");
  const [uploadType, setUploadType] = useState("progress");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(0);
  const fileRef = useRef();
  const [lightbox, setLightbox] = useState(null);
  const [confirmDel, setConfirmDel] = useState(null);
  const [reassign, setReassign] = useState(null);
  const [reassignJob, setReassignJob] = useState("");
  const [reassignTask, setReassignTask] = useState("");
  const [reassignConfirm, setReassignConfirm] = useState(false);
  const [pendingAdminPhoto, setPendingAdminPhoto] = useState(null); // { dataUrl, sizeKB }
  const [adminPhotoNote, setAdminPhotoNote] = useState("");

  const jobTasks = tasks.filter(t => t.jobId === uploadJob);
  const sessionPhotos = photos.filter(p => p.jobId === uploadJob);

  const upload = async e => {
    const file = e.target.files[0];
    if (!file || !uploadJob) return;
    setBusy(true);
    let compressed;
    try { compressed = await compressImage(file); }
    catch { setBusy(false); alert("Could not process image. Try again."); e.target.value = ""; return; }
    const { dataUrl, sizeKB } = compressed;
    e.target.value = "";
    setBusy(false);
    setPendingAdminPhoto({ dataUrl, sizeKB });
    setAdminPhotoNote("");
  };

  const saveAdminPhoto = async (note) => {
    if (!pendingAdminPhoto || !uploadJob) return;
    setBusy(true);
    const id = "p" + Date.now();
    const { dataUrl, sizeKB } = pendingAdminPhoto;
    let storagePath = null;
    try { storagePath = await uploadToStorage(dataUrl, `${user.id}/${id}.jpg`, uploadJob, "photo"); } catch {}
    const photo = { id, dataUrl, type: uploadType, taskId: uploadTask || null, jobId: uploadJob, crewId: user.id, sizeKB, note: note || "", date: new Date().toISOString() };
    setPhotos(p => [...p, photo]);
    const row = { id, data_url: storagePath ? mediaUrl(storagePath) : dataUrl, storage_path: storagePath, photo_type: uploadType, task_id: uploadTask || null, job_id: uploadJob, crew_id: user.id, size_kb: sizeKB, note: note || null };
    try { await sbPost("field_photos", row); } catch { enqueue({ table: "field_photos", payload: row }); }
    setPendingAdminPhoto(null);
    setAdminPhotoNote("");
    setBusy(false);
    setSaved(s => s + 1);
  };

  const nextJob = () => {
    setUploadJob(""); setUploadTask(""); setUploadType("progress"); setSaved(0);
    fileRef.current && (fileRef.current.value = "");
  };

  const shown = jobFilter === "all" ? photos : photos.filter(p => p.jobId === jobFilter);
  const byJob = jobs.filter(j => shown.some(p => p.jobId === j.id));

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 20 }}>
        <h2 className="h2">Photos</h2>
        <span className="muted" style={{ fontSize: 13 }}>{photos.length} total</span>
      </div>

      <div className="card" style={{ marginBottom: 22 }}>
        <div className="ct">Add Photo</div>
        <div className="grid2">
          <div className="fg"><label className="fl">Job</label>
            <select className="fi" value={uploadJob} onChange={e => { setUploadJob(e.target.value); setUploadTask(""); }}>
              <option value="">Select Job</option>
              {jobs.filter(j => j.status !== "closed").map(j => <option key={j.id} value={j.id}>{j.name}</option>)}
            </select></div>
          <div className="fg"><label className="fl">Task (optional)</label>
            <select className="fi" value={uploadTask} onChange={e => setUploadTask(e.target.value)} disabled={!uploadJob}>
              <option value="">General / No task</option>
              {jobTasks.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
            </select></div>
        </div>
        <div className="fg"><label className="fl">Photo Type</label>
          <div style={{ display: "flex", gap: 8 }}>
            {["before", "progress", "after"].map(x => (
              <button key={x} className={"btn btn-sm " + (uploadType === x ? "btn-p" : "btn-s")} onClick={() => setUploadType(x)}
                style={{ textTransform: "capitalize" }}>{x}</button>
            ))}
          </div></div>
        <input ref={fileRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={upload} />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <button className="btn btn-p" disabled={!uploadJob || busy} onClick={() => { fileRef.current?.setAttribute("capture","environment"); fileRef.current?.click(); }}>
            {busy ? <span className="spin" /> : <><Icon n="camera" s={16} /> Take Photo</>}</button>
          <button className="btn btn-s" disabled={!uploadJob || busy} onClick={() => openGallery(upload)}>
            <Icon n="photo" s={16} /> From Library</button>
          {saved > 0 && (
            <button className="btn btn-g btn-sm" onClick={nextJob}>
              <Icon n="check" s={14} /> Done with this job — Next Job
            </button>
          )}
        </div>
        {!uploadJob && <p style={{ fontSize: 11, color: "var(--orange)", marginTop: 8 }}>Select a job first</p>}
        {saved > 0 && (
          <div style={{ marginTop: 12 }}>
            <p style={{ fontSize: 12, color: "var(--green)", marginBottom: 8, fontWeight: 600 }}>
              ✓ {saved} photo{saved !== 1 ? "s" : ""} saved for {jobs.find(j => j.id === uploadJob)?.name}
            </p>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {sessionPhotos.slice(-6).map((p, i) => (
                <div key={i} style={{ width: 56, height: 56, borderRadius: 8, overflow: "hidden", position: "relative", border: "2px solid var(--green)" }}>
                  <img src={p.dataUrl} alt={p.type} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                  <div style={{ position: "absolute", bottom: 0, left: 0, right: 0, background: "rgba(0,0,0,.6)", fontSize: 9, textAlign: "center", color: "#fff", padding: "1px 0" }}>{p.type}</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="toolbar">
        <Icon n="filter" s={16} c="var(--silver)" />
        <select className="fi" style={{ width: "auto", padding: "8px 13px" }} value={jobFilter} onChange={e => setJobFilter(e.target.value)}>
          <option value="all">All Jobs</option>
          {jobs.map(j => <option key={j.id} value={j.id}>{j.name}</option>)}
        </select>
      </div>

      {shown.length === 0
        ? <div className="empty"><Icon n="photo" s={48} c="var(--slate)" /><p>No photos yet. Add one above or have crew capture in the field.</p></div>
        : byJob.map(job => {
            const jp = shown.filter(p => p.jobId === job.id);
            return (
              <div key={job.id} className="card" style={{ marginBottom: 16 }}>
                <div className="ct" style={{ marginBottom: 12 }}>{job.name} <span className="muted" style={{ fontWeight: 400, fontSize: 13 }}>({jp.length} photo{jp.length !== 1 ? "s" : ""})</span></div>
                <div className="pgrid">
                  {jp.map((p, i) => {
                    const who = users.find(u => u.id === p.crewId);
                    return (
                      <div key={i} style={{ display:"flex", flexDirection:"column", width:110 }}>
                        <div className="pthumb" title={(who?.name || "Admin") + " · " + (p.date || "").slice(0, 10)} style={{ position:"relative", width:110, height:110, flexShrink:0 }}>
                          {p.dataUrl
                            ? <img src={p.dataUrl} alt={p.type} onClick={() => setLightbox(p)} style={{ cursor: "zoom-in" }} />
                            : <Icon n="camera" s={28} c="var(--slate)" />}
                          <div className="plabel" style={{ color: p.type === "before" ? "var(--orange)" : p.type === "after" ? "var(--green)" : "var(--sky2)" }}>{p.type}</div>
                          <button onClick={() => setConfirmDel(p.id)}
                            style={{ position:"absolute",top:3,right:3,background:"rgba(239,68,68,.85)",border:"none",borderRadius:4,color:"#fff",cursor:"pointer",fontSize:10,padding:"2px 4px",lineHeight:1 }}>✕</button>
                          <button onClick={() => { setReassign(p); setReassignJob(p.jobId||""); setReassignTask(p.taskId||""); setReassignConfirm(false); }}
                            style={{ position:"absolute",top:3,left:3,background:"rgba(59,130,246,.85)",border:"none",borderRadius:4,color:"#fff",cursor:"pointer",fontSize:10,padding:"2px 4px",lineHeight:1 }}>✎</button>
                        </div>
                        {p.note && <div style={{ fontSize:10, color:"var(--silver)", marginTop:4, lineHeight:1.3, wordBreak:"break-word", maxHeight:36, overflow:"hidden" }}>{p.note}</div>}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })
      }

      {/* Admin photo description modal */}
      {pendingAdminPhoto && (
        <div className="modal-bg">
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="mt">📷 Describe this photo</div>
            <div style={{ display:"flex", gap:12, marginBottom:16, alignItems:"flex-start" }}>
              <img src={pendingAdminPhoto.dataUrl} alt="preview"
                style={{ width:90, height:90, objectFit:"cover", borderRadius:10, flexShrink:0, border:"2px solid var(--border)" }} />
              <div style={{ flex:1 }}>
                <p className="muted" style={{ fontSize:12, marginBottom:8 }}>Add a description so this photo is searchable and understood in reports.</p>
                <textarea className="fi" rows={4} autoFocus
                  value={adminPhotoNote} onChange={e => setAdminPhotoNote(e.target.value)}
                  placeholder="e.g. North wall framing complete, moisture issue under deck, tile layout before grouting..." />
              </div>
            </div>
            <div className="macts">
              <button className="btn btn-s" onClick={() => saveAdminPhoto("")}>Save without description</button>
              <button className="btn btn-p" disabled={busy} onClick={() => saveAdminPhoto(adminPhotoNote)}>
                {busy ? <span className="spin"/> : <><Icon n="check" s={14}/> Save Photo</>}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Photo lightbox */}
      {lightbox && (
        <div className="modal-bg" onClick={() => setLightbox(null)}>
          <div style={{ maxWidth: "90vw" }} onClick={e => e.stopPropagation()}>
            <img src={lightbox.dataUrl} alt={lightbox.type} style={{ maxWidth: "100%", maxHeight: "75vh", borderRadius: 12, objectFit: "contain" }} />
            {lightbox.note && (
              <div style={{ marginTop:10, padding:"8px 14px", background:"rgba(0,0,0,.5)", borderRadius:8, color:"var(--white)", fontSize:14, textAlign:"center" }}>
                {lightbox.note}
              </div>
            )}
            <div style={{ display: "flex", gap: 10, justifyContent: "center", marginTop: 14 }}>
              <button className="btn btn-s" onClick={() => setLightbox(null)}>Close</button>
              <button className="btn btn-p" onClick={() => { const w = window.open("","_blank"); w.document.write(`<html><body style="margin:0"><img src="${lightbox.dataUrl}" style="max-width:100%;display:block"/></body></html>`); w.print(); }}><Icon n="print" s={14} /> Print</button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirm */}
      {confirmDel && (
        <div className="modal-bg" onClick={() => setConfirmDel(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="mt">Delete this photo?</div>
            <p className="muted">This permanently removes the photo and cannot be undone.</p>
            <div className="macts">
              <button className="btn btn-s" onClick={() => setConfirmDel(null)}>Cancel</button>
              <button className="btn" style={{ background: "linear-gradient(135deg,#dc2626,var(--red))", color: "#fff" }} onClick={() => { deletePhoto(confirmDel); setConfirmDel(null); }}>Delete</button>
            </div>
          </div>
        </div>
      )}

      {/* Reassign photo */}
      {reassign && (() => {
        const jobTasks2 = tasks.filter(t => t.jobId === reassignJob);
        return (
          <div className="modal-bg" onClick={() => { setReassign(null); setReassignConfirm(false); }}>
            <div className="modal" onClick={e => e.stopPropagation()}>
              <div className="mt">Reassign Photo</div>
              <p className="muted" style={{ marginBottom: 14 }}>Currently: <strong>{jobs.find(j=>j.id===reassign.jobId)?.name || "—"}</strong> · {reassign.type}</p>
              {!reassignConfirm ? (
                <>
                  <div className="fg"><label className="fl">New Job</label>
                    <select className="fi" value={reassignJob} onChange={e => { setReassignJob(e.target.value); setReassignTask(""); }}>
                      <option value="">Select Job</option>{jobs.filter(j=>j.status!=="closed").map(j=><option key={j.id} value={j.id}>{j.name}</option>)}
                    </select></div>
                  <div className="fg"><label className="fl">Task (optional)</label>
                    <select className="fi" value={reassignTask} onChange={e => setReassignTask(e.target.value)} disabled={!reassignJob}>
                      <option value="">No specific task</option>{jobTasks2.map(t=><option key={t.id} value={t.id}>{t.title}</option>)}
                    </select></div>
                  <div className="macts">
                    <button className="btn btn-s" onClick={() => setReassign(null)}>Cancel</button>
                    <button className="btn btn-p" disabled={!reassignJob} onClick={() => setReassignConfirm(true)}>Apply Change</button>
                  </div>
                </>
              ) : (
                <>
                  <p style={{ color: "var(--orange)", marginBottom: 14, fontWeight: 600 }}>
                    ⚠ Move photo to "{jobs.find(j=>j.id===reassignJob)?.name}"? This cannot be undone.
                  </p>
                  <div className="macts">
                    <button className="btn btn-s" onClick={() => setReassignConfirm(false)}>No — Go Back</button>
                    <button className="btn btn-g" onClick={() => { reassignPhoto(reassign.id, { jobId: reassignJob, taskId: reassignTask || null }); setReassign(null); setReassignConfirm(false); }}>Yes — Move It</button>
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
}


// Job map spot: the point the crew clock-in snapshot is checked against.
// Set it from the job address (free Census lookup) or by standing on the lot.
function JobMapSpot({ job, setJobs }) {
  const [busy, setBusy] = useState("");
  const [found, setFound] = useState(null); // { lat, lng, matched, from }
  const [err, setErr] = useState("");
  const has = job.lat != null && job.lng != null;
  const lookUp = async () => {
    setBusy("lookup"); setErr(""); setFound(null);
    try {
      const res = await fnFetch("/.netlify/functions/job-geocode", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ address: job.address }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || d.lat == null) throw new Error(d.error || "Lookup failed");
      setFound({ ...d, from: "address" });
    } catch (e) { setErr(e.message || "Lookup failed"); }
    setBusy("");
  };
  const here = async () => {
    setBusy("here"); setErr(""); setFound(null);
    const s = await takeSnapshot();
    if (s.status !== "ok") setErr("Couldn't get your location (" + locStatusLabel(s.status) + ").");
    else setFound({ lat: s.lat, lng: s.lng, matched: "where you're standing now", from: "here" });
    setBusy("");
  };
  const save = async () => {
    const { lat, lng } = found;
    setBusy("save"); setErr("");
    try {
      await sbPatch("field_jobs", job.id, { lat, lng });
      setJobs(p => p.map(j => j.id === job.id ? { ...j, lat, lng } : j));
      setFound(null);
    } catch { setErr("Didn't save. Try again."); }
    setBusy("");
  };
  return (
    <div data-testid="job-map-spot" style={{ fontSize: 11, margin: "2px 0 10px", color: has ? "var(--green)" : "var(--orange)" }}>
      {has ? "📍 Map spot set: clock-ins are checked against it" : "⚠ No map spot: clock-ins can't be checked against this job"}
      <div style={{ display: "flex", gap: 6, marginTop: 5, flexWrap: "wrap" }}>
        <button className="btn btn-s btn-sm" style={{ fontSize: 11, padding: "3px 8px" }} disabled={!!busy || !job.address} onClick={lookUp}>{busy === "lookup" ? "Looking…" : has ? "Redo from address" : "Look up address"}</button>
        <button className="btn btn-s btn-sm" style={{ fontSize: 11, padding: "3px 8px" }} disabled={!!busy} onClick={here}>{busy === "here" ? "Locating…" : "Use where I'm standing"}</button>
      </div>
      {found && (
        <div style={{ marginTop: 6, padding: "6px 8px", borderRadius: 6, background: "rgba(59,130,246,.08)", color: "var(--white)" }}>
          Found: {found.matched || `${found.lat.toFixed(5)}, ${found.lng.toFixed(5)}`}
          <div style={{ display: "flex", gap: 6, marginTop: 5 }}>
            <button className="btn btn-p btn-sm" style={{ fontSize: 11, padding: "3px 8px" }} disabled={busy === "save"} onClick={save}>Save map spot</button>
            <button className="btn btn-s btn-sm" style={{ fontSize: 11, padding: "3px 8px" }} onClick={() => setFound(null)}>Cancel</button>
          </div>
        </div>
      )}
      {err && <div style={{ color: "var(--red)", marginTop: 4 }}>{err}</div>}
    </div>
  );
}

function Jobs({ jobs, setJobs, tasks }) {
  const [modal, setModal] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [syncConfirm, setSyncConfirm] = useState(null);
  const [nj, setNj] = useState({ name: "", street: "", city: "", state: "AL", gsmSync: false, gsmJobId: "" });
  const [showClosed, setShowClosed] = useState(false);
  const [gsmJobs, setGsmJobs] = useState([]); // live list from GSM Builder for the link dropdown

  useEffect(() => {
    sbGet("gsm_jobs", "select=id,data").then(rows => {
      setGsmJobs((rows || []).map(r => ({ id: r.id, name: r.data?.name || r.id, status: r.data?.status || "" }))
        .filter(j => j.status !== "Complete").sort((a, b) => a.id.localeCompare(b.id)));
    }).catch(() => {});
  }, []);

  const GsmJobSelect = ({ value, onChange, style }) => (
    <select className="fi" style={style} value={value || ""} onChange={e => onChange(e.target.value)}>
      <option value="">— Not linked —</option>
      {gsmJobs.map(g => <option key={g.id} value={g.id}>{g.id} · {g.name}</option>)}
      {value && !gsmJobs.some(g => g.id === value) && <option value={value}>{value}</option>}
    </select>
  );

  const add = async () => {
    if (!nj.name || !nj.street) return;
    const id = "j" + Date.now();
    const address = [nj.street, nj.city, nj.state].filter(Boolean).join(", ");
    const gsmJobId = nj.gsmSync ? (nj.gsmJobId || null) : null;
    const job = { id, name: nj.name, address, status: "active", gsmSync: nj.gsmSync, gsmJobId };
    setJobs(p => [...p, job]); setNj({ name: "", street: "", city: "", state: "AL", gsmSync: false, gsmJobId: "" }); setModal(false);
    const row = { id, name: nj.name, address, status: "active", gsm_sync: nj.gsmSync, gsm_job_id: gsmJobId };
    try { await sbPost("field_jobs", row); }
    catch { enqueue({ table: "field_jobs", payload: row }); }
  };

  const setStatus = async (id, status) => {
    const closedAt = status === "closed" ? localDate() : null;
    setJobs(p => p.map(j => j.id === id ? { ...j, status, closedAt } : j)); setConfirm(null);
    try { await sbPatch("field_jobs", id, { status, closed_at: closedAt }); } catch {}
  };

  const toggleSync = async (job) => {
    if (!job.gsmSync) { setSyncConfirm(job); return; }
    const next = false;
    setJobs(p => p.map(j => j.id === job.id ? { ...j, gsmSync: next } : j));
    try { await sbPatch("field_jobs", job.id, { gsm_sync: next }); } catch {}
  };

  const confirmSync = async (job) => {
    setJobs(p => p.map(j => j.id === job.id ? { ...j, gsmSync: true } : j));
    try { await sbPatch("field_jobs", job.id, { gsm_sync: true }); } catch {}
    setSyncConfirm(null);
  };

  const active = jobs.filter(j => j.status !== "closed");
  const closed = jobs.filter(j => j.status === "closed");
  const jobStats = job => { const jt = tasks.filter(t => t.jobId === job.id); return { total: jt.length, done: jt.filter(t => t.status === "done").length }; };

  const SyncBadge = ({ job }) => (
    <button onClick={() => toggleSync(job)} title={job.gsmSync ? "Syncing to GSM Builder — click to disable" : "Click to sync tasks & receipts to GSM Builder"}
      style={{ display: "flex", alignItems: "center", gap: 5, padding: "3px 9px", borderRadius: 20, fontSize: 11, fontWeight: 700, border: "none", cursor: "pointer",
        background: job.gsmSync ? "rgba(16,185,129,.15)" : "rgba(100,116,139,.12)",
        color: job.gsmSync ? "var(--green)" : "var(--slate)" }}>
      <span style={{ width: 7, height: 7, borderRadius: "50%", background: job.gsmSync ? "var(--green)" : "var(--slate)", display: "inline-block" }} />
      {job.gsmSync ? "GSM Builder ON" : "GSM Builder OFF"}
    </button>
  );

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 8 }}><h2 className="h2">Jobs</h2>
        <button className="btn btn-p" onClick={() => setModal(true)}><Icon n="plus" s={16} /> Add Job</button></div>
      <p className="muted" style={{ marginBottom: 18, fontSize: 13 }}>
        Toggle <strong style={{ color: "var(--green)" }}>GSM Builder</strong> per job to push tasks, receipts, and billing into the accounting system. Jobs staying in QuickBooks leave it OFF.
      </p>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(280px,1fr))", gap: 14 }}>
        {active.map(job => { const s = jobStats(job); const allDone = s.total > 0 && s.done === s.total;
          return <div key={job.id} className="card" style={{ borderLeft: `4px solid ${job.gsmSync ? "var(--green)" : "var(--sky)"}` }}>
            <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 19, fontWeight: 800, marginBottom: 4 }}>{job.name}</div>
            <MapAddr addr={job.address} cls="muted" />
            <div className="flexb" style={{ marginBottom: job.gsmSync ? 8 : 12 }}>
              <SyncBadge job={job} />
              <span className="muted" style={{ fontSize: 12 }}>{s.done}/{s.total} tasks</span>
            </div>
            <JobMapSpot job={job} setJobs={setJobs} />
            {job.gsmSync && (
              <div style={{ marginBottom: 12, padding: "8px 10px", background: "rgba(16,185,129,.08)", borderRadius: 8, border: "1px solid rgba(16,185,129,.2)" }}>
                <label style={{ fontSize: 10, color: "var(--green)", display: "block", marginBottom: 4, letterSpacing: 1, textTransform: "uppercase", fontWeight: 700 }}>GSM Builder Job</label>
                <GsmJobSelect value={job.gsmJobId} style={{ padding: "6px 10px", fontSize: 12 }}
                  onChange={async val => {
                    setJobs(p => p.map(j => j.id === job.id ? { ...j, gsmJobId: val || null } : j));
                    try { await sbPatch("field_jobs", job.id, { gsm_job_id: val || null }); } catch {}
                  }} />
                <div style={{ fontSize: 10, color: job.gsmJobId ? "var(--green)" : "var(--orange)", marginTop: 4 }}>
                  {job.gsmJobId
                    ? "Linked to GSM Builder " + job.gsmJobId
                    : "⚠ Not linked — hours, receipts & tasks will NOT appear in GSM Builder"}
                </div>
              </div>
            )}
            {s.total > 0 && <div style={{ marginBottom: 12 }}>
              <div className="bar"><div className="bar-f" style={{ width: (s.total ? Math.round(s.done/s.total*100) : 0) + "%", background: allDone ? "linear-gradient(90deg,#059669,var(--green))" : "linear-gradient(90deg,var(--sky-dim),var(--sky))" }} /></div>
              <div style={{ fontSize: 11, color: "var(--silver)", marginTop: 4 }}>{s.done}/{s.total} tasks complete</div>
            </div>}
            {s.total === 0 && <div style={{ fontSize: 12, color: "var(--slate)", marginBottom: 12 }}>No tasks added yet</div>}
            {allDone
              ? <button className="btn btn-g btn-sm btn-full" onClick={() => setConfirm(job)}><Icon n="check" s={13} /> All Done — Close Job</button>
              : <div style={{ fontSize: 11, color: "var(--slate)", textAlign: "center", padding: "8px 0" }}>Complete all tasks to close this job</div>
            }</div>; })}
      </div>

      {closed.length > 0 && <div style={{ marginTop: 28 }}>
        <button className="btn btn-s btn-sm" onClick={() => setShowClosed(!showClosed)}>
          <Icon n={showClosed ? "x" : "briefcase"} s={14} /> {showClosed ? "Hide" : "Show"} Closed Jobs ({closed.length})</button>
        {showClosed && <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(280px,1fr))", gap: 14, marginTop: 16 }}>
          {closed.map(job => { const s = jobStats(job);
            return <div key={job.id} className="card" style={{ borderLeft: "4px solid var(--slate)", opacity: .75 }}>
              <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 19, fontWeight: 800, marginBottom: 4 }}>{job.name}</div>
              <div className="muted" style={{ marginBottom: 10 }}>{job.address}</div>
              <div className="flexb" style={{ marginBottom: 12 }}>
                <span className="tag" style={{ background: "rgba(100,116,139,.2)", color: "var(--silver)" }}>closed</span>
                <span className="muted" style={{ fontSize: 12 }}>{job.closedAt}</span></div>
              <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>{s.done}/{s.total} tasks · {job.gsmSync ? "was synced to GSM Builder" : "QuickBooks job"}</div>
              <button className="btn btn-s btn-sm btn-full" onClick={() => setStatus(job.id, "active")}>
                <Icon n="power" s={13} /> Reopen Job</button></div>; })}</div>}
      </div>}

      {modal && <div className="modal-bg" onClick={e => e.target === e.currentTarget && setModal(false)}>
        <div className="modal"><div className="mt">Add Job</div>
          <div className="fg"><label className="fl">Job Name</label>
            <input className="fi" value={nj.name} onChange={e => setNj(p => ({ ...p, name: e.target.value }))} placeholder="Henderson Residence" /></div>
          <div className="fg"><label className="fl">Street Address</label>
            <input className="fi" value={nj.street} onChange={e => setNj(p => ({ ...p, street: e.target.value }))} placeholder="123 Oak Ridge Drive" /></div>
          <div className="grid2">
            <div className="fg"><label className="fl">City</label>
              <input className="fi" value={nj.city} onChange={e => setNj(p => ({ ...p, city: e.target.value }))} placeholder="Chelsea" /></div>
            <div className="fg"><label className="fl">State</label>
              <input className="fi" value={nj.state} onChange={e => setNj(p => ({ ...p, state: e.target.value }))} placeholder="AL" style={{ maxWidth: 80 }} /></div>
          </div>
          <div style={{ padding: "14px 16px", background: "rgba(0,0,0,.2)", borderRadius: 10, marginBottom: 18 }}>
            <div className="flexb">
              <div>
                <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 3 }}>Sync to GSM Builder Accounting?</div>
                <div style={{ fontSize: 12, color: "var(--silver)", lineHeight: 1.5 }}>ON = tasks, receipts & billing push to GSM Builder.<br />OFF = stays in field app only (QuickBooks job).</div>
              </div>
              <button onClick={() => setNj(p => ({ ...p, gsmSync: !p.gsmSync }))}
                style={{ width: 48, height: 26, borderRadius: 13, border: "none", cursor: "pointer", position: "relative", flexShrink: 0,
                  background: nj.gsmSync ? "var(--green)" : "rgba(255,255,255,.15)", transition: ".2s" }}>
                <span style={{ position: "absolute", top: 3, left: nj.gsmSync ? 25 : 3, width: 20, height: 20, borderRadius: "50%", background: "#fff", transition: ".2s" }} />
              </button>
            </div>
            {nj.gsmSync && (
              <div style={{ marginTop: 10 }}>
                <label style={{ fontSize: 10, color: "var(--green)", display: "block", marginBottom: 4, letterSpacing: 1, textTransform: "uppercase", fontWeight: 700 }}>Link to GSM Builder Job</label>
                <GsmJobSelect value={nj.gsmJobId} onChange={val => setNj(p => ({ ...p, gsmJobId: val }))} style={{ padding: "6px 10px", fontSize: 12 }} />
                <p style={{ fontSize: 11, color: nj.gsmJobId ? "var(--green)" : "var(--orange)", marginTop: 6 }}>
                  {nj.gsmJobId
                    ? "✓ Hours, receipts & tasks will flow into " + nj.gsmJobId
                    : "⚠ Pick the GSM Builder job now — without a link, nothing reaches accounting. Create the job in GSM Builder first if it's not in the list."}
                </p>
              </div>
            )}
          </div>
          <div className="macts"><button className="btn btn-s" onClick={() => setModal(false)}>Cancel</button>
            <button className="btn btn-p" onClick={add}>Add Job</button></div></div></div>}

      {confirm && <div className="modal-bg" onClick={e => e.target === e.currentTarget && setConfirm(null)}>
        <div className="modal"><div className="mt">Close "{confirm.name}"?</div>
          <p className="muted" style={{ lineHeight: 1.6 }}>This moves the job to Closed Jobs. Crew will stop seeing it and its tasks. All photos, receipts, and history stay saved and you can reopen it anytime.</p>
          <div className="macts"><button className="btn btn-s" onClick={() => setConfirm(null)}>Cancel</button>
            <button className="btn btn-g" onClick={() => setStatus(confirm.id, "closed")}><Icon n="check" s={14} /> Close Job</button></div></div></div>}

      {syncConfirm && <div className="modal-bg" onClick={e => e.target === e.currentTarget && setSyncConfirm(null)}>
        <div className="modal"><div className="mt">Enable GSM Builder Sync?</div>
          <p className="muted" style={{ lineHeight: 1.6, marginBottom: 12 }}>
            Turning ON sync for <strong style={{ color: "var(--white)" }}>{syncConfirm.name}</strong> means:
          </p>
          <ul style={{ color: "var(--silver)", fontSize: 13, lineHeight: 1.8, paddingLeft: 18, marginBottom: 16 }}>
            <li>Tasks will appear in the GSM Builder calendar</li>
            <li>Receipts will auto-create bills in GSM Builder accounting</li>
            <li>AI will scan, file, and post each receipt to the job folder</li>
          </ul>
          <p className="muted" style={{ fontSize: 12 }}>You can turn this OFF again anytime from the job card.</p>
          <div className="macts"><button className="btn btn-s" onClick={() => setSyncConfirm(null)}>Cancel</button>
            <button className="btn btn-g" onClick={() => confirmSync(syncConfirm)}><Icon n="check" s={14} /> Enable Sync</button></div></div></div>}
    </div>
  );
}

function CrewMgmt({ users, tasks, setActive, setIs1099, setIsSupervisor, addUser, updateUser, removeUser, archiveCrew, unarchiveCrew, settings }) {
  const [modal, setModal] = useState(null); // 'add' | user object (edit)
  const [invite, setInvite] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [form, setForm] = useState({ name: "", email: "", phone: "", pin: "" });
  const isActive = m => m.active !== false;
  const appUrl = settings?.appUrl || (typeof window !== "undefined" ? window.location.origin : "https://your-app.netlify.app");

  const openAdd = () => { setForm({ name: "", email: "", phone: "", pin: String(Math.floor(1000 + Math.random() * 9000)), role: "crew", isSupervisor: false }); setModal("add"); };
  // PINs are write-only in the database now (it scrambles them into the
  // login system and blanks the readable copy), so edit starts blank:
  // blank = keep the current PIN, typed = set a new one.
  const openEdit = m => { setForm({ name: m.name, email: m.email, phone: m.phone || "", pin: "", role: m.role || "crew", isSupervisor: m.isSupervisor === true }); setModal(m); };
  const save = () => {
    if (!form.name) return;
    if (form.pin && !/^\d{4,6}$/.test(form.pin)) { alert("PIN must be 4 to 6 digits."); return; }
    if (modal === "add") {
      if (!form.pin) { alert("Enter a PIN."); return; }
      addUser(form); setInvite({ ...form });
    } else {
      updateUser(modal.id, form);
      // New PIN -> open the invite right away so it can be texted; after
      // this screen closes the PIN can't be looked up again.
      if (form.pin) setInvite({ ...modal, ...form });
    }
    setModal(null);
  };
  const inviteText = (m) => {
    const isAdmin = m.role === "admin";
    // ?login=1 clears any cached session so the device always shows the login screen
    const link = `${appUrl}/?login=1`;
    const dashboardNote = isAdmin
      ? "Once logged in you'll see the full admin dashboard."
      : "Once logged in you'll see your personal crew task dashboard — not the admin pages.";
    const displayPhone = m.phone ? m.phone.replace(/\D/g, "").slice(-10).replace(/(\d{3})(\d{3})(\d{4})/, "($1) $2-$3") : "(your phone number)";
    const loginId = m.email && !m.email.includes("@gsm.local") ? `Email: ${m.email}` : `Phone: ${displayPhone}`;
    return `Hi ${m.name.split(" ")[0]}! Here's the G.S. Masters Field App.\n\n1. Open this link: ${link}\n2. Tap "Add to Home Screen" to save it\n3. Log in with:\n   ${loginId}\n   PIN: ${m.pin || "(Gregory will text you your PIN)"}\n\n${dashboardNote}\n\nText me if you have trouble. — Gregory`;
  };

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 8 }}><h2 className="h2">Crew</h2>
        <button className="btn btn-p" onClick={openAdd}><Icon n="plus" s={16} /> Add Crew</button></div>
      <p className="muted" style={{ marginBottom: 18, fontSize: 13 }}>Add a member to generate their login + invite. Deactivate blocks access immediately. Archive moves them out of active crew but keeps all their records for bookkeeping.</p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(270px,1fr))", gap: 14 }}>
        {users.filter(u => !u.archived).sort((a,b) => (a.role==="admin"?0:1)-(b.role==="admin"?0:1) || a.name.localeCompare(b.name)).map(m => { const mt = tasks.filter(t => (Array.isArray(t.assignedTo) ? t.assignedTo.includes(m.id) : t.assignedTo === m.id)), done = mt.filter(t => t.status === "done").length;
          const active = isActive(m);
          const isAdmin = m.role === "admin";
          return <div key={m.id} className="card" style={{ borderTop: `4px solid ${isAdmin ? "var(--accent)" : active ? "var(--sky)" : "var(--red)"}`, opacity: active ? 1 : .75 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14 }}>
              <div style={{ width: 46, height: 46, borderRadius: "50%", background: isAdmin ? "linear-gradient(135deg,#b45309,var(--accent))" : active ? "linear-gradient(135deg,var(--sky-dim),var(--sky))" : "linear-gradient(135deg,#7f1d1d,var(--red))", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "'Barlow Condensed'", fontWeight: 800, fontSize: 19 }}>{initials(m.name)}</div>
              <div style={{ flex: 1 }}><div style={{ fontWeight: 700, fontSize: 16, display:"flex", alignItems:"center", gap:6 }}>{m.name}{isAdmin && <span style={{ fontSize:10, fontWeight:800, color:"var(--accent)", background:"rgba(245,158,11,.15)", border:"1px solid rgba(245,158,11,.3)", borderRadius:4, padding:"1px 5px" }}>ADMIN</span>}{!isAdmin && m.isSupervisor && <span style={{ fontSize:10, fontWeight:800, color:"var(--sky2)", background:"rgba(56,189,248,.15)", border:"1px solid rgba(56,189,248,.3)", borderRadius:4, padding:"1px 5px" }}>SUPERVISOR</span>}</div><div className="muted" style={{ fontSize: 12 }}>{m.email}</div></div></div>
            <div className="grid2" style={{ marginBottom: 12 }}><div style={{ textAlign: "center", padding: 10, background: "rgba(0,0,0,.2)", borderRadius: 8 }}>
              <div style={{ fontSize: 22, fontWeight: 800, color: "var(--sky2)" }}>{mt.length}</div><div className="muted" style={{ fontSize: 11 }}>Tasks</div></div>
              <div style={{ textAlign: "center", padding: 10, background: "rgba(0,0,0,.2)", borderRadius: 8 }}>
                <div style={{ fontSize: 22, fontWeight: 800, color: "var(--green)" }}>{done}</div><div className="muted" style={{ fontSize: 11 }}>Done</div></div></div>
            <div className="flexb" style={{ marginBottom: 10 }}>
              <span className={`tag tag-${active ? "done" : "overdue"}`}>{active ? "● Active" : "● Locked"}</span>
              <div style={{ display: "flex", gap: 6 }}>
                <button className="btn btn-s btn-sm btn-ic" title="Invite" onClick={() => setInvite(m)}><Icon n="translate" s={13} /></button>
                <button className="btn btn-s btn-sm btn-ic" title="Edit" onClick={() => openEdit(m)}><Icon n="pen" s={13} /></button></div></div>
            <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
              <button className={`btn btn-sm ${active ? "btn-s" : "btn-g"}`} style={{ flex: 1 }} onClick={() => setActive(m.id, !active)}>
                <Icon n={active ? "lock" : "power"} s={13} /> {active ? "Deactivate" : "Reactivate"}
              </button>
              <button className="btn btn-sm btn-s" title="Archive — removes from active crew, keeps all records" onClick={() => archiveCrew(m.id)}
                style={{ padding: "8px 10px", color: "var(--slate)" }}>📦</button>
            </div>
            <button className={`btn btn-sm btn-full`}
              style={{ fontSize: 11, color: m.is1099 ? "var(--accent)" : "var(--slate)", borderColor: m.is1099 ? "rgba(245,158,11,.5)" : "var(--border)", background: m.is1099 ? "rgba(245,158,11,.08)" : "transparent" }}
              onClick={() => setIs1099(m.id, !m.is1099)}>
              {m.is1099 ? "✓ 1099 Crew — shows in GSM Crew Pay" : "○ Not 1099 — hidden from GSM Crew Pay"}
            </button>
            {!isAdmin && <button className={`btn btn-sm btn-full`} style={{ marginTop: 6, fontSize: 11, color: m.isSupervisor ? "var(--sky2)" : "var(--slate)", borderColor: m.isSupervisor ? "rgba(56,189,248,.5)" : "var(--border)", background: m.isSupervisor ? "rgba(56,189,248,.08)" : "transparent" }}
              onClick={() => setIsSupervisor(m.id, !m.isSupervisor)}>
              {m.isSupervisor ? "✓ Supervisor — receipts, tasks, photos, job contacts" : "○ Not a Supervisor — crew-level access only"}
            </button>}
          </div>; })}</div>

      {/* ── Archived crew ── */}
      {users.filter(u => u.archived).length > 0 && (
        <div style={{ marginTop: 28 }}>
          <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 14, fontWeight: 700, color: "var(--slate)", letterSpacing: 1, textTransform: "uppercase", marginBottom: 10 }}>
            📦 Archived — kept for bookkeeping, no app access
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(270px,1fr))", gap: 10 }}>
            {users.filter(u => u.archived).map(m => (
              <div key={m.id} className="card" style={{ borderTop: "4px solid var(--slate)", opacity: .7 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
                  <div style={{ width: 38, height: 38, borderRadius: "50%", background: "rgba(100,116,139,.3)", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "'Barlow Condensed'", fontWeight: 800, fontSize: 16 }}>{initials(m.name)}</div>
                  <div><div style={{ fontWeight: 700 }}>{m.name}</div><div className="muted" style={{ fontSize: 12 }}>{m.email}</div></div>
                </div>
                <span className="tag" style={{ background: "rgba(100,116,139,.15)", color: "var(--slate)", marginBottom: 10, display: "inline-block" }}>archived</span>
                <button className="btn btn-s btn-sm btn-full" onClick={() => unarchiveCrew(m.id)}>
                  <Icon n="power" s={13} /> Restore to Active
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {modal && <div className="modal-bg" onClick={e => e.target === e.currentTarget && setModal(null)}>
        <div className="modal"><div className="mt">{modal === "add" ? "Add Team Member" : "Edit Team Member"}</div>
          <div className="fg"><label className="fl">Full Name</label><input className="fi" value={form.name} onChange={e => setForm(p => ({ ...p, name: e.target.value }))} placeholder="Juan Martinez" /></div>
          <div className="fg"><label className="fl">Email (optional — for login &amp; invite)</label><input className="fi" type="email" value={form.email} onChange={e => setForm(p => ({ ...p, email: e.target.value }))} placeholder="juan@gsm.com (optional)" /></div>
          <div className="grid2">
            <div className="fg"><label className="fl">Phone</label><input className="fi" value={form.phone} onChange={e => setForm(p => ({ ...p, phone: e.target.value }))} placeholder="+1205..." /></div>
            <div className="fg"><label className="fl">{modal === "add" ? "PIN" : "New PIN"}</label><input className="fi" inputMode="numeric" value={form.pin} onChange={e => setForm(p => ({ ...p, pin: e.target.value.replace(/\D/g, "").slice(0, 6) }))} placeholder={modal === "add" ? "4-digit" : "Blank = keep current PIN"} /></div>
          </div>
          <div className="fg">
            <label className="fl">Role</label>
            <div style={{ display: "flex", gap: 8 }}>
              <button className={"btn btn-sm flex-1 " + (form.role === "crew" ? "btn-p" : "btn-s")}
                style={{ flex: 1, justifyContent: "center" }}
                onClick={() => setForm(p => ({ ...p, role: "crew" }))}>
                👷 Crew Worker
              </button>
              <button className={"btn btn-sm " + (form.role === "admin" ? "btn-a" : "btn-s")}
                style={{ flex: 1, justifyContent: "center" }}
                onClick={() => setForm(p => ({ ...p, role: "admin" }))}>
                🔑 Admin
              </button>
            </div>
            <p className="muted" style={{ fontSize: 11, marginTop: 5 }}>
              {form.role === "crew" ? "Crew sees their task dashboard (mobile-first)" : "Admin sees full management dashboard"}
            </p>
          </div>
          {form.role === "crew" && (
            <label style={{ display: "flex", alignItems: "center", gap: 9, background: "rgba(56,189,248,.06)", border: "1px solid rgba(56,189,248,.25)", borderRadius: 8, padding: "10px 12px", marginTop: 4, fontSize: 12, cursor: "pointer" }}>
              <input type="checkbox" checked={form.isSupervisor === true} onChange={e => setForm(p => ({ ...p, isSupervisor: e.target.checked }))} style={{ width: 17, height: 17 }} />
              Supervisor — adds receipts, task assignment, client/job photo uploads, and the job contact book on top of regular crew access
            </label>
          )}
          <div className="macts">
            {modal !== "add" && <button className="btn btn-s" style={{ marginRight: "auto", color: "var(--red)" }} onClick={() => { setConfirm(modal); setModal(null); }}>Remove</button>}
            <button className="btn btn-s" onClick={() => setModal(null)}>Cancel</button>
            <button className="btn btn-p" onClick={save}>{modal === "add" ? "Add & Get Invite" : "Save"}</button>
          </div>
        </div>
      </div>}

      {invite && <div className="modal-bg" onClick={e => e.target === e.currentTarget && setInvite(null)}>
        <div className="modal"><div className="mt">Invite for {invite.name}</div>
          <p className="muted" style={{ marginBottom: 14, fontSize: 13 }}>Copy this and text it to them. It has the app link and their login.</p>
          <textarea className="fi" readOnly value={inviteText(invite)} style={{ minHeight: 180, fontFamily: "monospace", fontSize: 12 }} onFocus={e => e.target.select()} />
          <div className="macts" style={{ flexWrap: "wrap", gap: 8 }}>
            <button className="btn btn-s" onClick={() => setInvite(null)}>Close</button>
            <button className="btn btn-p" onClick={() => { navigator.clipboard?.writeText(inviteText(invite)); }}><Icon n="check" s={14} /> Copy</button>
            <button className="btn btn-g" onClick={async () => {
              if (!invite.phone) { alert("No phone on file for this crew member."); return; }
              const res = await fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: invite.phone, body: inviteText(invite) }) });
              const d = await res.json();
              alert(d.ok ? "✓ Text sent via Twilio!" : "SMS failed — check Twilio env vars in Netlify.");
            }}><Icon n="translate" s={14} /> Text (Twilio)</button>
            <a className="btn btn-s" href={`mailto:${invite.email}?subject=${encodeURIComponent("GS Masters Field App — Your Login")}&body=${encodeURIComponent(inviteText(invite))}`} style={{ textDecoration: "none" }}>✉ Email</a>
          </div></div></div>}

      {confirm && <div className="modal-bg" onClick={e => e.target === e.currentTarget && setConfirm(null)}>
        <div className="modal"><div className="mt">Remove {confirm.name}?</div>
          <p className="muted" style={{ lineHeight: 1.6 }}>This permanently removes them from the crew list. To just block access instead, use Deactivate — that keeps their record and history.</p>
          <div className="macts"><button className="btn btn-s" onClick={() => setConfirm(null)}>Cancel</button>
            <button className="btn btn-danger" style={{ background: "linear-gradient(135deg,#dc2626,var(--red))", color: "#fff" }} onClick={() => { removeUser(confirm.id); setConfirm(null); }}>Remove</button></div></div></div>}
    </div>
  );
}

function TestReminder({ f }) {
  const [phone, setPhone] = useState(f.twPhone ? "" : "");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!phone) { setStatus("Enter a phone number to test."); return; }
    setBusy(true); setStatus("");
    try {
      const link = (f.appUrl || window.location.origin) + "/?log=1";
      const res = await fnFetch("/.netlify/functions/send-sms", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: phone, body: `Test from GS Masters Field: don't forget to log today's work. Tap here: ${link}` }),
      });
      const data = await res.json();
      setStatus(res.ok ? "✓ Sent! Check the phone." : `Failed: ${data.error || "check Twilio env vars"}`);
    } catch (e) { setStatus("Failed — function only works once deployed to Netlify with env vars set."); }
    setBusy(false);
  };
  return (
    <div style={{ padding: 12, background: "rgba(0,0,0,.2)", borderRadius: 10 }}>
      <label className="fl">Send a test reminder</label>
      <div style={{ display: "flex", gap: 8 }}>
        <input className="fi" value={phone} onChange={e => setPhone(e.target.value)} placeholder="+12055551234" style={{ flex: 1 }} />
        <button className="btn btn-s" onClick={send} disabled={busy}>{busy ? <span className="spin" /> : "Send Test"}</button></div>
      {status && <p className="muted" style={{ fontSize: 12, marginTop: 8, color: status.startsWith("✓") ? "var(--green)" : "var(--orange)" }}>{status}</p>}
    </div>
  );
}

function Settings({ settings, saveSettings }) {
  const [f, setF] = useState({ gtKey: settings.gtKey || "", reminder: settings.reminder || "17:00", appUrl: settings.appUrl || "https://quiet-seahorse-2ba028.netlify.app", crewPhotoSharing: settings.crewPhotoSharing === true });
  const [saved, setSaved] = useState(false);

  const save = async () => {
    saveSettings(f);
    // Persist to Supabase so it survives browser clears
    try {
      await sbPost("field_integration_settings", { id: 1, app_url: f.appUrl, gt_key: f.gtKey, reminder_time: f.reminder });
    } catch {
      try { await sbFetch("field_integration_settings?id=eq.1", { method: "PATCH", body: JSON.stringify({ app_url: f.appUrl, gt_key: f.gtKey, reminder_time: f.reminder }), prefer: "return=minimal" }); } catch {}
    }
    setSaved(true); setTimeout(() => setSaved(false), 2000);
  };

  const StatusRow = ({ label, value, color = "var(--green)" }) => (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
      <div style={{ width: 8, height: 8, borderRadius: "50%", background: color, flexShrink: 0 }} />
      <span style={{ flex: 1, fontSize: 13 }}>{label}</span>
      <span style={{ fontSize: 11, color: "var(--silver)", fontFamily: "monospace" }}>{value}</span>
    </div>
  );

  return (
    <div><h2 className="h2" style={{ marginBottom: 20 }}>Settings</h2>
      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 16, fontWeight: 700, color: "var(--sky2)", letterSpacing: 1, marginBottom: 14, paddingBottom: 8, borderBottom: "1px solid var(--border)" }}>Infrastructure — Already Configured</div>
        <StatusRow label="Supabase Database" value="mkibgjnzbgfqjkhowafr.supabase.co" />
        <StatusRow label="Twilio SMS" value="Credentials in Netlify env vars" />
        <StatusRow label="Daily Reminder" value="5:00 PM Central — Netlify cron" />
        <p className="muted" style={{ fontSize: 11, marginTop: 10 }}>These are hardcoded at the server level. No entry needed here.</p>
      </div>

      <div className="card">
        <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 16, fontWeight: 700, color: "var(--sky2)", letterSpacing: 1, marginBottom: 14, paddingBottom: 8, borderBottom: "1px solid var(--border)" }}>Optional Settings</div>
        <div className="fg">
          <label className="fl">App URL — used in crew invite text messages</label>
          <input className="fi" value={f.appUrl} onChange={e => setF(p => ({ ...p, appUrl: e.target.value }))} placeholder="https://quiet-seahorse-2ba028.netlify.app" />
        </div>
        <div className="fg">
          <label className="fl">Google Translate API Key — auto-translates tasks to Spanish</label>
          <input className="fi" type="password" value={f.gtKey} onChange={e => setF(p => ({ ...p, gtKey: e.target.value }))} placeholder="AIzaSy... (optional)" />
          <p className="muted" style={{ fontSize: 11, marginTop: 4 }}>Without this, Spanish translations must be typed manually. Get free key at console.cloud.google.com → Translate API.</p>
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 9, background: "rgba(255,255,255,.04)", border: "1px solid var(--border)", borderRadius: 8, padding: "12px 14px", marginBottom: 14, cursor: "pointer" }}>
          <input type="checkbox" checked={f.crewPhotoSharing} onChange={e => setF(p => ({ ...p, crewPhotoSharing: e.target.checked }))} style={{ width: 17, height: 17 }} />
          <span style={{ fontSize: 13 }}>Let crew see each other's photos <span className="muted" style={{ fontSize: 11 }}>— off by default. Supervisors and admin always see every crew member's photos regardless of this setting; this only controls whether regular crew can see photos beyond their own.</span></span>
        </label>
        <button className="btn btn-p" onClick={save} style={{ minWidth: 140 }}>{saved ? <><Icon n="check" s={16} /> Saved!</> : "Save Settings"}</button>
      </div>
    </div>
  );
}

// ─── ADMIN HOURS ──────────────────────────────────────────────────────
function AdminHours({ jobs, users }) {
  const [checkins, setCheckins] = useState([]);
  const [loading, setLoading] = useState(true);
  const [dateRange, setDateRange] = useState(7); // days back
  const [refreshing, setRefreshing] = useState(false);

  const load = async () => {
    setRefreshing(true);
    try {
      const since = localDateOf(new Date(Date.now() - dateRange * 86400000).toISOString());
      const rows = await sbGet("field_checkins", `work_date=gte.${since}&order=work_date.desc,check_in.desc`);
      if (rows) setCheckins(rows.map(fromCheckin));
    } catch {}
    setLoading(false); setRefreshing(false);
  };

  useEffect(() => { load(); }, [dateRange]);

  const exportCSV = () => {
    const crewName = id => users.find(u => u.id === id)?.name || "Unknown";
    const jobName  = id => jobs.find(j => j.id === id)?.name  || id;
    const fmt = ts => ts ? new Date(ts).toLocaleString() : "";
    const rows = [["Date","Crew","Job","Clock In","Clock Out","Hours","Method","Auto Closed","Clock Out Entered Later"]];
    checkins.filter(c => c.checkOut && !c.autoClosed).forEach(c => {
      rows.push([c.date, crewName(c.crewId), jobName(c.jobId), fmt(c.checkIn), fmt(c.checkOut), (+(c.hours||0)).toFixed(2), c.method, c.autoClosed ? "Yes" : "No", c.enteredLate ? (c.enteredAt ? new Date(c.enteredAt).toLocaleString() : "Yes") : ""]);
    });
    const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g,'""')}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url;
    a.download = `timesheet-${new Date().toISOString().slice(0,10)}.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  const crewName = id => users.find(u => u.id === id)?.name || "Unknown";
  const jobName  = id => jobs.find(j => j.id === id)?.name  || id;
  const fmt = ts => ts ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—";
  const fmtFull = ts => ts ? new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

  // Summary: total hours per crew per job
  const summary = {};
  checkins.filter(c => c.checkOut && !c.autoClosed).forEach(c => {
    const key = `${c.crewId}|${c.jobId}`;
    if (!summary[key]) summary[key] = { crewId: c.crewId, jobId: c.jobId, hours: 0, days: new Set() };
    summary[key].hours += +(c.hours || 0);
    summary[key].days.add(c.date);
  });
  const summaryRows = Object.values(summary).sort((a, b) => b.hours - a.hours);
  const totalHours = summaryRows.reduce((s, r) => s + r.hours, 0);
  const openCount  = checkins.filter(c => !c.checkOut).length;

  const printHoursReport = () => {
    const rangeLabel = dateRange === 1 ? "Today" : `Last ${dateRange} Days`;
    const since = new Date(Date.now() - dateRange * 86400000).toLocaleDateString();
    const through = new Date().toLocaleDateString();
    const completedCheckins = checkins.filter(c => c.checkOut && !c.autoClosed);

    // Build per-crew summary for print
    const perCrew = {};
    completedCheckins.forEach(c => {
      if (!perCrew[c.crewId]) perCrew[c.crewId] = { name: crewName(c.crewId), hours: 0, days: new Set(), jobs: {} };
      perCrew[c.crewId].hours += +(c.hours || 0);
      perCrew[c.crewId].days.add(c.date);
      const jn = jobName(c.jobId);
      perCrew[c.crewId].jobs[jn] = (perCrew[c.crewId].jobs[jn] || 0) + +(c.hours || 0);
    });
    const crewRows = Object.values(perCrew).sort((a, b) => b.hours - a.hours);

    const summaryHtml = crewRows.map(r => `
      <tr>
        <td style="font-weight:600">${r.name}</td>
        <td style="color:#555">${Object.keys(r.jobs).join(", ")}</td>
        <td style="text-align:center">${r.days.size}</td>
        <td style="text-align:right;font-weight:bold;font-size:15px;color:#4a2c1a">${r.hours.toFixed(1)}</td>
      </tr>`).join("");

    const detailHtml = completedCheckins.map(c => `
      <tr>
        <td style="color:#555;white-space:nowrap">${c.date}</td>
        <td style="font-weight:600">${crewName(c.crewId)}</td>
        <td style="color:#555">${jobName(c.jobId)}</td>
        <td style="white-space:nowrap;color:#2563eb">${fmt(c.checkIn)}</td>
        <td style="white-space:nowrap">${fmt(c.checkOut)}</td>
        <td style="text-align:right;font-weight:bold;color:#7c3f1e">${(+(c.hours||0)).toFixed(1)}</td>
      </tr>`).join("");

    const w = window.open("", "_blank", "width=900,height=1100");
    w.document.write(`<!DOCTYPE html><html><head><title>GSM Hours Report — ${rangeLabel}</title>
<style>
@page{size:8.5in 11in;margin:.5in}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Georgia',serif;color:#1a1a1a;background:#fff;font-size:11px}
.hdr{display:flex;align-items:center;gap:16px;border-bottom:3px solid #7c3f1e;padding-bottom:12px;margin-bottom:16px}
.logo{width:56px;height:56px;object-fit:contain;border-radius:8px}
.co h1{font-size:19px;font-weight:bold;color:#4a2c1a}
.co p{font-size:9px;color:#777;margin-top:2px}
.co .dt{font-size:10px;font-weight:bold;color:#7c3f1e;text-transform:uppercase;letter-spacing:1.5px;margin-top:4px}
.period{background:#fdf8f3;border:1px solid #d4b896;border-radius:6px;padding:10px 14px;margin-bottom:14px;display:flex;gap:24px;align-items:center}
.period .lbl{font-size:8px;font-weight:bold;color:#7c3f1e;text-transform:uppercase;letter-spacing:1px;display:block;margin-bottom:2px}
.period .val{font-size:13px;font-weight:600}
.totbox{display:inline-block;background:#4a2c1a;color:#fff;padding:8px 18px;border-radius:6px;margin-left:auto}
.totbox .tl{font-size:8px;text-transform:uppercase;letter-spacing:1px;opacity:.75}
.totbox .tv{font-size:22px;font-weight:bold}
h2{font-size:11px;font-weight:bold;color:#7c3f1e;text-transform:uppercase;letter-spacing:1px;margin:14px 0 6px}
table{width:100%;border-collapse:collapse}
th{font-size:8px;font-weight:bold;color:#7c3f1e;text-transform:uppercase;letter-spacing:.5px;padding:5px 8px;border-bottom:2px solid #d4b896;text-align:left;background:#fdf8f3}
td{padding:5px 8px;border-bottom:1px solid #eee;font-size:10px}
tr:last-child td{border-bottom:none}
.foot{margin-top:14px;border-top:1px solid #ddd;padding-top:8px;font-size:8px;color:#aaa;text-align:center}
@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body>
<div class="hdr">
  <img class="logo" src="https://quiet-seahorse-2ba028.netlify.app/icon-admin.png" alt="GSM"/>
  <div class="co">
    <h1>G.S. MASTERS, INC.</h1>
    <p>Custom Home Builder &middot; 255 Grande View Pkwy, Maylene AL 35114 &middot; (205) 620-1698</p>
    <div class="dt">Weekly Hours Report</div>
  </div>
</div>
<div class="period">
  <div><span class="lbl">Period</span><span class="val">${rangeLabel}</span></div>
  <div><span class="lbl">From</span><span class="val">${since}</span></div>
  <div><span class="lbl">Through</span><span class="val">${through}</span></div>
  <div style="margin-left:auto">
    <div class="totbox"><div class="tl">Total Hours</div><div class="tv">${totalHours.toFixed(1)}</div></div>
  </div>
</div>

<h2>Summary by Crew Member</h2>
<table>
  <thead><tr><th>Name</th><th>Jobs</th><th style="text-align:center">Days</th><th style="text-align:right">Total Hrs</th></tr></thead>
  <tbody>${summaryHtml || "<tr><td colspan='4' style='color:#aaa;text-align:center;padding:12px'>No completed check-ins in this period.</td></tr>"}</tbody>
</table>

<h2 style="margin-top:18px">Detailed Check-in Log</h2>
<table>
  <thead><tr><th>Date</th><th>Crew</th><th>Job</th><th>Clock In</th><th>Clock Out</th><th style="text-align:right">Hours</th></tr></thead>
  <tbody>${detailHtml || "<tr><td colspan='6' style='color:#aaa;text-align:center;padding:12px'>No records.</td></tr>"}</tbody>
</table>

<div class="foot">Printed from GS Masters Field App &middot; ${new Date().toLocaleString()} &middot; ${completedCheckins.length} record${completedCheckins.length !== 1 ? "s" : ""}</div>
<script>window.onload=function(){window.print();window.onafterprint=function(){window.close();}}</script>
</body></html>`);
    w.document.close();
  };

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 20 }}>
        <h2 className="h2">Hours Tracking</h2>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <select className="fi" style={{ width: "auto", padding: "8px 12px" }} value={dateRange} onChange={e => setDateRange(+e.target.value)}>
            <option value={1}>Today</option>
            <option value={7}>Last 7 days</option>
            <option value={14}>Last 14 days</option>
            <option value={30}>Last 30 days</option>
          </select>
          <button className="btn btn-s btn-sm" onClick={load} disabled={refreshing}>{refreshing ? <span className="spin" /> : "↻ Refresh"}</button>
          <button className="btn btn-s btn-sm" onClick={exportCSV} title="Download timesheet CSV">⬇ CSV</button>
          <button className="btn btn-s btn-sm" onClick={printHoursReport} title="Print hours report"><Icon n="print" s={14} /> Print</button>
        </div>
      </div>

      {openCount > 0 && (
        <div style={{ padding: "10px 14px", background: "rgba(16,185,129,.12)", border: "1px solid rgba(16,185,129,.25)", borderRadius: 10, marginBottom: 16, fontSize: 13, color: "var(--green)", fontWeight: 600 }}>
          ● {openCount} worker{openCount !== 1 ? "s" : ""} currently clocked in
        </div>
      )}

      {/* Summary cards */}
      <div className="card" style={{ marginBottom: 20 }}>
        <div className="ct">Summary — {dateRange === 1 ? "Today" : `Last ${dateRange} days`} &nbsp;<span className="muted" style={{ fontWeight: 400, fontSize: 13 }}>({totalHours.toFixed(1)} total hrs)</span></div>
        {summaryRows.length === 0
          ? <div className="empty" style={{ padding: "20px 0" }}><p>No completed check-ins in this period.</p></div>
          : <div className="tbl-wrap"><table><thead><tr><th>Crew</th><th>Job</th><th>Days</th><th style={{ textAlign: "right" }}>Hours</th></tr></thead>
            <tbody>{summaryRows.map((r, i) => (
              <tr key={i}>
                <td data-l="Crew">{crewName(r.crewId)}</td>
                <td data-l="Job"><span className="tag-l" style={{ fontSize: 11 }}>{jobName(r.jobId)}</span></td>
                <td data-l="Days" className="muted">{r.days.size}</td>
                <td data-l="Hours" style={{ textAlign: "right", fontWeight: 700, color: "var(--accent)", fontFamily: "'Barlow Condensed'", fontSize: 16 }}>{r.hours.toFixed(1)}</td>
              </tr>
            ))}</tbody></table></div>
        }
      </div>

      {/* Raw log */}
      <div className="card">
        <div className="ct">Check-in Log</div>
        {loading ? <div style={{ padding: 20, textAlign: "center" }}><span className="spin" style={{ width: 24, height: 24, display: "inline-block" }} /></div>
          : checkins.length === 0 ? <div className="empty" style={{ padding: "20px 0" }}><p>No check-ins found.</p></div>
          : <div className="tbl-wrap"><table><thead><tr><th>Date</th><th>Crew</th><th>Job</th><th>In</th><th>Out</th><th style={{ textAlign: "right" }}>Hours</th></tr></thead>
            <tbody>{checkins.map(c => (
              <tr key={c.id}>
                <td data-l="Date" className="muted" style={{ whiteSpace: "nowrap" }}>{c.date}</td>
                <td data-l="Crew">{crewName(c.crewId)}</td>
                <td data-l="Job"><span className="tag-l" style={{ fontSize: 11 }}>{jobName(c.jobId)}</span></td>
                <td data-l="In" style={{ whiteSpace: "nowrap" }}>{fmt(c.checkIn)}</td>
                <td data-l="Out" style={{ whiteSpace: "nowrap", color: c.checkOut ? (c.autoClosed ? "var(--slate)" : "inherit") : "var(--green)", fontWeight: c.checkOut ? 400 : 700 }}>
                  {c.checkOut ? (c.autoClosed ? `${fmt(c.checkOut)} (auto)` : fmt(c.checkOut) + lateTag(c)) : "● On site"}
                </td>
                <td data-l="Hours" style={{ textAlign: "right", fontWeight: 700, color: c.autoClosed ? "var(--slate)" : (c.checkOut ? "var(--accent)" : "var(--green)"), fontFamily: "'Barlow Condensed'", fontSize: 15 }}>
                  {c.checkOut ? (c.autoClosed ? "—" : (+(c.hours||0)).toFixed(1)) : "..."}
                </td>
              </tr>
            ))}</tbody></table></div>
        }
      </div>
    </div>
  );
}

// ─── ADMIN QR CODES ───────────────────────────────────────────────────
function AdminQRCodes({ jobs }) {
  const activeJobs = jobs.filter(j => j.status === "active");
  const appUrl = window.location.origin + window.location.pathname.replace(/\/$/, "");
  const qrUrl = (jobId) => `https://api.qrserver.com/v1/create-qr-code/?data=${encodeURIComponent(`${appUrl}/?job=${jobId}&checkin=1`)}&size=160x160&margin=6`;
  const qrUrlLg = (jobId) => `https://api.qrserver.com/v1/create-qr-code/?data=${encodeURIComponent(`${appUrl}/?job=${jobId}&checkin=1`)}&size=300x300&margin=10`;
  // Fallback: if qrserver.com is down, show URL text
  const handleQRError = (e, url) => {
    const parent = e.target.parentNode;
    e.target.remove();
    const fb = document.createElement("div");
    fb.style.cssText = "padding:8px;background:#fff;border-radius:8px;font-size:9px;color:#333;word-break:break-all;border:1px solid #ccc;width:100px;";
    fb.textContent = url;
    parent.insertBefore(fb, parent.firstChild);
  };

  const printCard = (job) => {
    const jobUrl = `${appUrl}/?job=${job.id}&checkin=1`;
    const win = window.open("", "_blank");
    win.document.write(`<!DOCTYPE html><html><head><title>QR – ${job.name}</title>
<style>
  body{font-family:Georgia,serif;padding:48px;text-align:center;max-width:480px;margin:0 auto;}
  .co{font-size:13px;color:#888;letter-spacing:1px;text-transform:uppercase;margin-bottom:6px;}
  .job{font-size:30px;font-weight:700;margin:0 0 6px;}
  .addr{font-size:15px;color:#666;margin-bottom:28px;}
  img{border:1px solid #ddd;border-radius:8px;padding:8px;}
  .inst{font-size:17px;margin-top:20px;color:#333;}
  .inst-es{font-size:15px;color:#888;margin-top:4px;}
  .fallback-url{font-size:10px;color:#555;margin-top:12px;word-break:break-all;}
  @media print{button{display:none!important;}}
</style></head><body>
<div class="co">G.S. Masters, Inc.</div>
<div class="job">${job.name}</div>
<div class="addr">${job.address || ""}</div>
<img id="qr" src="${qrUrlLg(job.id)}" width="300" height="300"
  onerror="document.getElementById('qr').remove();document.getElementById('qr-fb').style.display='block'"/>
<div id="qr-fb" style="display:none;padding:16px;border:2px solid #ccc;border-radius:8px;display:none;">
  <div style="font-size:13px;color:#555;margin-bottom:8px;">QR code unavailable — scan this URL:</div>
  <div class="fallback-url">${jobUrl}</div>
</div>
<div class="inst">Scan to clock in</div>
<div class="inst-es">Escanea para registrar entrada</div>
</body></html>`);
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 600);
  };

  return (
    <div>
      <h2 className="h2" style={{ marginBottom: 6 }}>QR Codes</h2>
      <p className="muted" style={{ fontSize: 13, marginBottom: 8 }}>Print and post at each job site. Crew scans to clock in with GPS verification.</p>
      <div style={{ background: "rgba(245,158,11,.12)", border: "1px solid rgba(245,158,11,.4)", borderRadius: 10, padding: "10px 14px", fontSize: 13, color: "var(--accent)", marginBottom: 20 }}>
        ⚠️ Each code only stops working if its own job gets deleted and re-created (a brand-new job ID). A new code is only needed for a brand-new job -- your other printed codes are unaffected and don't need reprinting.
      </div>
      {activeJobs.length === 0
        ? <div className="empty"><p>No active jobs.</p></div>
        : <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {activeJobs.map(job => {
              const jobUrl = `${appUrl}/?job=${job.id}&checkin=1`;
              return (
                <div key={job.id} className="card" style={{ display: "flex", alignItems: "center", gap: 18 }}>
                  <img src={qrUrl(job.id)} alt={job.name} width={100} height={100}
                    style={{ borderRadius: 8, border: "1px solid var(--border)", background: "#fff", flexShrink: 0 }}
                    onError={e => handleQRError(e, jobUrl)} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 2 }}>{job.name}</div>
                    <div className="muted" style={{ fontSize: 12, marginBottom: 14 }}>{job.address || "No address set"}</div>
                    <button className="btn btn-s btn-sm" onClick={() => printCard(job)}>
                      Print QR Card
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
      }
    </div>
  );
}

// ─── ADMIN FIELD MODE ─────────────────────────────────────────────────
function AdminFieldMode({ jobs, tasks, setTasks, photos, setPhotos, receipts, setReceipts, logs, setLogs, users, settings, user }) {
  const today = localDate();
  const activeJobs = jobs.filter(j => j.status !== "closed");
  const [selJob, setSelJob] = useState("");
  const [mode, setMode] = useState("photo"); // 'photo' | 'receipt' | 'task' | 'log'

  // Photo state
  const [pendingPhoto, setPendingPhoto] = useState(null);
  const [photoNote, setPhotoNote] = useState("");
  const [photoType, setPhotoType] = useState("before");
  const [photoSaved, setPhotoSaved] = useState(0);
  const photoRef = useRef();

  // Receipt state
  const [rcForm, setRcForm] = useState({ store:"", amount:"", note:"", paidBy:"crew" });
  const [rcPhoto, setRcPhoto] = useState(null);
  const [rcBusy, setRcBusy] = useState(false);
  const [rcDest, setRcDest] = useState("job"); // "job" | "office" | "auto" | "custom"
  const [rcCustomCat, setRcCustomCat] = useState("");
  const [rcScanning, setRcScanning] = useState(false);
  const [rcScanMsg, setRcScanMsg] = useState("");
  const rcPhotoRef = useRef();

  // Task state
  const [taskTitle, setTaskTitle] = useState("");
  const [taskAssign, setTaskAssign] = useState([]);
  const [taskDue, setTaskDue] = useState("");
  const [taskRecurring, setTaskRecurring] = useState(false);
  const [taskPhoto, setTaskPhoto] = useState(null);
  const [taskPhotoNote, setTaskPhotoNote] = useState("");
  const [taskBusy, setTaskBusy] = useState(false);
  const taskPhotoRef = useRef();

  // Log state
  const [logText, setLogText] = useState("");
  const [logBusy, setLogBusy] = useState(false);

  const capturePhoto = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try { const { dataUrl, sizeKB } = await compressImage(file); setPendingPhoto({ dataUrl, sizeKB }); setPhotoNote(""); }
    catch { alert("Could not process image. Try again."); }
    e.target.value = "";
  };
  const savePhoto = async (done) => {
    if (!pendingPhoto || !selJob) return;
    const id = "p" + Date.now();
    let storagePath = null;
    try { storagePath = await uploadToStorage(pendingPhoto.dataUrl, `${user.id}/${id}.jpg`, selJob, "photo"); } catch {}
    const photo = { id, dataUrl: pendingPhoto.dataUrl, type: photoType, taskId: null, jobId: selJob, crewId: user.id, sizeKB: pendingPhoto.sizeKB, note: photoNote, date: new Date().toISOString() };
    setPhotos(p => [...p, photo]);
    const row = { id, data_url: storagePath ? mediaUrl(storagePath) : pendingPhoto.dataUrl, storage_path: storagePath, photo_type: photoType, task_id: null, job_id: selJob, crew_id: user.id, size_kb: pendingPhoto.sizeKB, note: photoNote || null };
    try { await sbPost("field_photos", row); } catch { enqueue({ table: "field_photos", payload: row }); }
    setPhotoSaved(n => n + 1); setPendingPhoto(null); setPhotoNote("");
    if (done) setPhotoSaved(0);
  };

  const RC_CAT_TO_DEST = { Office: "office", Auto: "auto", Tools: "tools", "Side Job": "side" };
  const captureRcPhoto = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try {
      const { dataUrl } = await compressImage(file, 1000, 0.6);
      setRcPhoto(dataUrl);
      setRcScanning(true); setRcScanMsg("");
      const scan = await scanReceiptPhoto(dataUrl);
      setRcScanning(false);
      if (scan.ok && scan.result) {
        const r = scan.result;
        setRcForm(p => ({ ...p, store: r.vendor || p.store, amount: r.amount ? cleanScanAmount(r.amount) : p.amount, note: r.note || p.note }));
        if (RC_CAT_TO_DEST[r.category]) setRcDest(RC_CAT_TO_DEST[r.category]);
        setRcScanMsg(`✓ AI filled ${r.vendor || "vendor"}${r.amount ? " · $" + Number(cleanScanAmount(r.amount)).toFixed(2) : ""} — review before saving`);
      } else { console.error("scan-receipt failed:", scan.error); setRcScanMsg(`AI read failed: ${scan.error || "unknown error"} — fill in manually`); }
    }
    catch { alert("Could not process image. Try again."); }
    e.target.value = "";
  };
  const saveReceipt = async () => {
    const usingJob = rcDest === "job";
    if ((usingJob && !selJob) || !rcForm.store || !rcForm.amount) return;
    if (rcDest === "custom" && !rcCustomCat.trim()) return;
    const category = rcDestCategory(rcDest, rcCustomCat);
    const jobIdVal = usingJob ? selJob : null;
    if (!confirmNotDuplicate(receipts, rcForm.store, rcForm.amount, "en")) return;
    setRcBusy(true);
    const id = "r" + Date.now();
    let storagePath = null;
    if (rcPhoto) { try { storagePath = await uploadToStorage(rcPhoto, `${user.id}/${id}.jpg`, jobIdVal, "receipt"); } catch {} }
    const receipt = { id, dataUrl: rcPhoto, taskId: null, jobId: jobIdVal, category, crewId: user.id, store: rcForm.store, amount: rcForm.amount, note: rcForm.note, paidBy: rcForm.paidBy, reimbursementStatus: rcForm.paidBy === "crew" ? "pending" : "na", createdAt: today };
    setReceipts(p => [...p, receipt]);
    const row = { id, data_url: storagePath ? mediaUrl(storagePath) : rcPhoto, storage_path: storagePath, task_id: null, job_id: jobIdVal, category, crew_id: user.id, store: rcForm.store, amount: parseFloat(rcForm.amount)||0, note: rcForm.note, paid_by: rcForm.paidBy, reimbursement_status: rcForm.paidBy==="crew"?"pending":"na", payment_method: rcForm.paidBy === "company" ? (rcForm.paymentMethod || null) : null };
    try { await sbPost("field_receipts", row); } catch { enqueue({ table: "field_receipts", payload: row }); }
    setRcForm({ store:"", amount:"", note:"", paidBy:"crew" }); setRcPhoto(null); setRcBusy(false); setRcDest("job"); setRcCustomCat(""); setRcScanMsg("");
    alert("Receipt saved!");
  };

  const captureTaskPhoto = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try { const { dataUrl, sizeKB } = await compressImage(file); setTaskPhoto({ dataUrl, sizeKB }); }
    catch { alert("Could not process image. Try again."); }
    e.target.value = "";
  };
  const saveTask = async () => {
    if (!selJob || !taskTitle.trim()) return;
    setTaskBusy(true);
    const id = "t" + Date.now();
    let esTitle = taskTitle;
    try { if (settings?.gtKey) esTitle = (await translateText(taskTitle, "es", settings.gtKey)) || taskTitle; } catch {}
    const task = { id, jobId: selJob, title: taskTitle, titleEs: esTitle, assignedTo: taskAssign, dueDate: taskDue, status: "pending", createdAt: today, priority: "normal", recurring: taskRecurring };
    setTasks(p => [...p, task]);
    const row = { id, job_id: selJob, title: taskTitle, title_es: esTitle, assigned_to: taskAssign, due_date: taskDue || null, status: "pending", priority: 3, recurring: taskRecurring };
    try { await sbPost("field_tasks", row); } catch { enqueue({ table: "field_tasks", payload: row }); }
    if (taskPhoto) {
      const pid = "p" + Date.now();
      let storagePath = null;
      try { storagePath = await uploadToStorage(taskPhoto.dataUrl, `${user.id}/${pid}.jpg`, selJob, "photo"); } catch {}
      const prow = { id: pid, data_url: storagePath ? mediaUrl(storagePath) : taskPhoto.dataUrl, storage_path: storagePath, photo_type: "before", task_id: id, job_id: selJob, crew_id: user.id, size_kb: taskPhoto.sizeKB, note: taskPhotoNote || null };
      setPhotos(p => [...p, { id: pid, dataUrl: taskPhoto.dataUrl, type:"before", taskId: id, jobId: selJob, crewId: user.id, note: taskPhotoNote, date: new Date().toISOString() }]);
      try { await sbPost("field_photos", prow); } catch { enqueue({ table: "field_photos", payload: prow }); }
    }
    setTaskTitle(""); setTaskAssign([]); setTaskDue(""); setTaskRecurring(false); setTaskPhoto(null); setTaskPhotoNote(""); setTaskBusy(false);
    alert("Task created!");
  };

  const saveLog = async () => {
    if (!selJob || !logText.trim()) return;
    setLogBusy(true);
    const id = "l" + Date.now();
    const row = { id, text_en: logText, text_es: logText, task_id: null, job_id: selJob, crew_id: user.id, log_date: today };
    setLogs(p => [...p, { id, en: logText, es: logText, taskId: null, jobId: selJob, crewId: user.id, date: today }]);
    try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
    setLogText(""); setLogBusy(false); alert("Note saved!");
  };

  const crew = users.filter(u => u.active && !u.archived).sort((a,b) => (a.role==="crew"?0:1)-(b.role==="crew"?0:1) || a.name.localeCompare(b.name));
  const MODES = [
    { k:"status",  label:"☑ Status",  desc:"Update task status" },
    { k:"photo",   label:"📷 Photo",  desc:"Take or upload a photo" },
    { k:"receipt", label:"🧾 Receipt",desc:"Log a purchase" },
    { k:"task",    label:"✅ Task",   desc:"Create a task" },
    { k:"log",     label:"📝 Note",   desc:"Write a site note" },
  ];

  return (
    <div style={{ maxWidth: 600 }}>
      <div className="flexb" style={{ marginBottom: 20 }}>
        <div>
          <h2 className="h2">📱 Field Mode</h2>
          <p className="muted" style={{ fontSize: 12 }}>Mobile-friendly. Log anything from a job site.</p>
        </div>
      </div>

      {/* Job selector — always visible */}
      <div className="card" style={{ marginBottom: 16, padding:"14px 16px" }}>
        <label className="fl" style={{ marginBottom:6 }}>Which job are you at?</label>
        <select className="fi" value={selJob} onChange={e => setSelJob(e.target.value)}>
          <option value="">Select a job...</option>
          {activeJobs.map(j => <option key={j.id} value={j.id}>{j.name} — {j.address}</option>)}
        </select>
      </div>

      {/* Mode picker */}
      <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr 1fr", gap:8, marginBottom:16 }}>
        {MODES.map(m => (
          <button key={m.k} onClick={() => setMode(m.k)}
            style={{ padding:"14px 12px", borderRadius:12, border:`2px solid ${mode===m.k?"var(--sky)":"var(--border)"}`,
              background: mode===m.k?"rgba(59,130,246,.12)":"rgba(0,0,0,.15)", cursor:"pointer", textAlign:"center",
              color: mode===m.k?"var(--sky2)":"var(--silver)", transition:".15s" }}>
            <div style={{ fontSize:20, marginBottom:4 }}>{m.label.split(" ")[0]}</div>
            <div style={{ fontFamily:"'Barlow Condensed'", fontWeight:700, fontSize:14 }}>{m.label.split(" ").slice(1).join(" ")}</div>
            <div style={{ fontSize:11, color:"var(--slate)", marginTop:2 }}>{m.desc}</div>
          </button>
        ))}
      </div>

      {!selJob && mode !== "receipt" && <div style={{ padding:"16px", background:"rgba(245,158,11,.08)", borderRadius:10, border:"1px solid rgba(245,158,11,.3)", fontSize:13, color:"var(--accent)", textAlign:"center" }}>Select a job above to continue</div>}

      {(selJob || mode === "receipt") && (
        <div className="card">

          {/* STATUS MODE */}
          {mode === "status" && (() => {
            const jobTasks = tasks.filter(t => t.jobId === selJob);
            const todayStr = localDate();
            const toggleDone = async (task) => {
              if (task.recurring) {
                // Recurring tasks: only toggle completed_at, never change status
                const doneToday = task.completedAt && localDateOf(task.completedAt) === todayStr;
                const nextAt = doneToday ? null : new Date().toISOString();
                setTasks(p => p.map(t => t.id === task.id ? { ...t, completedAt: nextAt } : t));
                if (!await saveTaskStatus(task.id, { completed_at: nextAt })) setTasks(p => p.map(t => t.id === task.id ? { ...t, completedAt: task.completedAt } : t));
                return;
              }
              const next = task.status === "done" ? "pending" : "done";
              const at = next === "done" ? new Date().toISOString() : null;
              setTasks(p => p.map(t => t.id === task.id ? { ...t, status: next, completedAt: at } : t));
              if (!await saveTaskStatus(task.id, { status: next, completed_at: at })) setTasks(p => p.map(t => t.id === task.id ? { ...t, status: task.status, completedAt: task.completedAt } : t));
            };
            return (
              <div>
                <div style={{ fontFamily:"'Barlow Condensed'", fontSize:16, fontWeight:700, marginBottom:12 }}>☑ Task Status</div>
                {jobTasks.length === 0
                  ? <div className="muted" style={{ fontSize:13 }}>No tasks for this job.</div>
                  : <div style={{ display:"flex", flexDirection:"column", gap:6 }}>
                      {jobTasks.map(task => {
                        const done = task.status === "done";
                        const assignees = (task.assignedTo || []).map(id => users.find(u => u.id === id)?.name?.split(" ")[0]).filter(Boolean).join(", ");
                        return (
                          <div key={task.id}
                            onClick={() => toggleDone(task)}
                            style={{ display:"flex", alignItems:"center", gap:12, padding:"12px 14px", borderRadius:10, cursor:"pointer",
                              background: done ? "rgba(16,185,129,.1)" : "rgba(255,255,255,.04)",
                              border: `1px solid ${done ? "rgba(16,185,129,.3)" : "var(--border)"}`, transition:".15s" }}>
                            <div style={{ width:26, height:26, borderRadius:6, flexShrink:0, border:`2px solid ${done?"var(--green)":"var(--slate)"}`,
                              background: done ? "var(--green)" : "transparent",
                              display:"flex", alignItems:"center", justifyContent:"center" }}>
                              {done && <Icon n="check" s={14} c="#fff" />}
                            </div>
                            <div style={{ flex:1, minWidth:0 }}>
                              <div style={{ fontSize:14, fontWeight:600, textDecoration: done ? "line-through" : "none", color: done ? "var(--slate)" : "var(--white)", lineHeight:1.3 }}>{task.title}</div>
                              {assignees && <div style={{ fontSize:11, color:"var(--slate)", marginTop:2 }}>{assignees}</div>}
                            </div>
                            <div style={{ fontSize:11, fontWeight:700, color: done ? "var(--green)" : "var(--slate)", fontFamily:"'Barlow Condensed'", flexShrink:0 }}>
                              {done ? "DONE" : "PENDING"}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                }
              </div>
            );
          })()}

          {/* PHOTO MODE */}
          {mode === "photo" && (
            <div>
              <div style={{ fontFamily:"'Barlow Condensed'", fontSize:16, fontWeight:700, marginBottom:12 }}>📷 Take a Photo</div>
              {photoSaved > 0 && <div style={{ marginBottom:10, padding:"6px 12px", background:"rgba(16,185,129,.12)", borderRadius:8, fontSize:12, color:"var(--green)", fontWeight:600 }}>✓ {photoSaved} photo(s) saved — take another or switch modes</div>}
              <input ref={photoRef} type="file" accept="image/*" style={{ display:"none" }} onChange={capturePhoto} />

              {!pendingPhoto ? (
                <>
                  <div style={{ display:"flex", gap:6, marginBottom:12 }}>
                    {["before","after","concern"].map(k => (
                      <button key={k} onClick={() => setPhotoType(k)}
                        style={{ flex:1, padding:"8px", borderRadius:8, border:`1px solid ${photoType===k?k==="before"?"var(--orange)":k==="after"?"var(--green)":"var(--red)":"transparent"}`,
                          background: photoType===k?`rgba(${k==="before"?"249,115,22":k==="after"?"16,185,129":"239,68,68"},.18)`:"rgba(255,255,255,.06)",
                          color: photoType===k?k==="before"?"var(--orange)":k==="after"?"var(--green)":"var(--red)":"var(--silver)",
                          fontSize:12, fontWeight:700, cursor:"pointer", textTransform:"capitalize" }}>
                        {k}
                      </button>
                    ))}
                  </div>
                  <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:10 }}>
                    <button className="btn btn-p" style={{ justifyContent:"center", padding:"16px", fontSize:15 }}
                      onClick={() => { photoRef.current?.setAttribute("capture","environment"); photoRef.current?.click(); }}>
                      <Icon n="camera" s={20}/><span style={{ display:"block", fontSize:11, marginTop:4 }}>Open Camera</span>
                    </button>
                    <button className="btn btn-s" style={{ justifyContent:"center", padding:"16px", fontSize:15 }}
                      onClick={() => openGallery(capturePhoto)}>
                      <Icon n="photo" s={20}/><span style={{ display:"block", fontSize:11, marginTop:4 }}>From Library</span>
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div style={{ display:"flex", gap:12, marginBottom:12, alignItems:"flex-start" }}>
                    <img src={pendingPhoto.dataUrl} alt="preview" style={{ width:90, height:90, objectFit:"cover", borderRadius:10, flexShrink:0, border:"2px solid var(--orange)" }} />
                    <div style={{ flex:1 }}>
                      <label className="fl" style={{ marginBottom:4 }}>What does this photo show?</label>
                      <textarea className="fi" rows={3} value={photoNote} onChange={e => setPhotoNote(e.target.value)} autoFocus
                        placeholder="e.g. Progress on north wall, crack in foundation..." style={{ resize:"none" }} />
                    </div>
                  </div>
                  <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:8 }}>
                    <button className="btn btn-p" style={{ justifyContent:"center" }} onClick={() => savePhoto(false)}>💾 Save + Take Another</button>
                    <button className="btn btn-g" style={{ justifyContent:"center" }} onClick={() => savePhoto(true)}>✓ Save & Done</button>
                  </div>
                  <button onClick={() => setPendingPhoto(null)} style={{ marginTop:8, background:"none", border:"none", color:"var(--slate)", cursor:"pointer", fontSize:12, textDecoration:"underline" }}>✕ Discard</button>
                </>
              )}
            </div>
          )}

          {/* RECEIPT MODE */}
          {mode === "receipt" && (
            <div>
              <div style={{ fontFamily:"'Barlow Condensed'", fontSize:16, fontWeight:700, marginBottom:12 }}>🧾 Log a Receipt</div>
              <div style={{ display:"flex", gap:8, marginBottom:8, alignItems:"center" }}>
                {rcPhoto && <img src={rcPhoto} alt="rcpt" style={{ width:48, height:48, objectFit:"cover", borderRadius:6, border:"2px solid var(--green)" }} />}
                <button className="btn btn-s btn-sm" onClick={()=>{rcPhotoRef.current?.setAttribute("capture","environment");rcPhotoRef.current?.click();}}>
                  <Icon n="camera" s={14}/> {rcPhoto ? "Retake Receipt Photo" : "Snap Receipt Photo"}
                </button>
              </div>
              {(rcScanning || rcScanMsg) && <div style={{ marginBottom:12, fontSize:12, display:"flex", alignItems:"center", gap:8,
                color: rcScanning ? "var(--sky2)" : rcScanMsg.startsWith("✓") ? "var(--green)" : "var(--orange)" }}>
                {rcScanning ? <><span className="spin" /> Reading receipt…</> : rcScanMsg}
              </div>}

              <input ref={rcPhotoRef} type="file" accept="image/*" style={{ display:"none" }} onChange={captureRcPhoto} />
              <div className="fg">
                <label className="fl">Charge this to</label>
                <div style={{ display:"flex", gap:6, flexWrap:"wrap", marginBottom: rcDest==="custom" ? 8 : 12 }}>
                  {[["job","🏗 Job"],...RC_OVERHEAD.map(([k,label])=>[k,label]),["custom","📌 Custom"]].map(([k,label]) => (
                    <button key={k} className={`btn btn-sm ${rcDest===k?"btn-a":"btn-s"}`} onClick={()=>setRcDest(k)}>{label}</button>
                  ))}
                </div>
                {rcDest === "job" && !selJob && <div style={{ fontSize:12, color:"var(--accent)", marginBottom:12 }}>Select a job above to charge this receipt to a job.</div>}
                {rcDest === "custom" && (
                  <input className="fi" value={rcCustomCat} onChange={e=>setRcCustomCat(e.target.value)} placeholder="e.g. Marketing, Legal, Storage Unit" style={{ marginBottom:12 }} />
                )}
              </div>
              <div className="grid2" style={{ marginBottom:10 }}>
                <div><label className="fl">Vendor / Store</label>
                  <input className="fi" value={rcForm.store} onChange={e => setRcForm(p=>({...p,store:e.target.value}))} placeholder="Home Depot" /></div>
                <div><label className="fl">Amount ($)</label>
                  <input className="fi" type="number" value={rcForm.amount} onChange={e => setRcForm(p=>({...p,amount:e.target.value}))} placeholder="0.00" /></div>
              </div>
              <div className="fg"><label className="fl">What was purchased</label>
                <input className="fi" value={rcForm.note} onChange={e => setRcForm(p=>({...p,note:e.target.value}))} placeholder="Lumber, screws, paint..." /></div>
              <div style={{ display:"flex", gap:8, marginBottom:12 }}>
                <button className={`btn btn-sm ${rcForm.paidBy==="crew"?"btn-a":"btn-s"}`} onClick={()=>setRcForm(p=>({...p,paidBy:"crew"}))}>I Paid — Need Reimbursement</button>
                <button className={`btn btn-sm ${rcForm.paidBy==="company"?"btn-p":"btn-s"}`} onClick={()=>setRcForm(p=>({...p,paidBy:"company"}))}>Company Card</button>
              </div>
              {rcForm.paidBy === "company" && <CardField value={rcForm.paymentMethod} onChange={v => setRcForm(p => ({ ...p, paymentMethod: v }))} receipts={receipts} lang="en" compact />}
              <button className="btn btn-p btn-full" disabled={rcBusy||!rcForm.store||!rcForm.amount||(rcDest==="job"&&!selJob)||(rcDest==="custom"&&!rcCustomCat.trim())} onClick={saveReceipt} style={{ justifyContent:"center" }}>
                {rcBusy?<span className="spin"/>:"Save Receipt"}
              </button>
            </div>
          )}

          {/* TASK MODE */}
          {mode === "task" && (
            <div>
              <div style={{ fontFamily:"'Barlow Condensed'", fontSize:16, fontWeight:700, marginBottom:12 }}>✅ Create a Task</div>
              <input ref={taskPhotoRef} type="file" accept="image/*" style={{ display:"none" }} onChange={captureTaskPhoto} />
              <div className="fg"><label className="fl">Task Description</label>
                <input className="fi" value={taskTitle} onChange={e => setTaskTitle(e.target.value)} placeholder="What needs to be done..." /></div>
              <div className="fg">
                <label className="fl">Assign To</label>
                <div style={{ background:"rgba(0,0,0,.15)", borderRadius:10, padding:"6px 4px", border:"1px solid var(--border)" }}>
                  {crew.map(u => (
                    <label key={u.id} style={{ display:"flex", alignItems:"center", gap:10, padding:"7px 10px", cursor:"pointer", borderRadius:8,
                      background: taskAssign.includes(u.id)?"rgba(59,130,246,.1)":"transparent" }}>
                      <input type="checkbox" checked={taskAssign.includes(u.id)}
                        onChange={() => setTaskAssign(p => p.includes(u.id)?p.filter(x=>x!==u.id):[...p,u.id])}
                        style={{ accentColor:"var(--sky)", width:16, height:16 }} />
                      <span style={{ fontSize:14 }}>{u.name}</span>
                    </label>
                  ))}
                </div>
              </div>
              <div className="fg"><label className="fl">Due Date (optional)</label>
                <input className="fi" type="date" value={taskDue} onChange={e => setTaskDue(e.target.value)} /></div>

              <div className="fg">
                <button type="button" onClick={() => setTaskRecurring(r => !r)}
                  style={{ width:"100%", padding:"11px", borderRadius:10, cursor:"pointer", fontFamily:"'Barlow Condensed'", fontWeight:700, fontSize:15,
                    border:`1px solid ${taskRecurring?"var(--accent)":"var(--border)"}`,
                    background: taskRecurring?"rgba(245,158,11,.15)":"rgba(255,255,255,.04)",
                    color: taskRecurring?"var(--accent)":"var(--silver)" }}>
                  🔁 {taskRecurring ? "Recurring — crew checks daily" : "One-Time Task"}
                </button>
              </div>

              {/* Optional photo */}
              <div style={{ borderTop:"1px solid var(--border)", paddingTop:12, marginBottom:14 }}>
                <label className="fl" style={{ marginBottom:8 }}>📷 Attach a Photo (optional)</label>
                {!taskPhoto
                  ? <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:8 }}>
                      <button className="btn btn-s btn-sm" style={{ justifyContent:"center" }} onClick={()=>{taskPhotoRef.current?.setAttribute("capture","environment");taskPhotoRef.current?.click();}}>
                        <Icon n="camera" s={14}/> Camera
                      </button>
                      <button className="btn btn-s btn-sm" style={{ justifyContent:"center" }} onClick={() => openGallery(captureTaskPhoto)}>
                        <Icon n="photo" s={14}/> Library
                      </button>
                    </div>
                  : <div style={{ display:"flex", gap:10, alignItems:"flex-start" }}>
                      <img src={taskPhoto.dataUrl} alt="preview" style={{ width:64, height:64, objectFit:"cover", borderRadius:8, border:"2px solid var(--orange)", flexShrink:0 }} />
                      <div style={{ flex:1 }}>
                        <input className="fi" value={taskPhotoNote} onChange={e => setTaskPhotoNote(e.target.value)} placeholder="Describe the photo..." style={{ marginBottom:6 }} />
                        <button onClick={() => setTaskPhoto(null)} style={{ background:"none", border:"none", color:"var(--red)", cursor:"pointer", fontSize:12 }}>✕ Remove</button>
                      </div>
                    </div>
                }
              </div>
              <button className="btn btn-p btn-full" disabled={taskBusy||!taskTitle.trim()} onClick={saveTask} style={{ justifyContent:"center" }}>
                {taskBusy?<span className="spin"/>:"Create Task"}
              </button>
            </div>
          )}

          {/* LOG / NOTE MODE */}
          {mode === "log" && (
            <div>
              <div style={{ fontFamily:"'Barlow Condensed'", fontSize:16, fontWeight:700, marginBottom:12 }}>📝 Site Note</div>
              <div className="fg"><label className="fl">What's happening at the job?</label>
                <textarea className="fi" rows={5} value={logText} onChange={e => setLogText(e.target.value)}
                  placeholder="Describe what you're seeing, progress made, issues, decisions made on site..." /></div>
              <button className="btn btn-p btn-full" disabled={logBusy||!logText.trim()} onClick={saveLog} style={{ justifyContent:"center" }}>
                {logBusy?<span className="spin"/>:"Save Note"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── ADMIN LIVE ACTIVITY ──────────────────────────────────────────────
function AdminActivity({ jobs, tasks, users, logs: initLogs, photos: initPhotos, receipts: initReceipts, setTasks, setLogs, setPhotos, setReceipts }) {
  const [localLogs,     setLocalLogs]     = useState(initLogs);
  const [localPhotos,   setLocalPhotos]   = useState(initPhotos);
  const [localReceipts, setLocalReceipts] = useState(initReceipts);
  const [localTasks, setLocalTasks]    = useState(tasks);
  const [checkins,   setCheckins]      = useState([]);
  const [refreshing, setRefreshing]    = useState(false);
  const [lastAt,     setLastAt]        = useState(new Date());

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const today = localDate();
      const [dbTasks, dbLogs, dbPhotos, dbReceipts, dbCheckins] = await Promise.all([
        sbGet("field_tasks",    "order=created_at"),
        sbGet("field_logs",     "order=created_at.desc"),
        sbGet("field_photos",   "order=created_at.desc"),
        sbGet("field_receipts", "order=created_at.desc"),
        sbGet("field_checkins", `work_date=gte.${today}&order=check_in.desc`),
      ]);
      if (dbTasks)    { setLocalTasks(dbTasks.map(fromTask));         setTasks(dbTasks.map(fromTask)); }
      if (dbLogs)     { setLocalLogs(dbLogs.map(fromLog));            setLogs(dbLogs.map(fromLog)); }
      if (dbPhotos)   { const _ph = dbPhotos.map(fromPhoto); setLocalPhotos(_ph); setPhotos(_ph); upgradeRowsSigned(_ph, setLocalPhotos); upgradeRowsSigned(_ph, setPhotos); }
      if (dbReceipts) { const _rc = dbReceipts.map(fromReceipt); setLocalReceipts(_rc); setReceipts(_rc); upgradeRowsSigned(_rc, setLocalReceipts); upgradeRowsSigned(_rc, setReceipts); }
      if (dbCheckins) setCheckins(dbCheckins.map(fromCheckin));
      setLastAt(new Date());
    } catch {}
    setRefreshing(false);
  }, [setTasks, setLogs, setPhotos, setReceipts]);

  useEffect(() => {
    refresh();
    const iv = setInterval(refresh, 900000); // 15 min — Live Activity; hit ↻ Refresh for instant update
    return () => clearInterval(iv);
  }, [refresh]);

  const activeJobs  = jobs.filter(j => j.status !== "closed");
  const typeColor   = k => ({ before:"var(--orange)", after:"var(--green)", concern:"var(--red)", progress:"var(--sky2)" })[k] || "var(--sky2)";
  const typeLabel   = k => ({ before:"Before", after:"After", concern:"Concern", progress:"Progress" })[k] || k;
  const crewName    = id => users.find(u => u.id === id)?.name || "Crew";
  const jobName     = id => jobs.find(j => j.id === id)?.name  || id;
  const fmt         = ts => ts ? new Date(ts).toLocaleTimeString([], { hour:"2-digit", minute:"2-digit" }) : "—";
  const elapsed     = ts => { const m = Math.round((Date.now() - new Date(ts)) / 60000); return m < 60 ? `${m}m` : `${(m/60).toFixed(1)}h`; };

  // Who is on site RIGHT NOW (open check-ins = no checkout)
  // Only today's: an old check-in someone never closed is a missed checkout, not "on site now".
  const onSiteNow = checkins.filter(c => !c.checkOut && (!c.date || c.date === localDate()));

  const jobActivity = (job) => {
    const items = [];
    localLogs.filter(l => l.jobId === job.id).forEach(l =>
      items.push({ ts: l.date, type: "log", data: l }));
    localPhotos.filter(p => p.jobId === job.id).forEach(p =>
      items.push({ ts: (p.date || "").slice(0,10), type: "photo", data: p }));
    localReceipts.filter(r => r.jobId === job.id).forEach(r =>
      items.push({ ts: r.createdAt, type: "receipt", data: r }));
    checkins.filter(c => c.jobId === job.id).forEach(c =>
      items.push({ ts: (c.checkIn || "").slice(0,10), type: "checkin", data: c }));
    return items.sort((a, b) => b.ts.localeCompare(a.ts));
  };

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 20 }}>
        <h2 className="h2">Live Activity</h2>
        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
          <span style={{ fontSize: 11, color: "var(--slate)" }}>Updated {lastAt.toLocaleTimeString()}</span>
          <button className="btn btn-s btn-sm" onClick={refresh} disabled={refreshing}>
            {refreshing ? <span className="spin" /> : "↻ Refresh"}
          </button>
          <span style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "var(--green)", fontWeight: 600 }}>
            <span style={{ width: 7, height: 7, borderRadius: "50%", background: "var(--green)", animation: "pulse 2s infinite", display: "inline-block" }} /> Auto-refresh 15min
          </span>
        </div>
      </div>

      {/* ── WHO'S ON SITE NOW ── */}
      <div className="card" style={{ marginBottom: 22, borderLeft: "4px solid var(--green)" }}>
        <div style={{ fontFamily:"'Barlow Condensed'", fontSize:16, fontWeight:800, color:"var(--green)", letterSpacing:1, marginBottom:12 }}>
          🟢 WHO'S ON SITE RIGHT NOW
        </div>
        {onSiteNow.length === 0
          ? <div className="muted" style={{ fontSize:13 }}>No crew currently checked in.</div>
          : <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
              {onSiteNow.map(c => (
                <div key={c.id} style={{ display:"flex", alignItems:"center", gap:12, padding:"10px 14px", background:"rgba(16,185,129,.08)", borderRadius:10, border:"1px solid rgba(16,185,129,.25)" }}>
                  <div style={{ width:40, height:40, borderRadius:"50%", background:"linear-gradient(135deg,#059669,var(--green))", display:"flex", alignItems:"center", justifyContent:"center", fontFamily:"'Barlow Condensed'", fontWeight:800, fontSize:18, flexShrink:0 }}>
                    {crewName(c.crewId)[0]}
                  </div>
                  <div style={{ flex:1 }}>
                    <div style={{ fontWeight:700, fontSize:15 }}>{crewName(c.crewId)}</div>
                    <div style={{ fontSize:12, color:"var(--silver)" }}>{jobName(c.jobId)}</div>
                  </div>
                  <div style={{ textAlign:"right", flexShrink:0 }}>
                    <div style={{ fontSize:13, fontWeight:700, color:"var(--green)" }}>● On Site</div>
                    <div style={{ fontSize:11, color:"var(--slate)" }}>Checked in {fmt(c.checkIn)} · {elapsed(c.checkIn)} ago</div>
                  </div>
                </div>
              ))}
            </div>
        }
      </div>

      {activeJobs.map(job => {
        const activity = jobActivity(job);
        const jt = localTasks.filter(t => t.jobId === job.id);
        const done = jt.filter(t => t.status === "done").length;
        const pct = jt.length ? Math.round(done / jt.length * 100) : 0;
        return (
          <div key={job.id} className="card" style={{ marginBottom: 20 }}>
            <div className="flexb" style={{ marginBottom: 10 }}>
              <div>
                <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 20, fontWeight: 800 }}>{job.name}</div>
                <div className="muted" style={{ fontSize: 12 }}>{job.address}</div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={{ fontFamily: "'Barlow Condensed'", fontWeight: 700, color: pct === 100 ? "var(--green)" : "var(--sky2)" }}>{done}/{jt.length} tasks · {pct}%</div>
                <div className="bar" style={{ width: 120, marginTop: 4 }}><div className="bar-f" style={{ width: pct+"%", background: pct===100?"linear-gradient(90deg,#059669,var(--green))":"linear-gradient(90deg,var(--sky-dim),var(--sky))" }} /></div>
              </div>
            </div>

            {/* Task completion grid */}
            {jt.length > 0 && (
              <div style={{ marginBottom: 14, padding: "10px 12px", background: "rgba(0,0,0,.2)", borderRadius: 10 }}>
                {jt.map(task => (
                  <div key={task.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", borderBottom: "1px solid rgba(255,255,255,.03)" }}>
                    <span style={{ fontSize: 14 }}>{task.status === "done" ? "✅" : "⬜"}</span>
                    <span style={{ flex: 1, fontSize: 13, textDecoration: task.status === "done" ? "line-through" : "none", opacity: task.status === "done" ? .6 : 1 }}>{task.title}</span>
                    <span style={{ fontSize: 11, color: "var(--silver)" }}>{(task.assignedTo||[]).map(id=>users.find(u=>u.id===id)?.name?.split(" ")[0]).filter(Boolean).join(", ")}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Activity timeline */}
            {activity.length === 0
              ? <div className="empty" style={{ padding: "16px 0" }}><p style={{ fontSize: 13 }}>No activity yet for this job.</p></div>
              : activity.map((item, i) => {
                if (item.type === "log") {
                  const l = item.data;
                  const isCompletion = l.en?.startsWith("Completed:");
                  const isWorkedOn = l.en?.startsWith("Worked on:");
                  return (
                    <div key={i} style={{ display: "flex", gap: 10, padding: "8px 0", borderBottom: "1px solid rgba(255,255,255,.04)" }}>
                      <span style={{ fontSize: 16, flexShrink: 0 }}>{isCompletion ? "✅" : isWorkedOn ? "🔧" : "📝"}</span>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: 13, fontWeight: 600, color: isCompletion ? "var(--green)" : isWorkedOn ? "var(--orange)" : "var(--white)" }}>{l.en}</div>
                        {l.es && l.es !== l.en && <div style={{ fontSize: 12, color: "var(--sky2)", fontStyle: "italic" }}>{l.es}</div>}
                        <div style={{ fontSize: 11, color: "var(--slate)", marginTop: 2 }}>{crewName(l.crewId)} · {l.date}{l.weather ? ` · ${l.weather}` : ""}</div>
                      </div>
                    </div>
                  );
                }
                if (item.type === "photo") {
                  const p = item.data;
                  return (
                    <div key={i} style={{ display: "flex", gap: 10, padding: "8px 0", borderBottom: "1px solid rgba(255,255,255,.04)", alignItems: "center" }}>
                      <span style={{ fontSize: 16, flexShrink: 0 }}>📷</span>
                      {p.dataUrl && <img src={p.dataUrl} alt={p.type} style={{ width: 48, height: 48, objectFit: "cover", borderRadius: 6, border: `2px solid ${typeColor(p.type)}`, flexShrink: 0 }} />}
                      <div>
                        <span style={{ fontSize: 12, fontWeight: 700, color: typeColor(p.type), textTransform: "uppercase", letterSpacing: 1 }}>{typeLabel(p.type)} Photo</span>
                        <div style={{ fontSize: 11, color: "var(--slate)", marginTop: 2 }}>{crewName(p.crewId)} · {(p.date||"").slice(0,10)}</div>
                      </div>
                    </div>
                  );
                }
                if (item.type === "receipt") {
                  const r = item.data;
                  return (
                    <div key={i} style={{ display: "flex", gap: 10, padding: "8px 0", borderBottom: "1px solid rgba(255,255,255,.04)", alignItems: "center" }}>
                      <span style={{ fontSize: 16, flexShrink: 0 }}>🧾</span>
                      {r.dataUrl && <img src={r.dataUrl} alt="receipt" style={{ width: 40, height: 40, objectFit: "cover", borderRadius: 6, flexShrink: 0 }} />}
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: 13, fontWeight: 600 }}>{r.store} <span style={{ color: "var(--accent)", fontFamily: "'Barlow Condensed'", fontSize: 16 }}>${(+r.amount).toFixed(2)}</span></div>
                        {r.note && <div style={{ fontSize: 12, color: "var(--silver)" }}>{r.note}</div>}
                        <div style={{ fontSize: 11, color: "var(--slate)", marginTop: 2 }}>{crewName(r.crewId)} · {r.createdAt}
                          {r.paidBy === "crew" && <span style={{ marginLeft: 8, color: r.reimbursementStatus === "paid" ? "var(--green)" : "var(--orange)", fontWeight: 700 }}>
                            {r.reimbursementStatus === "paid" ? "✓ Reimbursed" : "⚠ Needs Reimbursement"}
                          </span>}
                        </div>
                      </div>
                    </div>
                  );
                }
                if (item.type === "checkin") {
                  const c = item.data;
                  const isOpen = !c.checkOut;
                  return (
                    <div key={i} style={{ display: "flex", gap: 10, padding: "8px 0", borderBottom: "1px solid rgba(255,255,255,.04)", alignItems: "center" }}>
                      <span style={{ fontSize: 16, flexShrink: 0 }}>{isOpen ? "🟢" : "🔵"}</span>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: 13, fontWeight: 600, color: isOpen ? "var(--green)" : "var(--sky2)" }}>
                          {isOpen ? "Checked In — On Site Now" : "Checked Out"}
                        </div>
                        <div style={{ fontSize: 11, color: "var(--slate)", marginTop: 2 }}>
                          {crewName(c.crewId)} · In: {fmt(c.checkIn)}{c.checkOut ? ` · Out: ${fmt(c.checkOut)} · ${c.hours?.toFixed(1) || "?"}h` : ` · ${elapsed(c.checkIn)} on site`}
                        </div>
                      </div>
                      {isOpen && <span style={{ fontSize: 11, padding:"2px 8px", borderRadius:20, background:"rgba(16,185,129,.15)", color:"var(--green)", fontWeight:700 }}>● LIVE</span>}
                    </div>
                  );
                }
                return null;
              })
            }
          </div>
        );
      })}
    </div>
  );
}

// ─── DISPATCH CREW ROW (sub-component avoids hooks-in-map) ────────────
// Parse a custom stop — stored as JSON {label,address} or legacy plain string
function parseStop(s) {
  try { const p = JSON.parse(s); return { label: p.label || s, address: p.address || "" }; }
  catch { return { label: s, address: "" }; }
}

function DispatchCrewRow({ member, date, activeJobs, allJobs, dispatch: d, toggleJob, addStop, removeStop, clearAll, onNotify, notified, checkins, onRepeat }) {
  const todayStr = localDate();
  const hasStops = d.jobIds.length + d.customStops.length > 0;
  // Did they actually go where they were sent? (check-ins for this date)
  const offPlan = (checkins || []).filter(c => d.jobIds.length && !d.jobIds.includes(c.job_id));
  const [stopLabel, setStopLabel] = useState("");
  const [stopAddress, setStopAddress] = useState("");
  return (
    <div className="card" style={{ marginBottom: 18, borderLeft: d.jobIds.length > 0 ? "4px solid var(--accent)" : "4px solid var(--steel3)" }}>
      <div className="flexb" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{ width: 42, height: 42, borderRadius: "50%", background: "linear-gradient(135deg,var(--sky-dim),var(--sky))", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "'Barlow Condensed'", fontWeight: 800, fontSize: 17 }}>{initials(member.name)}</div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 16 }}>{member.name}</div>
            {d.jobIds.length > 0
              ? <div style={{ fontSize: 11, color: "var(--accent)", fontWeight: 700 }}>📍 {d.jobIds.length} location{d.jobIds.length !== 1 ? "s" : ""} assigned</div>
              : <div style={{ fontSize: 11, color: "var(--slate)" }}>No dispatch for this day</div>}
            {hasStops && (
              <div style={{ fontSize: 11, marginTop: 2, fontWeight: 700, color: d.ackStatus ? "var(--green)" : "var(--slate)" }}>
                {d.ackStatus === "on_my_way" ? `🚚 On the way · ${fmtClock(d.ackAt)}` : d.ackStatus === "seen" ? `👍 Seen · ${fmtClock(d.ackAt)}` : "⏳ Not confirmed yet"}
              </div>
            )}
          </div>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {d.jobIds.length > 0 && (
            <button className="btn btn-sm" onClick={onNotify}
              style={{ background: notified ? "rgba(16,185,129,.2)" : "rgba(59,130,246,.15)", color: notified ? "var(--green)" : "var(--sky2)", border: `1px solid ${notified ? "rgba(16,185,129,.4)" : "rgba(59,130,246,.35)"}`, fontWeight: 700, fontSize: 12 }}>
              {notified ? "✓ Sent!" : "📣 Notify"}
            </button>
          )}
          {hasStops && (
            <button className="btn btn-s btn-sm" title="Repeat this dispatch on the same weekday for the next few weeks" onClick={onRepeat}>🔁 Repeat</button>
          )}
          {d.jobIds.length > 0 && (
            <button className="btn btn-s btn-sm" style={{ color: "var(--red)" }} onClick={() => clearAll(member.id)}>✕ Clear</button>
          )}
        </div>
      </div>

      <div style={{ marginBottom: 12 }}>
        <div className="fl" style={{ marginBottom: 8 }}>Job Sites (select up to 3)</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {activeJobs.map(job => {
            const on = d.jobIds.includes(job.id);
            return (
              <label key={job.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", borderRadius: 10, cursor: "pointer",
                border: `1px solid ${on ? "rgba(245,158,11,.5)" : "var(--border)"}`,
                background: on ? "rgba(245,158,11,.08)" : "rgba(0,0,0,.12)", transition: ".15s" }}>
                <input type="checkbox" checked={on} onChange={() => toggleJob(member.id, job.id)}
                  style={{ accentColor: "var(--accent)", width: 16, height: 16 }} disabled={!on && d.jobIds.length >= 3} />
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{job.name}</div>
                  {job.address && <div style={{ fontSize: 11, color: "var(--silver)" }}>{job.address}</div>}
                  {on && date <= todayStr && (() => {
                    const ci = (checkins || []).find(c => c.job_id === job.id);
                    return ci
                      ? <div style={{ fontSize: 11, color: "var(--green)", fontWeight: 700, marginTop: 2 }}>✓ Checked in {fmtClock(ci.check_in)}</div>
                      : <div style={{ fontSize: 11, color: "var(--orange)", fontWeight: 700, marginTop: 2 }}>✗ Not checked in{date === todayStr ? " yet" : ""}</div>;
                  })()}
                </div>
                {on && <span style={{ fontSize: 12, color: "var(--accent)", fontWeight: 700 }}>✓</span>}
              </label>
            );
          })}
        </div>
        {d.jobIds.length >= 3 && <p style={{ fontSize: 11, color: "var(--orange)", marginTop: 6 }}>Max 3 locations selected</p>}
        {offPlan.length > 0 && (
          <p style={{ fontSize: 11, color: "var(--orange)", marginTop: 6, fontWeight: 700 }}>
            ⚠ Also checked in somewhere not dispatched: {[...new Set(offPlan.map(c => (allJobs || activeJobs).find(j => j.id === c.job_id)?.name || c.job_id))].join(", ")}
          </p>
        )}
      </div>

      <div>
        <div className="fl" style={{ marginBottom: 8 }}>Custom Stops — with navigation address</div>
        {d.customStops.map((s, i) => {
          const stop = parseStop(s);
          return (
            <div key={i} style={{ display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 8, padding: "8px 12px", background: "rgba(59,130,246,.08)", borderRadius: 10, border: "1px solid rgba(59,130,246,.2)" }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>🛑 {stop.label}</div>
                {stop.address
                  ? <div style={{ fontSize: 11, color: "var(--sky2)", marginTop: 3 }}>📍 {stop.address}</div>
                  : <div style={{ fontSize: 11, color: "var(--orange)", marginTop: 3 }}>⚠ No address — worker cannot navigate</div>}
              </div>
              <button onClick={() => removeStop(member.id, i)} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--red)", fontSize: 16, lineHeight: 1, flexShrink: 0 }}>✕</button>
            </div>
          );
        })}
        <div style={{ background: "rgba(0,0,0,.15)", borderRadius: 10, padding: "12px", border: "1px solid var(--border)" }}>
          <div className="fg" style={{ marginBottom: 8 }}>
            <label className="fl" style={{ marginBottom: 4 }}>What / Why</label>
            <input className="fi" value={stopLabel} onChange={e => setStopLabel(e.target.value)}
              placeholder="e.g. Pick up lumber at Lowe's, Client walkthrough"
              style={{ padding: "8px 12px" }} />
          </div>
          <div className="fg" style={{ marginBottom: 10 }}>
            <label className="fl" style={{ marginBottom: 4 }}>Full Address <span style={{ color: "var(--orange)", fontWeight: 400 }}>— required for GPS navigation</span></label>
            <input className="fi" value={stopAddress} onChange={e => setStopAddress(e.target.value)}
              placeholder="e.g. 2350 John Hawkins Pkwy, Hoover, AL 35244"
              style={{ padding: "8px 12px" }} />
          </div>
          <button className="btn btn-s btn-sm"
            disabled={!stopLabel.trim()}
            onClick={() => {
              addStop(member.id, date, JSON.stringify({ label: stopLabel.trim(), address: stopAddress.trim() }));
              setStopLabel(""); setStopAddress("");
            }}>
            + Add Stop
          </button>
          {stopLabel && !stopAddress && <p style={{ fontSize: 11, color: "var(--orange)", marginTop: 6 }}>Add an address so the worker can get GPS directions.</p>}
        </div>
      </div>
    </div>
  );
}

// Week grid: crew down the side, Mon-Sun across. Tap a day to edit it.
function DispatchWeek({ crew, jobs, dispatches, date, setDate, onPick }) {
  const base = new Date(date + "T12:00:00");
  const monday = addDays(date, -((base.getDay() + 6) % 7));
  const days = [0, 1, 2, 3, 4, 5, 6].map(i => addDays(monday, i));
  const today = localDate();
  const short = id => (jobs.find(j => j.id === id)?.name || "?").split(/[,–-]/)[0].trim();
  return (
    <div className="card" style={{ marginBottom: 20, padding: 12 }}>
      <div className="flexb" style={{ marginBottom: 10 }}>
        <button className="btn btn-s btn-sm" onClick={() => setDate(addDays(date, -7))}>← Prev week</button>
        <span style={{ fontWeight: 700, fontSize: 13 }}>Week of {monday}</span>
        <button className="btn btn-s btn-sm" onClick={() => setDate(addDays(date, 7))}>Next week →</button>
      </div>
      <div className="tbl-wrap">
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, minWidth: 620 }}>
          <thead><tr>
            <th style={{ textAlign: "left", padding: 6, color: "var(--slate)" }}>Crew</th>
            {days.map(ds => <th key={ds} style={{ padding: 6, color: ds === today ? "var(--accent)" : "var(--slate)", fontWeight: 700 }}>
              {new Date(ds + "T12:00:00").toLocaleDateString([], { weekday: "short" })}<br /><span style={{ fontWeight: 400 }}>{ds.slice(5)}</span></th>)}
          </tr></thead>
          <tbody>{crew.map(m => (
            <tr key={m.id} style={{ borderTop: "1px solid var(--border)" }}>
              <td style={{ padding: 6, fontWeight: 700, whiteSpace: "nowrap" }}>{m.name}</td>
              {days.map(ds => {
                const d = dispatches.find(x => x.crewId === m.id && x.date === ds);
                const n = d ? d.jobIds.length + d.customStops.length : 0;
                return (
                  <td key={ds} onClick={() => onPick(ds)} title="Open this day"
                    style={{ padding: 6, cursor: "pointer", verticalAlign: "top", background: n ? "rgba(245,158,11,.08)" : "transparent", borderLeft: "1px solid var(--border)" }}>
                    {n ? <>
                      {d.jobIds.map(id => <div key={id} style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 110 }}>📍 {short(id)}</div>)}
                      {d.customStops.map((st, i) => <div key={i} style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 110 }}>🛑 {parseStop(st).label}</div>)}
                      <div style={{ fontSize: 10, marginTop: 2, color: d.ackStatus ? "var(--green)" : "var(--slate)" }}>{d.ackStatus === "on_my_way" ? "🚚 on way" : d.ackStatus === "seen" ? "👍 seen" : "⏳"}</div>
                    </> : <span style={{ color: "var(--slate)" }}>—</span>}
                  </td>
                );
              })}
            </tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );
}

// ─── ADMIN DISPATCH ───────────────────────────────────────────────────
// Job schedule steps from the office (Gantt) plan, read-only, so dispatch can
// follow the plan (Scott, 2026-12-09: scheduling "got to make sure all that
// flows right"). The plan is changed in the office on Job Schedules.
const SCHEDULE_FEED_FN = "https://app.gsmastersinc.com/.netlify/functions/schedule-feed";
function scheduleStepsOn(steps, date) {
  return (steps || []).filter(s => s.start <= date && s.finish >= date && s.status !== "done");
}
function DispatchSchedule({ jobs, date }) {
  const [steps, setSteps] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let off = false;
    setError("");
    fnFetch(`${SCHEDULE_FEED_FN}?from=${date}&through=${date}`)
      .then(async r => { const b = await r.json().catch(() => ({})); if (!r.ok) throw new Error(b.error || `Schedule unavailable (${r.status})`); return b; })
      .then(b => { if (!off) setSteps(b.steps || []); })
      .catch(e => { if (!off) { setSteps([]); setError(e.message); } });
    return () => { off = true; };
  }, [date]);
  if (steps === null) return null;
  const today = scheduleStepsOn(steps, date);
  const jobName = s => (jobs.find(j => s.fieldJobIds.includes(j.id))?.name) || s.jobName;
  return (
    <div className="card" style={{ marginBottom: 20 }}>
      <div style={{ fontWeight: 700, marginBottom: 8 }}>📊 On the job schedule this day</div>
      {error ? <p className="muted" style={{ fontSize: 13 }}>Couldn't load the job schedule: {error}</p>
        : today.length === 0 ? <p className="muted" style={{ fontSize: 13 }}>Nothing planned on a job schedule for this day.</p>
        : today.map(s => (
          <div key={s.jobId + s.stepId} style={{ padding: "6px 0", borderTop: "1px solid var(--border)", fontSize: 13 }}>
            <strong>{s.name}</strong> · {jobName(s)}{s.sub ? ` · ${s.sub}` : s.trade ? ` · ${s.trade}` : ""}
            <span className="muted"> · {s.start === s.finish ? s.start : `${s.start} to ${s.finish}`}{s.late ? ` · running ${s.late} day${s.late === 1 ? "" : "s"} late` : ""}</span>
          </div>
        ))}
    </div>
  );
}

function AdminDispatch({ users, jobs, dispatches, upsertDispatch, deleteDispatch, settings }) {
  const today = localDate();
  const [date, setDate] = useState(today);
  const [notified, setNotified] = useState({}); // crewId → true
  const [view, setView] = useState("day"); // "day" | "week"
  const [dayCheckins, setDayCheckins] = useState([]);
  const crew = users.filter(u => u.active !== false && !u.archived).sort((a,b) => (a.role==="crew"?0:1)-(b.role==="crew"?0:1) || a.name.localeCompare(b.name));
  useEffect(() => {
    let off = false;
    sbGet("field_checkins", `work_date=eq.${date}&select=crew_id,job_id,check_in`)
      .then(r => { if (!off) setDayCheckins(r || []); })
      .catch(() => { if (!off) setDayCheckins([]); });
    return () => { off = true; };
  }, [date]);

  const getDispatch = (crewId) => dispatches.find(d => d.crewId === crewId && d.date === date) || { jobIds: [], customStops: [] };

  const notifyNow = (crewId) => {
    const d = getDispatch(crewId);
    const member = users.find(u => u.id === crewId);
    const stopCount = d.jobIds.length + d.customStops.length;
    if (stopCount === 0) return;
    const appUrl = settings?.appUrl || window.location.origin;
    const msg = `📍 Dispatch for ${date}: ${stopCount} stop${stopCount !== 1 ? "s" : ""} assigned. Open your app: ${appUrl}/?tab=tasks`;
    if (member?.phone) {
      fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: member.phone, body: msg }) }).catch(() => {});
    }
    sendPush([crewId], "📍 Dispatch Update", `${stopCount} stop${stopCount !== 1 ? "s" : ""} assigned for ${date}. Tap to see where to go.`, "/?tab=tasks");
    setNotified(p => ({ ...p, [crewId]: true }));
    setTimeout(() => setNotified(p => ({ ...p, [crewId]: false })), 3000);
  };

  const toggleJob = (crewId, jobId) => {
    const cur = getDispatch(crewId);
    const has = cur.jobIds.includes(jobId);
    const next = has ? cur.jobIds.filter(x => x !== jobId) : cur.jobIds.length < 3 ? [...cur.jobIds, jobId] : cur.jobIds;
    upsertDispatch({ crewId, date, jobIds: next, customStops: cur.customStops });
  };

  const addStop = (crewId, dispatchDate, stopValue) => {
    if (!stopValue) return;
    const cur = getDispatch(crewId);
    upsertDispatch({ crewId, date: dispatchDate, jobIds: cur.jobIds, customStops: [...cur.customStops, stopValue] });
  };

  const removeStop = (crewId, idx) => {
    const cur = getDispatch(crewId);
    upsertDispatch({ crewId, date, jobIds: cur.jobIds, customStops: cur.customStops.filter((_, i) => i !== idx) });
  };

  const clearAll = (crewId) => {
    const d = dispatches.find(x => x.crewId === crewId && x.date === date);
    if (d) deleteDispatch(d.id);
  };

  // Copy this day's dispatch to the same weekday for the next N weeks.
  // Silent: no texts now -- crew get the normal morning reminder that day.
  const repeatWeekly = async (crewId) => {
    const cur = getDispatch(crewId);
    if (!cur.jobIds.length && !cur.customStops.length) return;
    const n = parseInt(window.prompt("Repeat this exact dispatch on this weekday for how many more weeks? (1-12)", "4"), 10);
    if (!n || n < 1) return;
    const weeks = Math.min(n, 12);
    for (let i = 1; i <= weeks; i++) {
      await upsertDispatch({ crewId, date: addDays(date, 7 * i), jobIds: cur.jobIds, customStops: cur.customStops }, { silent: true });
    }
    alert(`Repeated for the next ${weeks} week${weeks !== 1 ? "s" : ""}.`);
  };

  const activeJobs = jobs.filter(j => j.status !== "closed");

  return (
    <div>
      <div className="flexb" style={{ marginBottom: 20 }}>
        <h2 className="h2">📍 {view === "week" ? "Weekly" : "Daily"} Dispatch</h2>
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <button className={`btn btn-sm ${view === "day" ? "btn-p" : "btn-s"}`} onClick={() => setView("day")}>Day</button>
          <button className={`btn btn-sm ${view === "week" ? "btn-p" : "btn-s"}`} onClick={() => setView("week")}>Week</button>
          <input className="fi" type="date" value={date} onChange={e => setDate(e.target.value)} style={{ width: "auto", padding: "8px 13px" }} />
        </div>
      </div>
      {view === "week" && <DispatchWeek crew={crew} jobs={jobs} dispatches={dispatches} date={date} setDate={setDate} onPick={ds => { setDate(ds); setView("day"); }} />}
      {view === "day" && <DispatchSchedule jobs={jobs} date={date} />}
      <p className="muted" style={{ marginBottom: 20, fontSize: 13 }}>
        Tell each worker where to go today. Select up to 3 job sites per person. Workers see this at the top of their app — read-only.
      </p>

      {crew.length === 0 && <div className="empty"><p>No crew members added yet.</p></div>}

      {view === "day" && crew.map(member => (
        <DispatchCrewRow key={member.id} member={member} date={date} activeJobs={activeJobs} allJobs={jobs}
          dispatch={getDispatch(member.id)} toggleJob={toggleJob} addStop={addStop} removeStop={removeStop} clearAll={clearAll}
          onNotify={() => notifyNow(member.id)} notified={!!notified[member.id]}
          checkins={dayCheckins.filter(c => c.crew_id === member.id)} onRepeat={() => repeatWeekly(member.id)} />
      ))}
    </div>
  );
}

// ─── JOB DETAIL DASHBOARD ─────────────────────────────────────────────
function JobDetail({ selectedJobId, jobs, tasks, photos, receipts, logs, users, setTab, deletePhoto, deleteReceipt, deleteLog, signoffs }) {
  const job = jobs.find(j => j.id === selectedJobId);
  const today = localDate();
  const threeMonthsAgo = localDateOf(new Date(Date.now() - 90 * 86400000).toISOString());
  const [from, setFrom] = useState(threeMonthsAgo);
  const [to, setTo]     = useState(today);
  const [section, setSection] = useState("tasks");
  // A tapped count box (Dec 28 2026): the page shows that list and only that
  // list until they go back. null = the whole job page.
  const [only, setOnly] = useState(null);
  const [lightbox, setLightbox] = useState(null);
  const [confirmDel, setConfirmDel] = useState(null); // { type, id }
  useEffect(() => { setOnly(null); setSection("tasks"); }, [selectedJobId]);
  useEffect(() => { if (only) window.scrollTo?.(0, 0); }, [only]);

  if (!job) return <div className="empty"><p>Job not found.</p><button className="btn btn-s btn-sm" style={{ marginTop: 12 }} onClick={() => setTab("dash")}>← Back</button></div>;

  const inRange = (dateStr) => dateStr >= from && dateStr <= to;

  const jTasks    = tasks.filter(t => t.jobId === job.id);
  const jPhotos   = photos.filter(p => p.jobId === job.id && inRange((p.date || "").slice(0,10)));
  const jReceipts = receipts.filter(r => r.jobId === job.id && inRange(r.createdAt || ""));
  const jLogs     = logs.filter(l => l.jobId === job.id && inRange(l.date || ""));

  const done    = jTasks.filter(t => t.status === "done").length;
  const pending = jTasks.filter(t => t.status === "pending").length;
  const total   = jTasks.length;
  const pct     = total ? Math.round(done / total * 100) : 0;
  const crewName = id => users.find(u => u.id === id)?.name || "Unknown";
  const today2 = localDate();
  const st = task => task.status === "done" ? "done" : (task.dueDate && task.dueDate < today2 ? "overdue" : "pending");
  const totalSpend = jReceipts.reduce((s, r) => s + (+r.amount || 0), 0);

  const handleDelete = () => {
    if (!confirmDel) return;
    if (confirmDel.type === "photo")   deletePhoto(confirmDel.id);
    if (confirmDel.type === "receipt") deleteReceipt(confirmDel.id);
    if (confirmDel.type === "log")     deleteLog(confirmDel.id);
    setConfirmDel(null);
  };

  const tabs = [
    { k: "tasks",    l: `Tasks (${total})` },
    { k: "photos",   l: `Photos (${jPhotos.length})` },
    { k: "receipts", l: `Receipts (${jReceipts.length})` },
    { k: "logs",     l: `Logs (${jLogs.length})` },
  ];
  // [key, label on the box, count, color, section it opens, heading over the list]
  const boxes = [
    ["all",      "Total Tasks", total,            "var(--sky2)",   "tasks",    `All tasks (${total})`],
    ["complete", "Complete",    done,             "var(--green)",  "tasks",    `Complete (${done})`],
    ["pending",  "Pending",     pending,          "var(--accent)", "tasks",    `Pending (${pending})`],
    ["photos",   "Photos",      jPhotos.length,   "var(--sky2)",   "photos",   `Photos (${jPhotos.length})`],
    ["receipts", "Receipts",    jReceipts.length, "var(--silver)", "receipts", `Receipts (${jReceipts.length})`],
    ["spend",    `Spend $${totalSpend.toFixed(0)}`, "", "var(--orange)", "receipts", `Receipts (${jReceipts.length})`],
  ];
  const openBox = (k, sec) => { setSection(sec); setOnly(k); };
  const taskGroups = only === "complete" ? ["done"] : only === "pending" ? ["pending"] : ["pending", "done"];
  const shownTasks = jTasks.filter(t => taskGroups.includes(t.status));

  return (
    <div>
      {/* Header */}
      <div style={{ marginBottom: 20 }}>
        {only
          ? <button className="btn btn-s btn-sm" style={{ marginBottom: 12 }} onClick={() => { setOnly(null); setSection("tasks"); }}>← {job.name}</button>
          : <button className="btn btn-s btn-sm" style={{ marginBottom: 12 }} onClick={() => setTab("dash")}>← Dashboard</button>}
        <h2 className="h2">{only ? boxes.find(b => b[0] === only)[5] : job.name}</h2>
        {!only && <>
        {job.gsmJobId && <button className="btn btn-p btn-sm" style={{ marginTop: 8, marginBottom: 4 }} onClick={() => { _schedPickJob = job.gsmJobId; setTab("sched"); }}>📊 Schedule</button>}
        {job.gsmJobId && <br />}
        {job.address && (
          <a href={`https://maps.google.com/?q=${encodeURIComponent(job.address)}`} target="_blank" rel="noreferrer"
            style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "var(--sky2)", textDecoration: "none", marginTop: 4 }}>
            <Icon n="pin" s={12} /> {job.address}
          </a>
        )}
        </>}
      </div>

      {/* Count boxes: each opens its own list */}
      {!only && <div className="stats" style={{ marginBottom: 20 }}>
        {boxes.map(([k, l, n, c, sec]) => (
          <button key={k} type="button" data-testid={`job-box-${k}`} className="stat stat-btn" onClick={() => openBox(k, sec)}>
            <div className="stat-n" style={{ color: c, fontSize: 26 }}>{n}</div>
            <div className="stat-l">{l}</div>
          </button>
        ))}
      </div>}

      {/* Progress bar */}
      {!only && <div className="card" style={{ marginBottom: 18, padding: "14px 18px" }}>
        <div className="flexb" style={{ marginBottom: 8 }}>
          <span style={{ fontWeight: 700 }}>Overall Progress</span>
          <span className="muted">{done}/{total} · {pct}%</span>
        </div>
        <div className="bar"><div className="bar-f" style={{ width: pct + "%", background: pct === 100 ? "linear-gradient(90deg,#059669,var(--green))" : "linear-gradient(90deg,var(--sky-dim),var(--sky))" }} /></div>
      </div>}

      {/* Date range filter: sets which photos, receipts and logs show, never tasks */}
      {!(only && section === "tasks") && <div className="card" style={{ marginBottom: 18, padding: "12px 16px" }}>
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: "var(--silver)", letterSpacing: 1, textTransform: "uppercase" }}>Date Range</span>
          <input className="fi" type="date" value={from} onChange={e => setFrom(e.target.value)} style={{ width: "auto", padding: "6px 10px", fontSize: 13 }} />
          <span className="muted">to</span>
          <input className="fi" type="date" value={to} onChange={e => setTo(e.target.value)} style={{ width: "auto", padding: "6px 10px", fontSize: 13 }} />
          <button className="btn btn-s btn-sm" onClick={() => window.print()}><Icon n="print" s={14} /> Print</button>
        </div>
      </div>}

      {/* Section tabs */}
      {!only && <div style={{ display: "flex", gap: 6, marginBottom: 18, flexWrap: "wrap" }}>
        {tabs.map(tb => (
          <button key={tb.k} onClick={() => setSection(tb.k)}
            className={"btn btn-sm " + (section === tb.k ? "btn-p" : "btn-s")}>
            {tb.l}
          </button>
        ))}
      </div>}

      {/* Tasks section */}
      {section === "tasks" && (
        <div>
          {shownTasks.length === 0
            ? <div className="empty"><p>{only === "complete" ? "No completed tasks for this job." : only === "pending" ? "No pending tasks for this job." : "No tasks for this job."}</p></div>
            : taskGroups.map(status => {
                const group = jTasks.filter(t => t.status === status);
                if (!group.length) return null;
                return (
                  <div key={status} style={{ marginBottom: 20 }}>
                    <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 14, fontWeight: 700, color: status === "done" ? "var(--green)" : "var(--accent)", letterSpacing: 1, textTransform: "uppercase", marginBottom: 8 }}>
                      {status === "done" ? "✓ Complete" : "⏳ Pending"}
                    </div>
                    <div className="jobbody">
                      {group.map(task => {
                        const s = st(task);
                        const crew = (task.assignedTo || []).map(id => users.find(u => u.id === id)).filter(Boolean);
                        return (
                          <div key={task.id} className="trow">
                            <div className="tinfo">
                              <div className="ten" style={{ textDecoration: task.status === "done" ? "line-through" : "none", opacity: task.status === "done" ? .6 : 1 }}>{task.title}</div>
                              {task.titleEs && task.titleEs !== task.title && <div className="tes">{task.titleEs}</div>}
                              <div className="tmeta">
                                <span className={`tag tag-${s}`}>{s}</span>
                                {task.status === "done" && (taskSignoff(signoffs, task.id)
                                  ? <span className="tag tag-done">✅ Verified</span>
                                  : <span className="tag" style={{ background: "rgba(245,158,11,.14)", color: "var(--accent)" }}>Needs sign-off</span>)}
                                {(task.checklist || []).length > 0 && <span className="tag" style={{ background: "rgba(255,255,255,.06)", color: "var(--silver)" }}>☑ {task.checklist.filter(c => c.done).length}/{task.checklist.length}</span>}
                                {task.dueDate && <span className="tag" style={{ background: "rgba(255,255,255,.06)", color: "var(--silver)" }}>Due {task.dueDate}</span>}
                                {crew.map(a => <span key={a.id} className="tag-l">{a.name}</span>)}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })
          }
        </div>
      )}

      {/* Photos section */}
      {section === "photos" && (
        <div>
          {jPhotos.length === 0
            ? <div className="empty"><p>No photos in this date range.</p></div>
            : <div className="pgrid">
                {jPhotos.map((p, i) => (
                  <div key={i} className="pthumb" style={{ position: "relative" }}>
                    {p.dataUrl
                      ? <img src={p.dataUrl} alt={p.type} onClick={() => setLightbox(p.dataUrl)} style={{ cursor: "zoom-in" }} />
                      : <Icon n="camera" s={28} c="var(--slate)" />}
                    <div className="plabel" style={{ color: p.type === "before" ? "var(--orange)" : p.type === "after" ? "var(--green)" : "var(--sky2)" }}>{p.type}</div>
                    <button onClick={() => setConfirmDel({ type: "photo", id: p.id })}
                      style={{ position: "absolute", top: 4, right: 4, background: "rgba(239,68,68,.8)", border: "none", borderRadius: 4, color: "#fff", cursor: "pointer", fontSize: 11, padding: "2px 5px", lineHeight: 1 }}>✕</button>
                  </div>
                ))}
              </div>
          }
        </div>
      )}

      {/* Receipts section */}
      {section === "receipts" && (
        <div>
          {jReceipts.length === 0
            ? <div className="empty"><p>No receipts in this date range.</p></div>
            : <div className="card"><div className="flexb" style={{ marginBottom: 12 }}>
                <span className="muted">{jReceipts.length} receipts</span>
                <span style={{ fontFamily: "'Barlow Condensed'", fontSize: 20, fontWeight: 800, color: "var(--accent)" }}>${totalSpend.toFixed(2)}</span>
              </div>
              <div className="tbl-wrap"><table><thead><tr><th>Date</th><th>By</th><th>Vendor</th><th>Memo</th><th>Paid By</th><th>Photo</th><th style={{ textAlign: "right" }}>Amount</th><th></th></tr></thead>
                <tbody>{jReceipts.map(r => (
                  <tr key={r.id}>
                    <td data-l="Date" className="muted">{r.createdAt}</td>
                    <td data-l="By">{crewName(r.crewId)}</td>
                    <td data-l="Vendor">{r.store}</td>
                    <td data-l="Memo" className="muted">{r.note}</td>
                    <td data-l="Paid"><span className={"tag " + (r.paidBy === "crew" ? "tag-overdue" : "tag-done")}>{r.paidBy === "crew" ? "Crew" : "Company"}</span></td>
                    <td data-l="Photo">{r.dataUrl ? <img src={r.dataUrl} alt="rcpt" onClick={() => setLightbox(r.dataUrl)} style={{ width: 40, height: 40, objectFit: "cover", borderRadius: 6, cursor: "zoom-in", border: "1px solid var(--border)" }} /> : <span className="muted">—</span>}</td>
                    <td data-l="Amount" style={{ textAlign: "right", fontWeight: 700, color: "var(--accent)", fontFamily: "'Barlow Condensed'", fontSize: 15 }}>${(+r.amount).toFixed(2)}</td>
                    <td><button onClick={() => setConfirmDel({ type: "receipt", id: r.id })} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--red)", fontSize: 16 }}>✕</button></td>
                  </tr>
                ))}</tbody>
              </table></div>
            </div>
          }
        </div>
      )}

      {/* Logs section */}
      {section === "logs" && (
        <div>
          {jLogs.length === 0
            ? <div className="empty"><p>No logs in this date range.</p></div>
            : jLogs.map(l => (
                <div key={l.id} className="log" style={{ position: "relative" }}>
                  <div className="log-en">{l.en}</div>
                  {l.es && l.es !== l.en && <div className="log-es">{l.es}</div>}
                  <div className="log-m">{crewName(l.crewId)} · {l.date}</div>
                  <button onClick={() => setConfirmDel({ type: "log", id: l.id })}
                    style={{ position: "absolute", top: 6, right: 6, background: "none", border: "none", cursor: "pointer", color: "var(--red)", fontSize: 14 }}>✕</button>
                </div>
              ))
          }
        </div>
      )}

      {/* Lightbox */}
      {lightbox && (
        <div className="modal-bg" onClick={() => setLightbox(null)} style={{ alignItems: "center", justifyContent: "center" }}>
          <div style={{ position: "relative", maxWidth: "90vw" }} onClick={e => e.stopPropagation()}>
            <img src={lightbox} alt="full" style={{ maxWidth: "100%", maxHeight: "80vh", borderRadius: 12, objectFit: "contain" }} />
            <div style={{ display: "flex", gap: 10, justifyContent: "center", marginTop: 14 }}>
              <button className="btn btn-s" onClick={() => setLightbox(null)}>Close</button>
              <button className="btn btn-p" onClick={() => { const w = window.open("","_blank"); w.document.write(`<img src="${lightbox}" style="max-width:100%"/>`); w.print(); }}><Icon n="print" s={14} /> Print</button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirm */}
      {confirmDel && (
        <div className="modal-bg" onClick={() => setConfirmDel(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="mt">Delete this {confirmDel.type}?</div>
            <p className="muted" style={{ lineHeight: 1.6 }}>This permanently removes it and cannot be undone.</p>
            <div className="macts">
              <button className="btn btn-s" onClick={() => setConfirmDel(null)}>Cancel</button>
              <button className="btn" style={{ background: "linear-gradient(135deg,#dc2626,var(--red))", color: "#fff" }} onClick={handleDelete}>Delete</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── CREW ─────────────────────────────────────────────────────────────
function Crew(props) {
  const { t, tab, setTab, user, jobs, settings, lang, canSupervise, officeCount } = props;
  const { clockOutSnapshot, askOnOpen, consentModal: gpsOpenModal } = useGpsGate(lang);
  const [gpsRev, setGpsRev] = useState(0);
  // Ask for location the first time they open the app after this update.
  useEffect(() => { askOnOpen(user.id).then(agreed => { if (agreed) setGpsRev(r => r + 1); }); }, [user.id, askOnOpen]);
  const [openCheckin, setOpenCheckin] = useState(null);
  const [staleCheckin, setStaleCheckin] = useState(null);
  const [manualDate, setManualDate] = useState("");
  const [manualTime, setManualTime] = useState("");
  const [manualBusy, setManualBusy] = useState(false);
  const [showCheckoutNote, setShowCheckoutNote] = useState(false);
  const [pendingCheckoutRows, setPendingCheckoutRows] = useState([]);
  const [checkoutSyncError, setCheckoutSyncError] = useState(false);
  const checkoutSyncBusy = useRef(false);
  const syncCheckoutNotes = useCallback(async () => {
    if (checkoutSyncBusy.current) return;
    checkoutSyncBusy.current = true;
    try {
      const rows = await pendingCheckouts(user.id);
      setPendingCheckoutRows(rows);
      if (!navigator.onLine || !rows.length) return;
      await flushQueue();
      let failed = false;
      for (const row of rows) {
        try {
          await saveCrewCheckout({ ...row, translationKey: settings?.gtKey, onLog: props.setLogs });
          await removeCheckout(row.shift.id);
        } catch { failed = true; }
      }
      setCheckoutSyncError(failed);
      setPendingCheckoutRows(await pendingCheckouts(user.id));
    } catch {
      setCheckoutSyncError(true);
    } finally { checkoutSyncBusy.current = false; }
  }, [user.id, settings?.gtKey, props.setLogs]);
  useEffect(() => {
    syncCheckoutNotes();
    const timer = setInterval(syncCheckoutNotes, 30000);
    window.addEventListener("online", syncCheckoutNotes);
    return () => { clearInterval(timer); window.removeEventListener("online", syncCheckoutNotes); };
  }, [syncCheckoutNotes]);

  const submitCrewCheckout = async ({ shift, note, patch }) => {
    if (!note.trim() || shift.crewId !== user.id) throw new Error("checkout_note_required");
    const row = { shift: { id: shift.id, crewId: shift.crewId, jobId: shift.jobId, date: shift.date || localDate() },
      note: note.trim(), patch };
    try { await queueCheckout(row); }
    catch {
      // Storage may be disabled. A connected phone can still save directly.
      await saveCrewCheckout({ ...row, translationKey: settings?.gtKey, onLog: props.setLogs });
      return;
    }
    setPendingCheckoutRows(await pendingCheckouts(user.id));
    void syncCheckoutNotes();
    window.dispatchEvent(new CustomEvent("gsm-checkout-saved", { detail: { id: shift.id } }));
  };
  // Check-in / check-out on the Tasks tab keeps the top banner in step.
  useEffect(() => {
    const out = e => { const id = e.detail?.id; setOpenCheckin(c => c?.id === id ? null : c); setStaleCheckin(c => c?.id === id ? null : c); };
    const inn = e => { const ci = e.detail; if (ci?.id) setOpenCheckin(c => c || ci); };
    window.addEventListener("gsm-checkout-saved", out);
    window.addEventListener("gsm-checkin-saved", inn);
    return () => { window.removeEventListener("gsm-checkout-saved", out); window.removeEventListener("gsm-checkin-saved", inn); };
  }, []);
  const crewTasksAt = jobId => checkoutTasksFor(props.tasks, jobId, user.id);
  const crewNeedsPhoto = task => task.photoRequired && !(props.photos || []).some(ph => ph.taskId === task.id);
  const saveTaskTaps = (shift, actions) => saveCheckoutTaskActions({ shiftId: shift.id, crewId: user.id, jobId: shift.jobId,
    date: shift.date || localDate(), tasks: props.tasks, actions, setTasks: props.setTasks, setLogs: props.setLogs });
  const pendingCheckoutIds = new Set(pendingCheckoutRows.map(row => row.shift.id));
  const [manualNote, setManualNote] = useState("");
  const [manualActions, setManualActions] = useState({});
  const [leaveActions, setLeaveActions] = useState({});
  // 7 PM reminder link (?leave=1): "What time did you leave?" for today's open shift.
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [leaveTime, setLeaveTime] = useState("");
  const [leaveNote, setLeaveNote] = useState("");
  const [leaveBusy, setLeaveBusy] = useState(false);
  const [leaveMsg, setLeaveMsg] = useState("");
  const [issueModal, setIssueModal] = useState(false);
  const [issueText, setIssueText] = useState("");
  const [issuePhoto, setIssuePhoto] = useState(null);
  const [issueBusy, setIssueBusy] = useState(false);
  const [pushBanner, setPushBanner] = useState(null);
  const issueRef = useRef();

  useEffect(() => {
    if (!("Notification" in window)) return;
    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    const isStandalone = window.matchMedia("(display-mode: standalone)").matches;
    const perm = Notification.permission;
    if (isIOS && !isStandalone) { setPushBanner("ios-install"); return; }
    if (isIOS && isStandalone && perm === "denied") { setPushBanner("ios-settings"); return; }
    if (!isIOS && perm === "denied") { setPushBanner("browser-denied"); }
  }, []);

  const submitIssue = async () => {
    if (!issueText.trim()) return;
    setIssueBusy(true);
    const id = "l" + Date.now();
    const today = localDate();
    // Was saving the same raw text_en/text_es with no translation at all --
    // an issue typed in Spanish showed as Spanish to English-only staff too.
    // Save immediately (never delay the admin SMS below on a translate
    // call), then backfill both languages the same way logOtherWorkGeneral
    // already does.
    const note = `🚩 ISSUE from ${user.name}: ${issueText}`;
    const row = { id, text_en: note, text_es: note, task_id: null, job_id: null, crew_id: user.id, log_date: today };
    try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
    // The attached photo used to be dropped -- the text said "[photo
    // attached]" but it was never saved anywhere.
    if (issuePhoto) {
      const prow = { id: "p" + Date.now(), data_url: issuePhoto, storage_path: null, photo_type: "progress", task_id: null, job_id: openCheckin?.jobId || null, crew_id: user.id, size_kb: Math.round(issuePhoto.length * 0.75 / 1024), note: `🚩 ${issueText}`.slice(0, 500) };
      try { await sbPost("field_photos", prow); } catch { enqueue({ table: "field_photos", payload: prow }); }
    }
    if (settings?.gtKey) {
      try {
        const [enBody, esBody] = await Promise.all([
          translateText(issueText, "en", settings.gtKey),
          translateText(issueText, "es", settings.gtKey),
        ]);
        await sbPatch("field_logs", id, { text_en: `🚩 ISSUE from ${user.name}: ${enBody}`, text_es: `🚩 ISSUE from ${user.name}: ${esBody}` });
      } catch {}
    }
    // SMS to admin
    const adminPhone = settings?.adminPhone || "+12053699710";
    fnFetch("/.netlify/functions/send-sms", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: adminPhone, body: `🚩 ISSUE — ${user.name}: ${issueText}${issuePhoto ? " [photo attached]" : ""}` }),
    }).catch(() => {});
    setIssueText(""); setIssuePhoto(null); setIssueModal(false); setIssueBusy(false);
    alert("Issue reported to admin.");
  };

  useEffect(() => {
    const today = localDate();
    // Query ALL open check-ins (not just today) to catch forgotten checkouts
    sbGet("field_checkins", `crew_id=eq.${user.id}&pay_run_id=is.null&or=(check_out.is.null,and(hours.gte.24,checkout_after_reminder.is.true))&order=check_in.asc&limit=1`)
      .then(rows => {
        const params = new URLSearchParams(window.location.search);
        const fromReminder = params.get("leave") === "1";
        if (fromReminder) {
          params.delete("leave");
          window.history.replaceState(null, "", window.location.pathname + (params.toString() ? `?${params}` : ""));
        }
        if (!rows?.[0]) {
          if (fromReminder) setLeaveMsg(lang === "es" ? "Ya registraste tu salida. No tienes que hacer nada más." : "You're already clocked out. Nothing else to do.");
          return;
        }
        const ci = fromCheckin(rows[0]);
        if (ci.date === today && !ci.checkOut) {
          setOpenCheckin(ci);
          // Blank on purpose: a time filled in with "now" got saved as the
          // time they left without anyone changing it.
          if (fromReminder) { setLeaveTime(""); setLeaveOpen(true); }
        } else {
          // Stale — from a previous day, need manual checkout time
          setStaleCheckin(ci);
          const d = new Date(ci.checkIn);
          setManualDate(ci.date);

          setManualTime("");
        }
      })
      .catch(() => {});
  }, [user.id]);

  // Which job(s) this crew member has actually checked into today — every
  // check-in today counts, not just the currently-open one (they may have
  // already checked out of job A before checking into job B). Used to stop
  // crew from marking a task complete/worked-on for a job they aren't
  // physically on today (real incident: crew at Mt Brook tapping a task
  // that belonged to a different job's mailbox). Refetched on tab switch
  // so it's current right when it matters, without wiring into every
  // check-in/out code path across the app.
  const [todayJobIds, setTodayJobIds] = useState(new Set());
  useEffect(() => {
    const today = localDate();
    sbGet("field_checkins", `crew_id=eq.${user.id}&work_date=eq.${today}&select=job_id`)
      .then(rows => setTodayJobIds(new Set((rows || []).map(r => r.job_id))))
      .catch(() => {});
  }, [user.id, tab]);

  const clockOut = async ({ actions, note, leftAt }) => {
    if (!openCheckin) return;
    const now = new Date();
    // After 5 PM: save the time they said they left, not the tap.
    let patch;
    if (leftAt) patch = enteredCheckoutPatch(leftAt, openCheckin.checkIn, now);
    else {
      const hrs = Math.round((now - new Date(openCheckin.checkIn)) / 36000) / 100;
      const gps = await clockOutSnapshot(user.id);
      patch = { check_out: now.toISOString(), hours: hrs, ...locOutFields(gps) };
    }
    await saveTaskTaps(openCheckin, actions);
    await submitCrewCheckout({ shift: openCheckin, note: checkoutLogText(actions, props.tasks, note), patch });
    setOpenCheckin(null);
    setShowCheckoutNote(false);
  };

  const submitManualCheckout = async () => {
    if (!staleCheckin || !manualDate || !manualTime || (!staleCheckin.checkOut && !checkoutReady(manualActions, manualNote)) || manualBusy) return;
    setManualBusy(true);
    try {
      const checkoutDt = new Date(`${manualDate}T${manualTime}:00`);
      const hrs = Math.round((checkoutDt - new Date(staleCheckin.checkIn)) / 36000) / 100;
      if (!(hrs > 0 && hrs < 24 && checkoutDt <= new Date())) {
        alert(lang === "es" ? "Revisa la fecha y hora de salida. Para turnos de 24 horas o más, llama a la oficina." : "Check the finish date and time. For shifts of 24 hours or longer, contact the office.");
        return;
      }
      if (staleCheckin.checkOut) {
        const changed = await sbFetch(`field_checkins?id=eq.${encodeURIComponent(staleCheckin.id)}&crew_id=eq.${encodeURIComponent(user.id)}&pay_run_id=is.null&check_out=eq.${encodeURIComponent(staleCheckin.checkOut)}&select=id`, {
          method: "PATCH", body: JSON.stringify({ check_out: checkoutDt.toISOString(), hours: hrs, checkout_entered_at: new Date().toISOString(), checkout_after_reminder: true })
        });
        if (!changed?.length) throw new Error("shift_changed");
        window.location.reload();
        return;
      }
      await saveTaskTaps(staleCheckin, manualActions);
      await submitCrewCheckout({ shift: staleCheckin, note: checkoutLogText(manualActions, props.tasks, manualNote),
        patch: { check_out: checkoutDt.toISOString(), hours: hrs,
          checkout_entered_at: new Date().toISOString(), checkout_after_reminder: true } });
      setManualNote(""); setManualActions({});
      setStaleCheckin(null);
    } catch {
      alert(lang === "es" ? "No se pudo guardar. Revisa tu conexión e intenta otra vez." : "Could not save. Check your connection and try again.");
    }
    setManualBusy(false);
  };

  const leaveCheckout = leaveOpen && openCheckin ? leaveTimeCheck(openCheckin.date || localDate(), leaveTime, openCheckin.checkIn) : null;
  const submitLeaveTime = async () => {
    if (!leaveCheckout || leaveCheckout.bad || !checkoutReady(leaveActions, leaveNote) || leaveBusy) return;
    setLeaveBusy(true);
    try {
      await saveTaskTaps(openCheckin, leaveActions);
      await submitCrewCheckout({ shift: openCheckin, note: checkoutLogText(leaveActions, props.tasks, leaveNote),
        patch: enteredCheckoutPatch(leaveCheckout.dt, openCheckin.checkIn) });
      setLeaveNote(""); setLeaveActions({}); setLeaveOpen(false); setOpenCheckin(null);
      setLeaveMsg(lang === "es" ? "Listo. Tu hora de salida quedó guardada." : "Done. Your clock-out time is saved.");
    } catch {
      alert(lang === "es" ? "No se pudo guardar. Revisa tu conexión e intenta otra vez." : "Could not save. Check your connection and try again.");
    }
    setLeaveBusy(false);
  };

  const ctab = (tab === "dash" || !tab) ? "tasks" : tab;
  const openJobName  = openCheckin  ? (jobs.find(j => j.id === openCheckin.jobId)?.name  || openCheckin.jobId)  : null;
  const staleJobName = staleCheckin ? (jobs.find(j => j.id === staleCheckin.jobId)?.name || staleCheckin.jobId) : null;
  const nav = [{ k: "tasks", i: "tasks", l: t.tasks }, { k: "cam", i: "camera", l: t.photos },
    { k: "rec", i: "receipt", l: t.receipts }, { k: "log", i: "report", l: t.log }];
  if (canSupervise) nav.push({ k: "messages", i: "message", l: officeCount ? `Msg (${officeCount})` : "Msg" });
  if (canSupervise) nav.push({ k: "insp", i: "report", l: lang === "es" ? "Inspec." : "Inspect" });
  if (canSupervise) nav.push({ k: "sched", i: "calendar", l: lang === "es" ? "Cronog." : "Schedule" });
  return (
    <div style={{ minHeight: "calc(100vh - 62px)", background: "var(--steel)" }}>
      {gpsOpenModal}

      {/* ── Stale check-in — forgot to clock out ── */}
      {staleCheckin && !pendingCheckoutIds.has(staleCheckin.id) && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.75)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div style={{ background: "var(--steel)", border: "2px solid var(--red)", borderRadius: 16, padding: 24, maxHeight: "90dvh", overflowY: "auto", maxWidth: 360, width: "100%" }}>
            <div style={{ fontSize: 32, textAlign: "center", marginBottom: 8 }}>⚠️</div>
            <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 20, fontWeight: 800, color: "var(--red)", textAlign: "center", marginBottom: 6 }}>
              {staleCheckin.checkOut ? (lang === "es" ? "Confirma tu salida" : "Confirm your finish time") : (lang === "es" ? "Falta tu salida" : "Missing checkout")}
            </div>
            <div style={{ fontSize: 13, color: "var(--slate)", textAlign: "center", marginBottom: 20, lineHeight: 1.5 }}>
              {lang === "es"
                ? `Quedaste registrado en ${staleJobName} el ${staleCheckin.date} a las ${new Date(staleCheckin.checkIn).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. ¿A qué hora saliste?`
                : `You were clocked in at ${staleJobName} on ${staleCheckin.date} at ${new Date(staleCheckin.checkIn).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. What time did you leave?`}
            </div>
            <div style={{ display: "grid", gap: 10, marginBottom: 16 }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 11, color: "var(--slate)", marginBottom: 4 }}>{lang === "es" ? "Fecha" : "Date"}</div>
                <input type="date" value={manualDate} onChange={e => setManualDate(e.target.value)}
                  style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", fontSize: 14 }} />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 11, color: "var(--slate)", marginBottom: 4 }}>{lang === "es" ? "Hora de salida" : "Time left"}</div>
            <CheckoutClock id="manual-time" lang={lang} onTime={setManualTime} disabled={manualBusy} />

              </div>
            </div>
            {staleCheckin.checkOut ? <p>{lang === "es" ? "Horas registradas" : "Recorded hours"}: {staleCheckin.hours} · {lang === "es" ? "Tu nota se conservará." : "Your work note will be kept."}</p> : (            <div style={{ maxHeight: "40vh", overflowY: "auto", marginBottom: 10 }}>
              <CheckoutWork tasks={crewTasksAt(staleCheckin.jobId)} lang={lang} actions={manualActions} setActions={setManualActions}
                note={manualNote} setNote={setManualNote} disabled={manualBusy} needsPhoto={crewNeedsPhoto} idPrefix="manual-checkout" />
            </div>)}
            <div role="status" style={{color:"var(--accent)",fontSize:14,marginBottom:8}}>
              {!manualTime ? (lang === "es" ? "Elige hora, minuto y AM/PM." : "Choose hour, minute and AM/PM.") : !staleCheckin.checkOut && !checkoutReady(manualActions, manualNote) ? checkoutText(lang,"blocked") : null}
            </div>
            <button onClick={submitManualCheckout} disabled={manualBusy || !manualDate || !manualTime || (!staleCheckin.checkOut && !checkoutReady(manualActions, manualNote))}
              style={{ width: "100%", padding: "13px 0", borderRadius: 10, border: "none", background: "var(--accent)", color: "#000", fontFamily: "'Barlow Condensed'", fontSize: 17, fontWeight: 800, cursor: "pointer" }}>
              {manualBusy ? "..." : (lang === "es" ? "Guardar hora de salida" : "Save Checkout Time")}
            </button>
          </div>
        </div>
      )}

      {leaveOpen && openCheckin && !pendingCheckoutIds.has(openCheckin.id) && (
        <div role="dialog" aria-label={lang === "es" ? "Hora de salida" : "Time you left"} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.75)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div style={{ background: "var(--steel)", border: "2px solid var(--accent)", borderRadius: 16, padding: 24, maxHeight:"90dvh", overflowY:"auto", maxWidth: 360, width: "100%" }}>
            <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 20, fontWeight: 800, color: "var(--accent)", textAlign: "center", marginBottom: 6 }}>
              {lang === "es" ? "¿A qué hora saliste?" : "What time did you leave?"}
            </div>
            <div style={{ fontSize: 13, color: "var(--slate)", textAlign: "center", marginBottom: 16, lineHeight: 1.5 }}>
              {lang === "es"
                ? `Entraste a ${openJobName} a las ${new Date(openCheckin.checkIn).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Pon la hora real en que te fuiste.`
                : `You clocked in at ${openJobName} at ${new Date(openCheckin.checkIn).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Enter the time you actually left.`}
            </div>
            <label className="fl" htmlFor="leave-time">{lang === "es" ? "Hora de salida" : "Time left"}</label>
            <CheckoutClock id="leave-time" lang={lang} onTime={setLeaveTime} disabled={leaveBusy} />

            {leaveCheckout?.bad && leaveTime && <div role="alert" style={{ fontSize: 12, color: "var(--red)", marginBottom: 8 }}>
              {leaveCheckout.bad === "early" ? (lang === "es" ? "Esa hora es antes de tu entrada." : "That's before you clocked in.")
                : leaveCheckout.bad === "future" ? (lang === "es" ? "Esa hora todavía no ha pasado." : "That time hasn't happened yet.")
                : (lang === "es" ? "Pon una hora válida." : "Enter a valid time.")}
            </div>}
            <div style={{ maxHeight: "40vh", overflowY: "auto", marginBottom: 10 }}>
              <CheckoutWork tasks={crewTasksAt(openCheckin.jobId)} lang={lang} actions={leaveActions} setActions={setLeaveActions}
                note={leaveNote} setNote={setLeaveNote} disabled={leaveBusy} needsPhoto={crewNeedsPhoto} idPrefix="leave" />
            </div>
            <div role="status" style={{color:"var(--accent)",fontSize:14,marginBottom:8}}>
              {!leaveTime ? (lang === "es" ? "Elige hora, minuto y AM/PM." : "Choose hour, minute and AM/PM.") : !checkoutReady(leaveActions, leaveNote) ? checkoutText(lang,"blocked") : null}
            </div>
            <button onClick={submitLeaveTime} disabled={leaveBusy || !!leaveCheckout?.bad || !checkoutReady(leaveActions, leaveNote)}
              style={{ width: "100%", padding: "13px 0", borderRadius: 10, border: "none", background: "var(--accent)", color: "#000", fontFamily: "'Barlow Condensed'", fontSize: 17, fontWeight: 800, cursor: "pointer", marginBottom: 8 }}>
              {leaveBusy ? "..." : (lang === "es" ? "Guardar hora de salida" : "Save Clock-Out Time")}
            </button>
            <button onClick={() => setLeaveOpen(false)} disabled={leaveBusy}
              style={{ width: "100%", padding: "10px 0", borderRadius: 10, border: "1px solid var(--border)", background: "transparent", color: "var(--slate)", fontSize: 13, cursor: "pointer" }}>
              {lang === "es" ? "Sigo en el trabajo" : "I'm still working"}
            </button>
          </div>
        </div>
      )}

      {leaveMsg && <div className="card" role="status" style={{ margin: 12, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <span>{leaveMsg}</span>
        <button className="btn btn-s btn-sm" onClick={() => setLeaveMsg("")}>OK</button>
      </div>}

      {openCheckin && !pendingCheckoutIds.has(openCheckin.id) && (
        <div style={{ padding: "10px 18px", background: "rgba(16,185,129,.12)", borderBottom: "1px solid rgba(16,185,129,.25)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div>
            <span style={{ color: "var(--green)", fontWeight: 700, fontSize: 13 }}>● Clocked in</span>
            <span className="muted" style={{ fontSize: 12, marginLeft: 6 }}>{openJobName} · {new Date(openCheckin.checkIn).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
          </div>
          {/* One check-out only (Scott): on Tasks home the red CLOCK OUT
              hero is it. This bar keeps status only there; the button
              remains on other tabs where the hero isn't shown. */}
          {ctab !== "tasks" && <button onClick={() => setShowCheckoutNote(true)}
            style={{ padding: "6px 14px", borderRadius: 8, border: "1px solid var(--green)", background: "rgba(16,185,129,.15)", color: "var(--green)", fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" }}>
            {t.checkOut}
          </button>}
        </div>
      )}

      {showCheckoutNote && openCheckin && <CheckoutGate jobName={openJobName} tasks={crewTasksAt(openCheckin.jobId)} lang={lang} t={t}
        needsPhoto={crewNeedsPhoto} loggedIds={loggedTaskIdsToday(props.logs, user.id, openCheckin.date || localDate())}
        askLeave={askLeaveTime(openCheckin.date, openCheckin.checkIn) ? { date: openCheckin.date || localDate(), checkIn: openCheckin.checkIn } : null}
        onSubmit={clockOut} onCancel={() => setShowCheckoutNote(false)} />}

      {pendingCheckoutRows.length > 0 && <div className="card" role="status" style={{ margin: 12 }}>
        {lang === "es" ? "Salida y nota pendientes de sincronizar" : "Checkout and work note pending sync"}
        {" · "}{pendingCheckoutRows.length}
        {checkoutSyncError && <p>{lang === "es" ? "No se confirmó. Intenta de nuevo o avisa a la oficina." : "Still unconfirmed. Retry or tell the office."}</p>}
        <button className="btn btn-s btn-sm" onClick={syncCheckoutNotes}>{lang === "es" ? "Reintentar" : "Retry sync"}</button>
      </div>}

      {/* ── Push Notification Banner ── */}
      {pushBanner && (
        <div style={{ padding: "10px 18px", background: "rgba(245,158,11,.15)", borderBottom: "1px solid rgba(245,158,11,.3)", display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ fontSize: 20 }}>🔔</span>
          <div style={{ flex: 1, fontSize: 12, color: "var(--text)" }}>
            {pushBanner === "ios-install" && (lang === "es"
              ? <><b>Activa notificaciones:</b> En Safari, toca Compartir (⬆) → "Agregar a pantalla de inicio" → abre la app desde el ícono</>
              : <><b>Enable notifications:</b> In Safari tap Share (⬆) → "Add to Home Screen" → then open app from that icon</>
            )}
            {pushBanner === "ios-settings" && (lang === "es"
              ? <><b>Notificaciones bloqueadas.</b> Ve a Ajustes de iPhone → Safari → este sitio → Notificaciones → Permitir</>
              : <><b>Notifications blocked.</b> Go to iPhone Settings → Safari → this site → Notifications → Allow</>
            )}
            {pushBanner === "browser-denied" && (lang === "es"
              ? <><b>Notificaciones bloqueadas.</b> Toca el candado en la barra de dirección → Notificaciones → Permitir</>
              : <><b>Notifications blocked.</b> Tap the lock icon in your address bar → Notifications → Allow</>
            )}
          </div>
        </div>
      )}

      {/* ── Flag Issue — the one action with no other way in (Receipt/
          Photos/Log used to be duplicated here AND in the bottom nav below;
          removed the duplicates, kept the one thing that isn't a tab) ── */}
      <button onClick={() => setIssueModal(true)}
        style={{ width: "100%", padding: "13px 8px", border: "none", borderBottom: "1px solid var(--border)",
          background: "rgba(96,165,250,.22)", cursor: "pointer",
          display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
        <span style={{ fontSize: 20 }}>🚩</span>
        <span style={{ fontSize: 12, fontWeight: 800, color: "var(--red)", fontFamily: "'Barlow Condensed'", letterSpacing: .5 }}>
          {lang === "es" ? "REPORTAR PROBLEMA" : "FLAG AN ISSUE"}
        </span>
      </button>
      <GpsSettingRow key={gpsRev} user={user} lang={lang} />

      <div style={{ padding: 18, paddingBottom: 24 }}>
        {ctab === "tasks" && <CrewTasks {...props} todayJobIds={todayJobIds} setTodayJobIds={setTodayJobIds} submitCrewCheckout={submitCrewCheckout} pendingCheckoutIds={pendingCheckoutIds} />}
        {ctab === "cam" && <CrewPhotos {...props} todayJobIds={todayJobIds} />}
        {ctab === "rec" && <CrewReceipts {...props} todayJobIds={todayJobIds} />}
        {ctab === "log" && <CrewLog {...props} todayJobIds={todayJobIds} />}
        {ctab === "messages" && canSupervise && <OfficeMessages {...props} />}
        {ctab === "insp" && canSupervise && <FieldInspections {...props} />}
        {ctab === "sched" && canSupervise && <FieldSchedule jobs={jobs} lang={lang} />}
      </div>

      {/* Issue modal */}
      {issueModal && (
        <div className="modal-bg" onClick={() => setIssueModal(false)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="mt" style={{ color: "var(--red)" }}>🚩 Flag an Issue</div>
            <p className="muted" style={{ fontSize: 13, marginBottom: 14 }}>Describe the problem. Greg gets a text immediately.</p>
            <textarea className="fi flag-input" rows={4} value={issueText} onChange={e => setIssueText(e.target.value)}
              placeholder="What's the problem? Be specific — location, what happened, what's needed..."
              style={{ resize: "vertical", fontFamily: "inherit" }} />
            <input ref={issueRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }}
              onChange={async e => { const f = e.target.files[0]; if (!f) return; try { const { dataUrl } = await compressImage(f); setIssuePhoto(dataUrl); } catch { alert("Could not process image. Try again."); } e.target.value = ""; }} />
            {issuePhoto
              ? <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 10 }}>
                  <img src={issuePhoto} alt="issue" style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 8 }} />
                  <button onClick={() => setIssuePhoto(null)} style={{ background: "none", border: "none", color: "var(--red)", cursor: "pointer", fontSize: 12 }}>✕ Remove</button>
                </div>
              : <button className="btn btn-s btn-sm" style={{ marginTop: 10 }} onClick={() => issueRef.current?.click()}>
                  <Icon n="camera" s={13} /> Add Photo
                </button>
            }
            <div className="macts" style={{ marginTop: 16 }}>
              <button className="btn btn-s" onClick={() => setIssueModal(false)}>Cancel</button>
              <button className="btn" style={{ background: "linear-gradient(135deg,#dc2626,var(--red))", color: "#fff" }}
                disabled={!issueText.trim() || issueBusy} onClick={submitIssue}>
                {issueBusy ? "Sending..." : "Report Issue"}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="cnav">{nav.map(n => <div key={n.k} className={`cnav-i ${ctab === n.k ? "on" : ""}`} onClick={() => n.href ? window.open(n.href, "_blank", "noopener,noreferrer") : setTab(n.k)}>
        <Icon n={n.i} s={22} /><span className="cnav-l">{n.l}</span></div>)}</div>
    </div>
  );
}

function CrewTasks(props) {
  const { user, users, tasks, setTasks, jobs, lang, t, settings, photos, setPhotos, receipts, setReceipts, logs, setLogs, dispatches, setDispatches, mats, todayJobIds, setTodayJobIds, signoffs } = props;
  const [rcScanMsg, setRcScanMsg] = useState("");
  const closedJobIds = new Set(jobs.filter(j => j.status === "closed").map(j => j.id));
  const myAssignedAll = tasks.filter(t => (Array.isArray(t.assignedTo) ? t.assignedTo.includes(user.id) : t.assignedTo === user.id) && !closedJobIds.has(t.jobId));
  // Only tasks for a job this crew member actually checked into today are
  // selectable — stops marking a task complete/worked-on for a job they
  // aren't physically at (billing pulls the job straight off the task).
  const my = myAssignedAll.filter(t => todayJobIds?.has(t.jobId));
  const today = localDate();
  const [checkedJob, setCheckedJob] = useState(null);
  const [gps, setGps] = useState(null);
  const { clockInSnapshot, clockOutSnapshot, consentModal: gpsConsentModal } = useGpsGate(lang);
  const [matModal, setMatModal] = useState(null);
  const [mat, setMat] = useState("");
  const [commentPanel, setCommentPanel] = useState(null); // taskId with the comment thread open
  const [commentText, setCommentText] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  // Job-level quick actions
  const [activePanel, setActivePanel] = useState(null); // { jobId, type: 'photo'|'receipt'|'issue' }
  const [photoType, setPhotoType] = useState("before");
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoSuccess, setPhotoSuccess] = useState(null);
  const [pendingJobPhoto, setPendingJobPhoto] = useState(null); // { dataUrl, sizeKB, jobId, type }
  const [jobPhotoNote, setJobPhotoNote] = useState("");
  const [rcForm, setRcForm] = useState({ store: "", amount: "", note: "", paidBy: "crew", dataUrl: null });
  const [rcBusy, setRcBusy] = useState(false);
  const [issueText, setIssueText] = useState(""); const [issueDataUrl, setIssueDataUrl] = useState(null); const [issueBusy, setIssueBusy] = useState(false);
  const issuePhotoRef = useRef();
  const photoRef = useRef();
  const rcPhotoRef = useRef();
  // ── Task-specific photo/receipt panels ──────────────────────────────
  const [taskPanel, setTaskPanel] = useState(null); // { taskId, jobId, type:'photo'|'receipt', photoType:'before' }
  const [taskRcForm, setTaskRcForm] = useState({ store: "", amount: "", note: "", paidBy: "crew", dataUrl: null });
  const [taskRcBusy, setTaskRcBusy] = useState(false);
  const [taskPhotoBusy, setTaskPhotoBusy] = useState(false);
  const [pendingPhoto, setPendingPhoto] = useState(null);
  const [photoNote, setPhotoNote] = useState("");
  const [savedCount, setSavedCount] = useState(0);
  const [crewLightbox, setCrewLightbox] = useState(null); // { dataUrl, note, type }
  const taskPhotoRef    = useRef();
  const taskPhotoCamRef = useRef();
  const taskRcPhotoRef  = useRef();
  const photoCamRef     = useRef();

  const PHOTO_TYPES = [
    { k: "before",  l: t.before,  c: "var(--orange)" },
    { k: "after",   l: t.after,   c: "var(--green)"  },
    { k: "concern", l: t.concern, c: "var(--red)"    },
  ];

  // Crew confirms the day's dispatch: "Got it" / "On my way" (the second
  // also texts the office so nobody has to call and ask).
  const ackDispatch = async (d, status) => {
    const at = new Date().toISOString();
    try { await sbPatch("field_dispatch", d.id, { ack_status: status, ack_at: at }); }
    catch { alert(lang === "es" ? "No se pudo enviar. Revisa tu señal e intenta otra vez." : "Didn't send — check your signal and try again."); return; }
    setDispatches?.(p => p.map(x => x.id === d.id ? { ...x, ackStatus: status, ackAt: at } : x));
    if (status === "on_my_way") {
      const n = (d.jobIds?.length || 0) + (d.customStops?.length || 0);
      const first = jobs.find(j => j.id === d.jobIds?.[0])?.name || (d.customStops?.[0] ? parseStop(d.customStops[0]).label : "");
      fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: settings?.adminPhone || "+12053699710", body: `🚚 ${user.name} is on the way${first ? ` to ${first}` : ""} (${n} stop${n !== 1 ? "s" : ""} today).` }) }).catch(() => {});
    }
  };

  const togglePanel = (jobId, type) => {
    if (activePanel?.jobId === jobId && activePanel?.type === type) {
      setActivePanel(null);
    } else {
      setActivePanel({ jobId, type });
      if (type === "receipt") setRcForm({ store: "", amount: "", note: "", paidBy: "crew", dataUrl: null });
    }
  };

  const captureJobPhoto = async (e) => {
    const file = e.target.files[0]; if (!file || !activePanel) return;
    setPhotoBusy(true);
    try {
      const { dataUrl, sizeKB } = await compressImage(file);
      setPendingJobPhoto({ dataUrl, sizeKB, jobId: activePanel.jobId, type: photoType });
      setJobPhotoNote("");
    } catch { alert("Could not process image. Try again."); }
    e.target.value = "";
    setPhotoBusy(false);
    setActivePanel(null); // close the type-picker panel, description modal takes over
  };

  const saveJobPhoto = async (note) => {
    if (!pendingJobPhoto) return;
    setPhotoBusy(true);
    const id = "p" + Date.now();
    const { dataUrl, sizeKB, jobId, type } = pendingJobPhoto;
    const dbType = type === "concern" ? "progress" : type;
    let storagePath = null;
    try { storagePath = await uploadToStorage(dataUrl, `${user.id}/${id}.jpg`, jobId, "photo"); } catch {}
    const photo = { id, dataUrl, type, taskId: null, jobId, crewId: user.id, sizeKB, note: note || "", date: new Date().toISOString() };
    setPhotos(p => [...p, photo]);
    const row = { id, data_url: storagePath ? mediaUrl(storagePath) : dataUrl, storage_path: storagePath, photo_type: dbType, task_id: null, job_id: jobId, crew_id: user.id, size_kb: sizeKB, note: note || null };
    try { await sbPost("field_photos", row); } catch { enqueue({ table: "field_photos", payload: row }); }
    setPendingJobPhoto(null);
    setJobPhotoNote("");
    setPhotoBusy(false);
    setPhotoSuccess(jobId);
    setTimeout(() => setPhotoSuccess(null), 3000);
  };

  const captureRcPhoto = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    e.target.value = "";
    let dataUrl;
    try { ({ dataUrl } = await compressImage(file, 1000, 0.6)); setRcForm(p => ({ ...p, dataUrl })); }
    catch { alert("Could not process image. Try again."); return; }
    setRcScanMsg(lang === "es" ? "Leyendo recibo…" : "Reading receipt…");
    setRcScanMsg(await scanIntoForm(dataUrl, setRcForm, lang));
  };

  const submitJobReceipt = async (jobId) => {
    if (!rcForm.store || !rcForm.amount) return;
    if (!confirmNotDuplicate(receipts, rcForm.store, rcForm.amount, lang)) return;
    setRcBusy(true);
    const id = "r" + Date.now();
    let storagePath = null;
    if (rcForm.dataUrl) { try { storagePath = await uploadToStorage(rcForm.dataUrl, `${user.id}/${id}.jpg`, jobId, "receipt"); } catch {} }
    const receipt = { id, dataUrl: rcForm.dataUrl, taskId: null, jobId, crewId: user.id, store: rcForm.store, amount: rcForm.amount, note: rcForm.note, paidBy: rcForm.paidBy, reimbursementStatus: rcForm.paidBy === "crew" ? "pending" : "na", createdAt: today };
    setReceipts(p => [...p, receipt]);
    const row = { id, data_url: storagePath ? mediaUrl(storagePath) : rcForm.dataUrl, storage_path: storagePath, task_id: null, job_id: jobId, crew_id: user.id, store: rcForm.store, amount: parseFloat(rcForm.amount) || 0, note: rcForm.note, paid_by: rcForm.paidBy, reimbursement_status: rcForm.paidBy === "crew" ? "pending" : "na", payment_method: rcForm.paidBy === "company" ? (rcForm.paymentMethod || null) : null };
    try { await sbPost("field_receipts", row); } catch { enqueue({ table: "field_receipts", payload: row }); }
    // GSM Builder sync
    const job = jobs.find(j => j.id === jobId);
    // Twilio notify admin of crew receipt
    if (rcForm.paidBy === "crew") {
      const msg = `[Field App] ${user.name} submitted a receipt needing reimbursement: ${rcForm.store} $${parseFloat(rcForm.amount).toFixed(2)} — ${job?.name || jobId}`;
      fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: "+12053699710", body: msg }) }).catch(() => {});
    }
    setRcForm({ store: "", amount: "", note: "", paidBy: "crew", dataUrl: null });
    setRcScanMsg("");
    setRcBusy(false);
    setActivePanel(null);
  };

  const removePhoto = async (photo) => {
    setPhotos(p => p.filter(x => x.id !== photo.id));
    try { await sbDelete("field_photos", photo.id); } catch {}
    if (photo.storagePath) { try { await deleteFromStorage(photo.storagePath); } catch {} }
  };

  const captureIssuePhoto = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try { const { dataUrl } = await compressImage(file, 1000, 0.6); setIssueDataUrl(dataUrl); }
    catch { alert("Could not process image. Try again."); }
    e.target.value = "";
  };

  const submitIssue = async (jobId) => {
    if (!issueText.trim() && !issueDataUrl) return;
    setIssueBusy(true);
    const logId = "l" + Date.now();
    const job = jobs.find(j => j.id === jobId);
    // Was prefixing a translated LABEL onto the untranslated body ("[Problema]
    // <English text>" for a Spanish reader) -- not a translation. Save the
    // prefixed text immediately (matches existing behavior/labels), then
    // backfill the real translated body into both fields, same pattern as
    // logOtherWorkGeneral.
    const enText = `[Issue] ${issueText}`;
    const esText = `[Problema] ${issueText}`;
    const weather = await getTodaysWeather(job);
    const log = { id: logId, en: enText, es: esText, weather, taskId: null, jobId, crewId: user.id, date: today };
    setLogs(p => [...p, log]);
    const row = { id: logId, text_en: enText, text_es: esText, weather, task_id: null, job_id: jobId, crew_id: user.id, log_date: today };
    try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
    if (settings?.gtKey) {
      try {
        const [enBody, esBody] = await Promise.all([
          translateText(issueText, "en", settings.gtKey),
          translateText(issueText, "es", settings.gtKey),
        ]);
        const fixedEn = `[Issue] ${enBody}`, fixedEs = `[Problema] ${esBody}`;
        setLogs(p => p.map(l => l.id === logId ? { ...l, en: fixedEn, es: fixedEs } : l));
        await sbPatch("field_logs", logId, { text_en: fixedEn, text_es: fixedEs });
      } catch {}
    }
    // Save photo if attached
    if (issueDataUrl) {
      const pid = "p" + Date.now();
      let storagePath = null;
      try { storagePath = await uploadToStorage(issueDataUrl, `${user.id}/${pid}.jpg`, jobId, "photo"); } catch {}
      const photo = { id: pid, dataUrl: issueDataUrl, type: "concern", taskId: null, jobId, crewId: user.id, sizeKB: 0, date: new Date().toISOString() };
      setPhotos(p => [...p, photo]);
      const prow = { id: pid, data_url: storagePath ? mediaUrl(storagePath) : issueDataUrl, storage_path: storagePath, photo_type: "progress", task_id: null, job_id: jobId, crew_id: user.id, size_kb: 0 };
      try { await sbPost("field_photos", prow); } catch { enqueue({ table: "field_photos", payload: prow }); }
    }
    // Twilio alert admin
    const msg = `⚠️ Field Issue — ${job?.name || jobId}\nWorker: ${user.name}\n"${issueText}"\nOpen app to review.`;
    fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: "+12053699710", body: msg }) }).catch(() => {});
    setIssueText(""); setIssueDataUrl(null); setIssueBusy(false);
    setActivePanel(null);
  };

  const toggle = async (id) => {
    const task = tasks.find(tk => tk.id === id);
    const next = task.status === "done" ? "pending" : "done";
    if (next === "done" && task.photoRequired && !photos.some(p => p.taskId === task.id)) {
      alert(lang === "es"
        ? "📷 Esta tarea requiere al menos una foto antes de marcarla como terminada."
        : "📷 This task requires at least one photo before marking it done.");
      return;
    }
    const openSteps = (task.checklist || []).filter(c => !c.done).length;
    if (next === "done" && openSteps && !window.confirm(lang === "es"
      ? `Faltan ${openSteps} paso(s) de la lista. ¿Marcar como terminada de todos modos?`
      : `${openSteps} checklist step${openSteps !== 1 ? "s are" : " is"} not checked. Mark done anyway?`)) return;
    const at = next === "done" ? new Date().toISOString() : null;
    setTasks(p => p.map(tk => tk.id === id ? { ...tk, status: next, completedAt: at } : tk));
    if (!await saveTaskStatus(id, { status: next, completed_at: at })) {
      setTasks(p => p.map(tk => tk.id === id ? { ...tk, status: task.status, completedAt: task.completedAt } : tk));
      return; // nothing goes in the log for a finish that did not save
    }
    if (next === "done") {
      const logId = "l" + Date.now();
      const enText = `${T.en.completedTask}: ${task.title}`;
      const esText = `${T.es.completedTask}: ${task.titleEs || task.title}`;
      const weather = await getTodaysWeather(jobs.find(j => j.id === task.jobId));
      const log = { id: logId, en: enText, es: esText, weather, taskId: id, jobId: task.jobId, crewId: user.id, date: today };
      setLogs(p => [...p, log]);
      const row = { id: logId, text_en: enText, text_es: esText, weather, task_id: id, job_id: task.jobId, crew_id: user.id, log_date: today };
      try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
      // GSM Builder sync
      const job = jobs.find(j => j.id === task.jobId);
    }
  };

  // Checklist step toggle (crew): saved straight to field_tasks.checklist.
  const toggleCheckItem = async (task, itemId) => {
    const next = (task.checklist || []).map(c => c.id === itemId
      ? { ...c, done: !c.done, doneBy: !c.done ? user.name : null, doneAt: !c.done ? new Date().toISOString() : null } : c);
    setTasks(p => p.map(tk => tk.id === task.id ? { ...tk, checklist: next } : tk));
    try { await sbPatch("field_tasks", task.id, { checklist: next }); }
    catch {
      setTasks(p => p.map(tk => tk.id === task.id ? { ...tk, checklist: task.checklist } : tk));
      alert(lang === "es" ? "No se guardó. Revisa tu señal." : "Didn't save — check your signal.");
    }
  };

  // Crew suggests a task the office should add.
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestText, setSuggestText] = useState("");
  const [suggestJob, setSuggestJob] = useState("");
  const [suggestBusy, setSuggestBusy] = useState(false);
  const submitSuggestion = async () => {
    const text = suggestText.trim();
    if (!text || !suggestJob || suggestBusy) return;
    setSuggestBusy(true);
    const logId = "l" + Date.now();
    const en = SUGGEST_PREFIX + text;
    const row = { id: logId, text_en: en, text_es: en, task_id: null, job_id: suggestJob, crew_id: user.id, log_date: today, resolved: false };
    setLogs(p => [...p, { id: logId, en, es: en, taskId: null, jobId: suggestJob, crewId: user.id, date: today, resolved: false }]);
    try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
    const jn = jobs.find(j => j.id === suggestJob)?.name || "job";
    fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: settings?.adminPhone || "+12053699710", body: `💡 ${user.name} suggests a task at ${jn}: "${text}" — review on the field app dashboard.` }) }).catch(() => {});
    setSuggestText(""); setSuggestJob(""); setSuggestBusy(false); setSuggestOpen(false);
    alert(lang === "es" ? "✓ Enviado a la oficina. ¡Gracias!" : "✓ Sent to the office. Thanks!");
  };

  // "Worked on this today" — logs progress without marking the task done.
  // Lets crew show hours spent on a multi-day task; admin/crew still marks it
  // complete separately via the checkbox above.
  const loggedWorkToday = (taskId) =>
    logs.some(l => l.taskId === taskId && l.crewId === user.id && l.date === today && l.en?.startsWith(`${T.en.workedOnTask}:`));

  const workedOnTask = async (task) => {
    if (loggedWorkToday(task.id) || task.status === "done") return;
    const logId = "l" + Date.now();
    const enText = `${T.en.workedOnTask}: ${task.title}`;
    const esText = `${T.es.workedOnTask}: ${task.titleEs || task.title}`;
    const weather = await getTodaysWeather(jobs.find(j => j.id === task.jobId));
    const log = { id: logId, en: enText, es: esText, weather, taskId: task.id, jobId: task.jobId, crewId: user.id, date: today };
    setLogs(p => [...p, log]);
    const row = { id: logId, text_en: enText, text_es: esText, weather, task_id: task.id, job_id: task.jobId, crew_id: user.id, log_date: today };
    try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
  };

  const submitMat = async (taskId) => {
    if (!mat.trim()) return;
    const tk = tasks.find(t => t.id === taskId);
    const job = jobs.find(j => j.id === tk?.jobId);
    const id = "m" + Date.now();
    const row = { id, task_id: taskId, job_id: tk?.jobId || null, crew_id: user.id, text_en: mat, text_es: null, fulfilled: false };
    try { await sbPost("field_material_requests", row); } catch { enqueue({ table: "field_material_requests", payload: row }); }
    // This was queuing silently -- office only found out by opening the app
    // and happening to check the Materials panel. Now alerts immediately,
    // same pattern as the issue-report SMS below.
    const adminPhone = settings?.adminPhone || "+12053699710";
    fnFetch("/.netlify/functions/send-sms", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: adminPhone, body: `🔧 Material needed — ${user.name} on ${job?.name || "job"}${tk ? ` (task: ${tk.title})` : ""}: "${mat}"` }),
    }).catch(() => {});
    setMat(""); setMatModal(null);
  };

  // Free-form comment/question thread on a task -- distinct from the
  // structured Materials request above. Always alerts the office by SMS
  // (crew shouldn't have to guess whether their note "counts" as urgent),
  // and stays visible on the task afterward for both sides, with the
  // office able to reply (admin_reply on this same field_logs row).
  const submitTaskComment = async (task) => {
    const text = commentText.trim();
    if (!text) return;
    setCommentBusy(true);
    const logId = "l" + Date.now();
    const job = jobs.find(j => j.id === task.jobId);
    const weather = await getTodaysWeather(job);
    const log = { id: logId, en: text, es: text, weather, taskId: task.id, jobId: task.jobId, crewId: user.id, date: today };
    setLogs(p => [...p, log]);
    const row = { id: logId, text_en: text, text_es: text, weather, task_id: task.id, job_id: task.jobId, crew_id: user.id, log_date: today };
    try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
    if (settings?.gtKey) {
      try {
        const es = await translateText(text, "es", settings.gtKey);
        setLogs(p => p.map(l => l.id === logId ? { ...l, es } : l));
        await sbPatch("field_logs", logId, { text_es: es });
      } catch {}
    }
    const adminPhone = settings?.adminPhone || "+12053699710";
    fnFetch("/.netlify/functions/send-sms", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: adminPhone, body: `💬 ${user.name} on task "${task.title}" (${job?.name || "job"}): "${text}"` }),
    }).catch(() => {});
    setCommentText(""); setCommentBusy(false);
  };

  // Language-aware task title helpers
  const tt  = task => lang === "es" ? (task.titleEs || task.title) : task.title;
  const tts = task => lang === "es" ? task.title : (task.titleEs || "");

  const captureTaskPhoto = async (e) => {
    const file = e.target.files[0]; if (!file || !taskPanel) return;
    setTaskPhotoBusy(true);
    try {
      const { dataUrl, sizeKB } = await compressImage(file);
      setPendingPhoto({ dataUrl, sizeKB });
      setPhotoNote("");
    } catch { alert("Could not process image. Try again."); }
    e.target.value = "";
    setTaskPhotoBusy(false);
  };

  const saveTaskPhoto = async (andDone = false) => {
    if (!pendingPhoto || !taskPanel) return;
    setTaskPhotoBusy(true);
    const id = "p" + Date.now();
    const ptype = taskPanel.photoType || "before";
    let storagePath = null;
    try { storagePath = await uploadToStorage(pendingPhoto.dataUrl, `${user.id}/${id}.jpg`, taskPanel.jobId, "photo"); } catch {}
    const photo = { id, dataUrl: pendingPhoto.dataUrl, type: ptype, taskId: taskPanel.taskId, jobId: taskPanel.jobId, crewId: user.id, sizeKB: pendingPhoto.sizeKB, note: photoNote, date: new Date().toISOString() };
    setPhotos(p => [...p, photo]);
    const row = { id, data_url: storagePath ? mediaUrl(storagePath) : pendingPhoto.dataUrl, storage_path: storagePath, photo_type: ptype, task_id: taskPanel.taskId, job_id: taskPanel.jobId, crew_id: user.id, size_kb: pendingPhoto.sizeKB, note: photoNote || null };
    try { await sbPost("field_photos", row); } catch { enqueue({ table: "field_photos", payload: row }); }
    setSavedCount(n => n + 1);
    setPendingPhoto(null);
    setPhotoNote("");
    setTaskPhotoBusy(false);
    if (andDone) {
      setTaskPanel(null);
      setSavedCount(0);
      setPhotoSuccess(taskPanel.jobId);
      setTimeout(() => setPhotoSuccess(null), 3000);
    }
  };

  const captureTaskRcPhoto = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    e.target.value = "";
    let dataUrl;
    try { ({ dataUrl } = await compressImage(file, 1000, 0.6)); setTaskRcForm(p => ({ ...p, dataUrl })); }
    catch { alert("Could not process image. Try again."); return; }
    setRcScanMsg(lang === "es" ? "Leyendo recibo…" : "Reading receipt…");
    setRcScanMsg(await scanIntoForm(dataUrl, setTaskRcForm, lang));
  };

  const submitTaskReceipt = async () => {
    if (!taskRcForm.store || !taskRcForm.amount || !taskPanel) return;
    if (!confirmNotDuplicate(receipts, taskRcForm.store, taskRcForm.amount, lang)) return;
    setTaskRcBusy(true);
    const id = "r" + Date.now();
    let storagePath = null;
    if (taskRcForm.dataUrl) { try { storagePath = await uploadToStorage(taskRcForm.dataUrl, `${user.id}/${id}.jpg`, taskPanel.jobId, "receipt"); } catch {} }
    const receipt = { id, dataUrl: taskRcForm.dataUrl, taskId: taskPanel.taskId, jobId: taskPanel.jobId, crewId: user.id, store: taskRcForm.store, amount: taskRcForm.amount, note: taskRcForm.note, paidBy: taskRcForm.paidBy, reimbursementStatus: taskRcForm.paidBy === "crew" ? "pending" : "na", createdAt: today };
    setReceipts(p => [...p, receipt]);
    const row = { id, data_url: storagePath ? mediaUrl(storagePath) : taskRcForm.dataUrl, storage_path: storagePath, task_id: taskPanel.taskId, job_id: taskPanel.jobId, crew_id: user.id, store: taskRcForm.store, amount: parseFloat(taskRcForm.amount) || 0, note: taskRcForm.note, paid_by: taskRcForm.paidBy, reimbursement_status: taskRcForm.paidBy === "crew" ? "pending" : "na", payment_method: taskRcForm.paidBy === "company" ? (taskRcForm.paymentMethod || null) : null };
    try { await sbPost("field_receipts", row); } catch { enqueue({ table: "field_receipts", payload: row }); }
    if (taskRcForm.paidBy === "crew") {
      const job = jobs.find(j => j.id === taskPanel.jobId);
      const msg = `[Field App] ${user.name} submitted a receipt: ${taskRcForm.store} $${parseFloat(taskRcForm.amount).toFixed(2)} — ${job?.name}`;
      fnFetch("/.netlify/functions/send-sms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: "+12053699710", body: msg }) }).catch(() => {});
    }
    setTaskRcForm({ store: "", amount: "", note: "", paidBy: "crew", dataUrl: null });
    setRcScanMsg("");
    setTaskRcBusy(false);
    setTaskPanel(null);
  };

  const st = task => task.status === "done" ? "done" : (task.dueDate && task.dueDate < today ? "overdue" : "pending");

  const [openCheckins, setOpenCheckins] = useState({}); // { jobId: checkinRecord }
  const [checkoutGate, setCheckoutGate] = useState(null); // { job, tasks } pending resolution before checkout

  // Load open check-ins from DB on mount so refresh doesn't lose state
  useEffect(() => {
    sbGet("field_checkins", `crew_id=eq.${user.id}&check_out=is.null`)
      .then(rows => {
        if (!rows?.length) return;
        const map = {};
        rows.forEach(r => {
          // Never invent a checkout time for yesterday's shift. Crew's
          // correction dialog in Crew() collects the actual time.
          if (r.work_date && r.work_date < today) return;
          map[r.job_id] = { id: r.id, jobId: r.job_id, checkIn: r.check_in };
        });
        setOpenCheckins(map);
      })
      .catch(() => {});
  }, [user.id]);
  useEffect(() => {
    const out = e => { const id = e.detail?.id; setOpenCheckins(p => { const n = { ...p }; for (const k of Object.keys(n)) if (n[k]?.id === id) delete n[k]; return n; }); };
    window.addEventListener("gsm-checkout-saved", out);
    return () => window.removeEventListener("gsm-checkout-saved", out);
  }, []);

  // GPS can take several seconds; a second tap during that wait used to
  // create a duplicate check-in (dozens of <60s-apart pairs in the data).
  const checkInBusy = useRef(false);
  const [checkingIn, setCheckingIn] = useState(null);
  // No location permission: { status, job } -> steps to turn it on, then retry.
  const [locBlock, setLocBlock] = useState(null);
  const [locBusy, setLocBusy] = useState(false);
  const turnOnAndRetry = async () => {
    if (!locBlock || locBusy) return;
    setLocBusy(true);
    try {
      if (locBlock.status !== "denied") {
        await saveGpsPref(user.id, consentPatch());
        window.dispatchEvent(new Event("gsm-gps-changed"));
      }
      if (locBlock.job) await checkIn(locBlock.job); else { setLocBlock(null); await newJobFromButton(); }
    } catch {
      alert(lang === "es" ? "No se guardó. Intenta de nuevo." : "Didn't save. Try again.");
    }
    setLocBusy(false);
  };
  // Morning text link (?clockin=1) opens straight to a check-in page.
  const [clockinPage, setClockinPage] = useState(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get("clockin") !== "1") return false;
      params.delete("clockin");
      window.history.replaceState(null, "", window.location.pathname + (params.toString() ? `?${params}` : ""));
      return true;
    } catch { return false; }
  });
  const [clockinOther, setClockinOther] = useState(false);
  const checkIn = async (job, opts = {}) => {
    if (checkInBusy.current || openCheckins[job.id]) return;
    checkInBusy.current = true;
    setCheckingIn(job.id);
    try { await doCheckIn(job, opts); } finally { checkInBusy.current = false; setCheckingIn(null); }
  };
  // Check in only at a job (Scott, Dec 11 2026). Away from every job:
  // "Are you at a new job location? / ¿Estás en un trabajo nuevo?"
  // Yes starts a new job at this spot (the office names it later); No = no check-in.
  const [sitePrompt, setSitePrompt] = useState(null); // { kind: "newJob"|"late"|"lateBlocked"|"confirmNew"|"driving"|"choose"|"notAllowed", loc, job, jobs, address }
  const [siteBusy, setSiteBusy] = useState(false);
  const [siteReason, setSiteReason] = useState("");
  const [lateJobId, setLateJobId] = useState("");
  const nj = NEW_JOB_TEXT[lang === "es" ? "es" : "en"];
  // GPS street address for this spot ("" when the lookup fails).
  const lookupAddress = async (loc) => {
    try {
      const r = await fnFetch("/.netlify/functions/job-reverse-geocode", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lat: loc.lat, lng: loc.lng }) });
      return (await r.json().catch(() => ({}))).address || "";
    } catch { return ""; }
  };
  // "The office sent me to a NEW job here" (Scott, Dec 16 2026): look up the
  // street address and ask again before any job is made.
  const confirmNewJob = async (loc) => {
    if (siteBusy) return;
    if (isDriving(loc)) { setSitePrompt({ kind: "driving" }); return; }
    setSiteBusy(true);
    const address = await lookupAddress(loc);
    setSiteBusy(false);
    setSiteReason("");
    setSitePrompt({ kind: "confirmNew", loc, address });
  };
  const startNewJob = async (loc, opts = {}) => {
    if (siteBusy) return;
    // Never start a job from the road (Dec 15 2026).
    if (isDriving(loc)) { setSitePrompt({ kind: "driving" }); return; }
    const reason = (opts.reason || "").trim();
    if (!reason) return;
    setSiteBusy(true);
    try {
      const address = opts.address != null ? opts.address : await lookupAddress(loc);
      // Typed in English or Spanish and kept as typed; the office Jobs page
      // shows it with the English under it (same as check-out notes).
      const row = await sbFetch("rpc/field_crew_start_new_job", { method: "POST", body: JSON.stringify({ p_lat: loc.lat, p_lng: loc.lng, p_address: address, p_note: reason }) });
      if (!row || !row.id) throw new Error("no_job");
      const job = fromJob(row);
      props.setJobs?.(p => p.some(j => j.id === job.id) ? p : [...p, job]);
      setSitePrompt(null);
      setSiteReason("");
      await checkIn(job, { loc, address });
    } catch {
      alert(nj.needSignal);
    }
    setSiteBusy(false);
  };
  // "New job location" button on the check-in page: tapping it is their yes.
  const newJobFromButton = async () => {
    if (siteBusy || checkInBusy.current) return;
    setSiteBusy(true);
    let loc;
    try { loc = await clockInSnapshot(user.id); } finally { setSiteBusy(false); }
    const decision = crewClockInDecision(loc.track ? loc.status : "ok");
    if (!decision.allow) { setLocBlock({ status: loc.status, job: null }); return; }
    if (loc.status !== "ok" || loc.lat == null) { alert(nj.needSignal); return; }
    const here = hereDecision(loc, jobs);
    if (here.kind === "choose") { setSitePrompt({ kind: "choose", loc, jobs: here.jobs }); return; }
    if (here.kind === "here") { await checkInHere(here.job, loc); return; }
    // Same reminder and question as a tap away from every job (Dec 15 2026).
    setSitePrompt({ kind: isDriving(loc) ? "driving" : "newJob", loc });
  };
  // The GPS spot decides the job (Scott, Dec 14): standing at another job's
  // spot checks in there, and the crew is told in both languages.
  const hereNotice = (job) => alert(`${NEW_JOB_TEXT.en.here(job.name)}\n${NEW_JOB_TEXT.es.here(job.name)}`);
  const checkInHere = async (job, loc) => { hereNotice(job); await checkIn(job, { loc }); };
  const doCheckIn = async (job, opts = {}) => {
    const loc = opts.loc || await clockInSnapshot(user.id);
    setGps(loc.status === "ok" ? { lat: loc.lat, lng: loc.lng } : null);
    // G.S. Masters crew must give location permission to clock in (Scott, Dec 9).
    const decision = crewClockInDecision(loc.track ? loc.status : "ok");
    if (!decision.allow) { setLocBlock({ status: loc.status, job }); return; }
    setLocBlock(null);
    // This is the tap-to-check-in path (no QR scan) -- distance was already
    // being computed for the on-site/off-site badge below but never
    // enforced, unlike the QR flow, which already hard-blocks at the same
    // QR_MAX_DIST_MI. That made this the one way to check in from anywhere
    // with no location check at all. Same threshold, same rule, both paths.
    // Dec 11 2026: away from the tapped job, offer the job they're standing
    // at, or ask whether this is a new job location (never a plain check-in).
    const site = siteDecision(loc, job, jobs);
    const siteDistance = site.dist;
    if (site.kind === "here") {
      hereNotice(site.job);
      if (openCheckins[site.job.id]) return;
      setCheckingIn(site.job.id);
      return doCheckIn(site.job, { ...opts, loc });
    }
    if (site.kind === "choose") { setSitePrompt({ kind: "choose", loc, jobs: site.jobs }); return; }
    if (site.kind === "newJob") { setSitePrompt({ kind: isDriving(loc) ? "driving" : "newJob", loc }); return; }
    // Two places in one day (Scott, Dec 12): still checked in at another job?
    // Check out there first with that job's own work screen, then check in here.
    const other = !opts.skipOtherOpen && Object.values(openCheckins).find(o => o && o.jobId !== job.id);
    if (other) {
      const otherJob = jobs.find(j => j.id === other.jobId) || { id: other.jobId, name: other.jobId };
      setCheckoutGate({ job: otherJob, tasks: checkoutTasksFor(tasks, otherJob.id, user.id), then: job, loc });
      return;
    }
    // The database may reject a specific crew member (expired auth/RLS),
    // even though another employee can clock in. Never present that failure
    // as a successful or offline check-in.
    let previous = [];
    try {
      previous = await sbGet("field_checkins", `crew_id=eq.${user.id}&job_id=eq.${job.id}&check_out=is.null&limit=1`);
    } catch (e) {
      if (e.status) {
        alert(checkinSaveMessage(e, lang));
        return;
      } // A network outage is handled by the offline queue below.
    }
    if (previous.length) {
      const ci = previous[0];
      setOpenCheckins(p => ({ ...p, [job.id]: { id: ci.id, jobId: job.id, checkIn: ci.check_in } }));
      setCheckedJob({ id: job.id, dist: siteDistance });
      setTodayJobIds?.(p => new Set([...p, job.id]));
      alert(lang === "es" ? "Ya tienes una entrada abierta en este trabajo." : "You are already checked in at this job.");
      return;
    }
    // 1 check-in per job every 3 hours (stops accidental double check-ins;
    // leaving for another job and coming back later is still fine).
    try {
      const recent = await recentCheckinSameJob(sbGet, user.id, job.id);
      if (recent) { alert(tooSoonMessage(recent.check_in, lang)); return; }
    } catch (e) {
      if (e.status) { alert(checkinSaveMessage(e, lang)); return; }
      // Offline: the database applies the same rule when the queued save syncs.
    }
    const now = new Date().toISOString();
    const id = "ci" + Date.now();
    const row = { id, crew_id: user.id, job_id: job.id, check_in: now, ...locInFields(loc), work_date: today };
    // A new job's check-in already has its street address from the GPS spot.
    if (opts.address) row.address_in = opts.address;
    let result;
    try {
      result = await saveCheckinOrQueue(row, sbPost, enqueue);
    } catch (e) {
      alert(checkinSaveMessage(e, lang));
      return;
    }
    setOpenCheckins(p => ({ ...p, [job.id]: { id, jobId: job.id, checkIn: now, pendingSync: result === "queued" } }));
    window.dispatchEvent(new CustomEvent("gsm-checkin-saved", { detail: { id, crewId: user.id, jobId: job.id, checkIn: now, date: today } }));
    setCheckedJob({ id: job.id, dist: siteDistance });
    // Unlock this job for work logging, even while an offline save is queued.
    setTodayJobIds?.(p => new Set([...p, job.id]));
    if (result === "queued") {
      alert(lang === "es"
        ? "Sin conexión: entrada pendiente de sincronizar. No está confirmada hasta volver la señal."
        : "No connection: check-in is pending sync, NOT yet confirmed by the office.");
    }
  };

  const checkOut = async (job, { actions, note, leftAt }, gateTasks = []) => {
    const open = openCheckins[job.id];
    if (!open) throw new Error("checkout_not_saved");
    const now = new Date();
    let patch;
    // After 5 PM: save the time they said they left, not the tap.
    if (leftAt) patch = enteredCheckoutPatch(leftAt, open.checkIn, now);
    else {
      const loc = await clockOutSnapshot(user.id);
      const hours = Math.round(((now - new Date(open.checkIn)) / 3600000) * 100) / 100;
      patch = { check_out: now.toISOString(), ...locOutFields(loc), hours };
    }
    await saveCheckoutTaskActions({ shiftId: open.id, crewId: user.id, jobId: job.id, date: today, tasks: gateTasks, actions, setTasks, setLogs });
    await props.submitCrewCheckout({ shift: { ...open, crewId: user.id, jobId: job.id }, note: checkoutLogText(actions, gateTasks, note), patch });
    setOpenCheckins(p => { const n = { ...p }; delete n[job.id]; return n; });
    setCheckedJob(null);
    setCheckoutGate(null);
  };

  // Prompt about unresolved tasks for THIS job on check-out — this is the
  // moment crew actually leave, so it's the real fix for forgotten task
  // logs (the account-level version in App() is a secondary safety net).
  // Opt-in only: never forces a claim on a task they didn't touch. Always
  // runs regardless of how long they were checked in — crew are paid by
  // the day, not the hour, so a quick in-then-out (e.g. fixing a forgotten
  // morning check-in) still needs the same task accounting as any other.
  const requestCheckOut = (job) => {
    setCheckoutGate({ job, tasks: checkoutTasksFor(tasks, job.id, user.id) });
  };
  const myRecurring = tasks.filter(t =>
    t.recurring && !closedJobIds.has(t.jobId)
  );
  const toggleRecurring = async (task) => {
    const doneToday = task.completedAt && localDateOf(task.completedAt) === today;
    const next = doneToday ? null : new Date().toISOString();
    setTasks(p => p.map(tk => tk.id === task.id ? { ...tk, completedAt: next } : tk));
    if (!await saveTaskStatus(task.id, { completed_at: next })) {
      setTasks(p => p.map(tk => tk.id === task.id ? { ...tk, completedAt: task.completedAt } : tk));
      return;
    }
    // Log completion to daily report
    if (!doneToday) {
      const logId = "l" + Date.now();
      const enText = `✓ Recurring: ${task.title}`;
      const esText = `✓ Recurrente: ${task.titleEs || task.title}`;
      const log = { id: logId, en: enText, es: esText, taskId: task.id, jobId: task.jobId, crewId: user.id, date: today };
      setLogs(p => [...p, log]);
      const row = { id: logId, text_en: enText, text_es: esText, task_id: task.id, job_id: task.jobId, crew_id: user.id, log_date: today };
      try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
    }
  };

  const crew24hCutoff = new Date(Date.now() - 24 * 3600000).toISOString();
  const myRegularVisible = my.filter(t => !t.recurring && (t.status !== "done" || !t.completedAt || t.completedAt >= crew24hCutoff));
  // Every active job is a valid clock-in destination, even with no assigned task.
  // Checked-in job tile is the FIRST tile (Scott); recurring tasks render
  // inside their own job's tile below, so they move with that job.
  const groups = jobs.filter(j => j.status !== "closed").map(j => j.id)
    .sort((a, b) => (openCheckins[b] ? 1 : 0) - (openCheckins[a] ? 1 : 0));

  // ── Check-in page (morning text link) ──
  const fmtClock = ts => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const es = lang === "es";
  const activeJobs = jobs.filter(j => j.status !== "closed");
  const todayDisp = dispatches?.find(d => d.crewId === user.id && d.date === today);
  const dispIds = (todayDisp?.jobIds || []).filter(id => activeJobs.some(j => j.id === id));
  const taskIds = [...new Set(myAssignedAll.filter(t => t.status !== "done").map(t => t.jobId))].filter(id => !dispIds.includes(id) && activeJobs.some(j => j.id === id));
  const suggestedIds = [...dispIds, ...taskIds];
  const suggestedJobs = suggestedIds.map(id => activeJobs.find(j => j.id === id));
  const otherJobs = activeJobs.filter(j => !suggestedIds.includes(j.id));
  const showOther = clockinOther || suggestedJobs.length === 0;
  const openNow = Object.values(openCheckins).find(o => o && !o.pendingSync) || Object.values(openCheckins)[0];
  const openNowJob = openNow ? jobs.find(j => j.id === openNow.jobId) : null;
  const jobButton = (job, big) => (
    <button key={job.id} data-testid={`clockin-${job.id}`} onClick={() => checkIn(job)} disabled={!!checkingIn}
      style={{ width: "100%", textAlign: "left", padding: big ? "18px 16px" : "13px 14px", marginBottom: 10, borderRadius: 12,
        border: big ? "2px solid var(--green)" : "1px solid var(--border)", background: big ? "rgba(16,185,129,.15)" : "var(--bg)",
        color: "var(--text)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
      <span>
        <span style={{ display: "block", fontWeight: 800, fontSize: big ? 17 : 15 }}>{job.name}</span>
        {job.address && <span className="muted" style={{ display: "block", fontSize: 12, marginTop: 2 }}>{job.address}</span>}
      </span>
      <span style={{ fontFamily: "'Barlow Condensed'", fontWeight: 800, fontSize: big ? 18 : 15, color: "var(--green)", whiteSpace: "nowrap" }}>
        {checkingIn === job.id ? <span className="spin" /> : (es ? "Registrar entrada" : "Check in")}
      </span>
    </button>
  );
  const clockinOverlay = clockinPage && (
    <div role="dialog" aria-label={es ? "Registrar entrada" : "Check in"} data-testid="clockin-page"
      style={{ position: "fixed", inset: 0, zIndex: 900, background: "var(--steel)", overflowY: "auto", padding: "20px 16px 40px" }}>
      <div style={{ maxWidth: 440, margin: "0 auto" }}>
        <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 26, fontWeight: 800, color: "var(--accent)" }}>
          {es ? `Buenos días, ${user.name.split(" ")[0]}` : `Good morning, ${user.name.split(" ")[0]}`}
        </div>
        {openNow ? (
          <div className="card" role="status" style={{ marginTop: 16, border: "1px solid var(--green)" }}>
            <div style={{ color: "var(--green)", fontWeight: 800, fontSize: 17 }}>✓ {es ? "Ya registraste tu entrada" : "You're checked in"}</div>
            <div style={{ fontSize: 14, marginTop: 6 }}>{openNowJob?.name || openNow.jobId} · {fmtClock(openNow.checkIn)}</div>
            {openNow.pendingSync && <div style={{ fontSize: 12, color: "var(--orange)", marginTop: 6 }}>{es ? "Pendiente de sincronizar. No está confirmada hasta volver la señal." : "Pending sync. Not confirmed until you have signal again."}</div>}
          </div>
        ) : (
          <>
            <p style={{ fontSize: 15, marginTop: 6, marginBottom: 6 }}>{es ? "Toca tu trabajo para registrar tu entrada." : "Tap your job to check in."}</p>
            <p className="muted" style={{ fontSize: 13, marginBottom: 16 }}>📍 {es ? "Tu teléfono pedirá tu ubicación. Confirma que estás en el trabajo." : "Your phone will ask for your location. It confirms you're on the job."}</p>
            {suggestedJobs.length > 0 && <div style={{ fontSize: 12, fontWeight: 700, color: "var(--silver)", marginBottom: 8, letterSpacing: .5 }}>{dispIds.length ? (es ? "HOY" : "TODAY") : (es ? "TUS TRABAJOS" : "YOUR JOBS")}</div>}
            {suggestedJobs.map((j, i) => jobButton(j, i === 0))}
            {!showOther && otherJobs.length > 0 && (
              <button className="btn btn-s" style={{ width: "100%", marginTop: 4 }} onClick={() => setClockinOther(true)}>{es ? "Otro trabajo" : "A different job"}</button>
            )}
            {showOther && otherJobs.length > 0 && <>
              {suggestedJobs.length > 0 && <div style={{ fontSize: 12, fontWeight: 700, color: "var(--silver)", margin: "14px 0 8px", letterSpacing: .5 }}>{es ? "OTROS TRABAJOS" : "OTHER JOBS"}</div>}
              {otherJobs.map(j => jobButton(j, suggestedJobs.length === 0 && otherJobs.length === 1))}
            </>}
            {activeJobs.length === 0 && <p className="muted">{es ? "No hay trabajos abiertos. Llama a la oficina." : "No open jobs right now. Call the office."}</p>}
            <button className="btn btn-s" data-testid="clockin-new-job" style={{ width: "100%", marginTop: 10 }} onClick={newJobFromButton} disabled={siteBusy || !!checkingIn}>
              {siteBusy ? <span className="spin" /> : `📍 ${nj.button}`}
            </button>
          </>
        )}
        <button className="btn btn-s" style={{ width: "100%", marginTop: 18 }} onClick={() => setClockinPage(false)}>
          {es ? "Ir a mis tareas" : "Go to my tasks"}
        </button>
      </div>
    </div>
  );
  const sitePromptModal = sitePrompt && (
    <div role="dialog" aria-label={nj.title} data-testid="site-prompt"
      style={{ position: "fixed", inset: 0, zIndex: 960, background: "rgba(0,0,0,.8)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ background: "var(--steel)", border: "2px solid var(--accent)", borderRadius: 16, padding: 22, maxWidth: 380, width: "100%" }}>
        {sitePrompt.kind === "newJob" && <>
          <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 22, fontWeight: 800, color: "var(--orange)", marginBottom: 2 }}>⛔ {NEW_JOB_TEXT.en.title}</div>
          <div style={{ fontSize: 15, fontWeight: 700, color: "var(--orange)", marginBottom: 8 }}>{NEW_JOB_TEXT.es.title}</div>
          <p style={{ fontSize: 14, marginBottom: 4 }}>{NEW_JOB_TEXT.en.body}</p>
          <p style={{ fontSize: 14, marginBottom: 14, color: "var(--silver)" }}>{NEW_JOB_TEXT.es.body}</p>
          <div style={{ fontSize: 18, fontWeight: 800, color: "var(--accent)" }}>{NEW_JOB_TEXT.en.question}</div>
          <div style={{ fontSize: 16, fontWeight: 700, color: "var(--accent)", marginBottom: 12 }}>{NEW_JOB_TEXT.es.question}</div>
          <button className="btn" data-testid="site-late" style={{ width: "100%", marginBottom: 8 }} disabled={siteBusy} onClick={() => { setLateJobId(""); setSitePrompt({ kind: "late", loc: sitePrompt.loc }); }}>
            {`${NEW_JOB_TEXT.en.late} / ${NEW_JOB_TEXT.es.late}`}
          </button>
          <button className="btn btn-s" data-testid="site-sent-new" style={{ width: "100%" }} disabled={siteBusy} onClick={() => confirmNewJob(sitePrompt.loc)}>
            {siteBusy ? <span className="spin" /> : `${NEW_JOB_TEXT.en.sentNew} / ${NEW_JOB_TEXT.es.sentNew}`}
          </button>
        </>}
        {sitePrompt.kind === "late" && <>
          <div style={{ fontSize: 17, fontWeight: 800, color: "var(--accent)" }}>{NEW_JOB_TEXT.en.pickJob}</div>
          <div style={{ fontSize: 15, fontWeight: 700, color: "var(--accent)", marginBottom: 10 }}>{NEW_JOB_TEXT.es.pickJob}</div>
          <select data-testid="site-late-job" className="inp" style={{ width: "100%", marginBottom: 12, padding: "10px 12px", fontSize: 16 }} value={lateJobId} onChange={e => setLateJobId(e.target.value)}>
            <option value="">{`${NEW_JOB_TEXT.en.pickJobNone} / ${NEW_JOB_TEXT.es.pickJobNone}`}</option>
            {jobs.filter(j => j && j.status !== "closed").map(j => <option key={j.id} value={j.id}>{j.name}</option>)}
          </select>
          <button className="btn" data-testid="site-late-ok" style={{ width: "100%", marginBottom: 8 }} disabled={!lateJobId} onClick={() => { const j = jobs.find(x => x.id === lateJobId); setSitePrompt({ kind: "lateBlocked", job: j || { name: lateJobId } }); }}>OK</button>
          <button className="btn btn-s" style={{ width: "100%" }} onClick={() => setSitePrompt(null)}>{`${NEW_JOB_TEXT.en.cancel} / ${NEW_JOB_TEXT.es.cancel}`}</button>
        </>}
        {sitePrompt.kind === "lateBlocked" && <>
          <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 22, fontWeight: 800, color: "var(--orange)", marginBottom: 6 }}>⛔</div>
          <p data-testid="site-late-blocked" style={{ fontSize: 15, fontWeight: 700, marginBottom: 6 }}>{NEW_JOB_TEXT.en.lateBlocked(sitePrompt.job.name)}</p>
          <p style={{ fontSize: 15, marginBottom: 14 }}>{NEW_JOB_TEXT.es.lateBlocked(sitePrompt.job.name)}</p>
          <button className="btn btn-s" style={{ width: "100%" }} onClick={() => setSitePrompt(null)}>OK</button>
        </>}
        {sitePrompt.kind === "confirmNew" && <>
          <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 22, fontWeight: 800, color: "var(--orange)" }}>{NEW_JOB_TEXT.en.confirmTitle}</div>
          <div style={{ fontSize: 16, fontWeight: 700, color: "var(--orange)", marginBottom: 8 }}>{NEW_JOB_TEXT.es.confirmTitle}</div>
          <p data-testid="site-confirm-body" style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>{NEW_JOB_TEXT.en.confirmBody(sitePrompt.address || NEW_JOB_TEXT.en.thisSpot)}</p>
          <p style={{ fontSize: 14, marginBottom: 12, color: "var(--silver)" }}>{NEW_JOB_TEXT.es.confirmBody(sitePrompt.address || NEW_JOB_TEXT.es.thisSpot)}</p>
          <label style={{ display: "block", fontSize: 14, fontWeight: 700, marginBottom: 4 }}>{`${NEW_JOB_TEXT.en.whoLabel} / ${NEW_JOB_TEXT.es.whoLabel}`}</label>
          <textarea data-testid="site-new-reason" className="inp" rows={3} maxLength={300} style={{ width: "100%", marginBottom: 12, fontSize: 16 }}
            placeholder={`${NEW_JOB_TEXT.en.whoPlaceholder} / ${NEW_JOB_TEXT.es.whoPlaceholder}`} value={siteReason} onChange={e => setSiteReason(e.target.value)} />
          <button className="btn" data-testid="site-new-yes" style={{ width: "100%", marginBottom: 8 }} disabled={siteBusy || siteReason.trim().length < 3} onClick={() => startNewJob(sitePrompt.loc, { address: sitePrompt.address, reason: siteReason })}>
            {siteBusy ? <span className="spin" /> : `${NEW_JOB_TEXT.en.yes} / ${NEW_JOB_TEXT.es.yes}`}
          </button>
          <button className="btn btn-s" data-testid="site-new-cancel" style={{ width: "100%" }} disabled={siteBusy} onClick={() => setSitePrompt(null)}>{`${NEW_JOB_TEXT.en.cancel} / ${NEW_JOB_TEXT.es.cancel}`}</button>
        </>}
        {sitePrompt.kind === "driving" && <>
          <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 22, fontWeight: 800, color: "var(--orange)", marginBottom: 6 }}>⛔ {NEW_JOB_TEXT.en.title}</div>
          <p data-testid="site-driving" style={{ fontSize: 15, fontWeight: 700, marginBottom: 6 }}>{NEW_JOB_TEXT.en.driving}</p>
          <p style={{ fontSize: 15, marginBottom: 14 }}>{NEW_JOB_TEXT.es.driving}</p>
          <button className="btn btn-s" style={{ width: "100%" }} onClick={() => setSitePrompt(null)}>OK</button>
        </>}
        {sitePrompt.kind === "nearOther" && <>
          <p style={{ fontSize: 16, fontWeight: 700, marginBottom: 14 }}>{nj.nearOther(sitePrompt.job.name)}</p>
          <button className="btn" data-testid="site-near-yes" style={{ width: "100%", marginBottom: 8 }} onClick={() => { const j = sitePrompt.job, l = sitePrompt.loc; setSitePrompt(null); checkIn(j, { loc: l }); }}>
            {lang === "es" ? "Registrar entrada" : "Check in"}
          </button>
          <button className="btn btn-s" style={{ width: "100%" }} onClick={() => setSitePrompt(null)}>{lang === "es" ? "Cancelar" : "Cancel"}</button>
        </>}
        {sitePrompt.kind === "choose" && <>
          <p style={{ fontSize: 16, fontWeight: 700, marginBottom: 4 }}>{NEW_JOB_TEXT.en.choose}</p>
          <p style={{ fontSize: 15, marginBottom: 14 }}>{NEW_JOB_TEXT.es.choose}</p>
          {sitePrompt.jobs.map(j => (
            <button key={j.id} className="btn" data-testid={`site-choose-${j.id}`} style={{ width: "100%", marginBottom: 8 }} onClick={() => { const l = sitePrompt.loc; setSitePrompt(null); checkIn(j, { loc: l }); }}>
              {j.name}
            </button>
          ))}
          <button className="btn btn-s" style={{ width: "100%" }} onClick={() => setSitePrompt(null)}>{lang === "es" ? "Cancelar" : "Cancel"}</button>
        </>}
        {sitePrompt.kind === "notAllowed" && <>
          <p style={{ fontSize: 15, fontWeight: 700, marginBottom: 6 }}>{NEW_JOB_TEXT.en.notAllowed}</p>
          <p style={{ fontSize: 15, marginBottom: 14 }}>{NEW_JOB_TEXT.es.notAllowed}</p>
          <button className="btn btn-s" style={{ width: "100%" }} onClick={() => setSitePrompt(null)}>OK</button>
        </>}
      </div>
    </div>
  );
  const locBlockModal = locBlock && (
    <div role="dialog" aria-label={es ? "Ubicación necesaria" : "Location needed"} data-testid="loc-block"
      style={{ position: "fixed", inset: 0, zIndex: 950, background: "rgba(0,0,0,.8)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ background: "var(--steel)", border: "2px solid var(--orange)", borderRadius: 16, padding: 22, maxWidth: 380, width: "100%", maxHeight: "90vh", overflowY: "auto" }}>
        <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 20, fontWeight: 800, color: "var(--orange)", marginBottom: 6 }}>
          📍 {es ? "Necesitas la ubicación para registrar tu entrada" : "Location is needed to check in"}
        </div>
        <p style={{ fontSize: 14, lineHeight: 1.45, marginBottom: 10 }}>{CONSENT_TEXT[es ? "es" : "en"].needed} {CONSENT_TEXT[es ? "es" : "en"].body}</p>
        <ol style={{ fontSize: 13, lineHeight: 1.5, paddingLeft: 18, marginBottom: 14 }}>
          {turnOnSteps(locBlock.status, es ? "es" : "en").map((step, i) => <li key={i} style={{ marginBottom: 4 }}>{step}</li>)}
        </ol>
        <button className="btn btn-p" style={{ width: "100%", marginBottom: 8 }} disabled={locBusy || !!checkingIn} onClick={turnOnAndRetry}>
          {locBusy || checkingIn ? <span className="spin" /> : locBlock.status === "denied" ? (es ? "Intentar otra vez" : "Try again") : (es ? "Acepto, encender ubicación" : "I agree, turn on location")}
        </button>
        <button className="btn btn-s" style={{ width: "100%" }} disabled={locBusy} onClick={() => setLocBlock(null)}>{es ? "Cerrar" : "Close"}</button>
      </div>
    </div>
  );

  return (
    <div>
      {gpsConsentModal}
      {clockinOverlay}
      {locBlockModal}
      {sitePromptModal}
      {/* shared hidden file inputs — separate cam/gallery to avoid iOS capture attr bug */}
      <input ref={photoRef}        type="file" accept="image/*" style={{ display: "none" }} onChange={captureJobPhoto} />
      <input ref={photoCamRef}     type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={captureJobPhoto} />
      <input ref={rcPhotoRef}      type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={captureRcPhoto} />
      <input ref={issuePhotoRef}   type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={captureIssuePhoto} />
      {/* task-specific file inputs */}
      <input ref={taskPhotoRef}    type="file" accept="image/*" style={{ display: "none" }} onChange={captureTaskPhoto} />
      <input ref={taskPhotoCamRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={captureTaskPhoto} />
      <input ref={taskRcPhotoRef}  type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={captureTaskRcPhoto} />

      {/* ── CLOCK IN / OUT — primary, first thing (Scott). Clock In opens
          the existing job picker: crew picks the job, GPS verifies.
          Clock Out opens the existing check-out gate. ── */}
      {openNow && openNowJob
        ? <button className="clock-hero clock-hero-out" onClick={() => requestCheckOut(openNowJob)}>
            {es ? "Registrar salida" : "Clock Out"}
            <span className="clock-hero-sub">{openNowJob.name} · {es ? "desde" : "since"} {fmtClock(openNow.checkIn)}</span>
          </button>
        : <button className="clock-hero clock-hero-in" onClick={() => setClockinPage(true)}>
            {es ? "Registrar entrada" : "Clock In"}
            <span className="clock-hero-sub">{es ? "Elige tu trabajo — el GPS confirma que estás ahí" : "Pick your job — GPS verifies you're there"}</span>
          </button>}
      <div className="scan-row">
        <button className="scan-btn" onClick={() => props.setTab?.("rec")}>🧾 {es ? "Escanear recibo" : "Scan receipt"}</button>
        <button className="scan-btn" onClick={() => props.setTab?.("rec")}>{es ? "Ingresar manual" : "Enter manually"}</button>
      </div>


      {/* ── WHERE TO GO TODAY (admin-dispatched) ── */}
      {(() => {
        const todayDispatch = dispatches?.find(d => d.crewId === user.id && d.date === today);
        const dispatchJobs = todayDispatch ? todayDispatch.jobIds.map(id => jobs.find(j => j.id === id)).filter(Boolean) : [];
        const customStops = todayDispatch?.customStops || [];
        if (!todayDispatch || (dispatchJobs.length === 0 && customStops.length === 0)) return null;
        return (
          <div style={{ marginBottom: 20, background: "linear-gradient(135deg,rgba(245,158,11,.1),rgba(59,130,246,.08))", border: "1px solid rgba(245,158,11,.3)", borderRadius: 14, padding: 16 }}>
            <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 16, fontWeight: 800, letterSpacing: 1, color: "var(--accent)", marginBottom: 12 }}>
              📍 {t.whereToGoToday}
            </div>
            {dispatchJobs.map((job, i) => (
              <div key={job.id} style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8, padding: "8px 12px", background: "rgba(0,0,0,.2)", borderRadius: 10, border: "1px solid rgba(245,158,11,.2)" }}>
                <span style={{ fontFamily: "'Barlow Condensed'", fontWeight: 800, color: "var(--accent)", fontSize: 18, width: 22, textAlign: "center" }}>{i + 1}</span>
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 700, fontSize: 15 }}>{job.name}</div>
                  {job.address && (
                    <a href={`https://maps.google.com/?q=${encodeURIComponent(job.address)}`} target="_blank" rel="noreferrer"
                      style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: "var(--sky2)", textDecoration: "none", marginTop: 2 }}>
                      <Icon n="pin" s={11} /> {job.address} — Navigate
                    </a>
                  )}
                </div>
              </div>
            ))}
            {customStops.map((s, i) => {
              const stop = parseStop(s);
              const gMapUrl = stop.address ? `https://maps.google.com/?q=${encodeURIComponent(stop.address)}` : null;
              const aMapUrl = stop.address ? `maps://maps.apple.com/?q=${encodeURIComponent(stop.address)}` : null;
              return (
                <div key={i} style={{ marginBottom: 8, padding: "10px 12px", background: "rgba(59,130,246,.08)", borderRadius: 10, border: "1px solid rgba(59,130,246,.2)" }}>
                  <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 4 }}>🛑 {stop.label}</div>
                  {stop.address && (
                    <div style={{ fontSize: 12, color: "var(--silver)", marginBottom: 6 }}>📍 {stop.address}</div>
                  )}
                  {gMapUrl && (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <a href={gMapUrl} target="_blank" rel="noreferrer"
                        style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "5px 12px", borderRadius: 8, background: "rgba(59,130,246,.2)", color: "var(--sky2)", fontSize: 12, fontWeight: 700, textDecoration: "none", border: "1px solid rgba(59,130,246,.35)" }}>
                        <Icon n="pin" s={13} /> {t.googleMaps}
                      </a>
                      <a href={aMapUrl} target="_blank" rel="noreferrer"
                        style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "5px 12px", borderRadius: 8, background: "rgba(59,130,246,.12)", color: "var(--sky2)", fontSize: 12, fontWeight: 700, textDecoration: "none", border: "1px solid rgba(59,130,246,.2)" }}>
                        <Icon n="pin" s={13} /> {t.appleMaps}
                      </a>
                    </div>
                  )}
                  {!stop.address && <div style={{ fontSize: 11, color: "var(--orange)" }}>{t.noAddressFile}</div>}
                </div>
              );
            })}
            <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap", alignItems: "center" }}>
              {todayDispatch.ackStatus === "on_my_way"
                ? <span style={{ color: "var(--green)", fontWeight: 700, fontSize: 13 }}>🚚 {lang === "es" ? "La oficina sabe que vas en camino" : "Office knows you're on the way"}</span>
                : <>
                    {todayDispatch.ackStatus === "seen"
                      ? <span style={{ color: "var(--green)", fontSize: 12, fontWeight: 700 }}>✓ {lang === "es" ? "Visto" : "Seen"}</span>
                      : <button className="btn btn-s btn-sm" onClick={() => ackDispatch(todayDispatch, "seen")}>👍 {lang === "es" ? "Entendido" : "Got it"}</button>}
                    <button className="btn btn-a btn-sm" onClick={() => ackDispatch(todayDispatch, "on_my_way")}>🚚 {lang === "es" ? "Voy en camino" : "On my way"}</button>
                  </>}
            </div>
          </div>
        );
      })()}

      <div style={{ marginBottom: 18 }}>
        <div className="flexb" style={{ gap: 8, flexWrap: "wrap" }}>
          <h2 className="h2">{lang === "es" ? `Hola, ${user.name.split(" ")[0]}` : `Hey, ${user.name.split(" ")[0]}`}</h2>
          <button className="btn btn-s btn-sm" onClick={() => setSuggestOpen(true)}>💡 {lang === "es" ? "Sugerir tarea" : "Suggest a task"}</button>
        </div>
        <p className="muted">{t.yourTasks}</p>
        {suggestOpen && (
          <div className="modal-bg" onClick={e => e.target === e.currentTarget && setSuggestOpen(false)}>
            <div className="modal">
              <div className="mt">💡 {lang === "es" ? "Sugerir una tarea" : "Suggest a task"}</div>
              <p className="muted" style={{ fontSize: 13, marginBottom: 12 }}>{lang === "es" ? "¿Viste algo que hay que hacer? La oficina lo revisa y lo convierte en tarea." : "Spotted something that needs doing? The office reviews it and turns it into a task."}</p>
              <div className="fg"><label className="fl">{lang === "es" ? "Trabajo" : "Job"}</label>
                <select className="fi" value={suggestJob} onChange={e => setSuggestJob(e.target.value)}>
                  <option value="">{t.choose}</option>
                  {jobs.filter(j => j.status !== "closed").map(j => <option key={j.id} value={j.id}>{j.name}</option>)}
                </select></div>
              <div className="fg"><label className="fl">{lang === "es" ? "¿Qué hay que hacer?" : "What needs doing?"}</label>
                <textarea className="fi" rows={3} value={suggestText} onChange={e => setSuggestText(e.target.value)} style={{ resize: "vertical", fontFamily: "inherit" }}
                  placeholder={lang === "es" ? "Ej: la cerca del lado norte está caída" : "e.g. North side silt fence is down"} /></div>
              <div className="macts">
                <button className="btn btn-s" onClick={() => setSuggestOpen(false)}>{lang === "es" ? "Cancelar" : "Cancel"}</button>
                <button className="btn btn-p" disabled={!suggestText.trim() || !suggestJob || suggestBusy} onClick={submitSuggestion}>{suggestBusy ? <span className="spin" /> : (lang === "es" ? "Enviar" : "Send")}</button>
              </div>
            </div>
          </div>
        )}
      </div>

      {groups.length === 0
        ? <div className="empty"><Icon n="check" s={48} c="var(--green)" /><p style={{ marginTop: 12 }}>{t.noTasks}</p></div>
        : groups.map(jid => {
          const job = jobs.find(j => j.id === jid);
          const jt = myRegularVisible.filter(t => t.jobId === jid).sort((a, b) => {
            // Unfinished tasks always float above ones already marked done.
            const aDone = a.status === "done", bDone = b.status === "done";
            if (aDone !== bDone) return aDone ? 1 : -1;
            // Urgent next, regardless of due date.
            const aUrgent = a.priority === "urgent", bUrgent = b.priority === "urgent";
            if (aUrgent !== bUrgent) return aUrgent ? -1 : 1;
            // Then soonest due date first — undated tasks sort last within their tier.
            const aDate = a.dueDate || "9999-99-99";
            const bDate = b.dueDate || "9999-99-99";
            if (aDate !== bDate) return aDate < bDate ? -1 : 1;
            return 0;
          });
          const ci = checkedJob?.id === jid;
          const panel = activePanel?.jobId === jid ? activePanel.type : null;
          const lockedTaskCount = todayJobIds && !todayJobIds.has(jid)
            ? myAssignedAll.filter(t => t.jobId === jid && (t.status !== "done" || !t.completedAt || t.completedAt >= crew24hCutoff)).length
            : 0;

          return <div key={jid} className={`jobsec${openCheckins[jid] ? " jobsec-clocked" : ""}`}>

            {/* ── Job header ── */}
            <div className="jobhead">
              <div>
                <div className="jobname">{job?.name}</div>
                {job?.address && (
                  <a href={`https://maps.google.com/?q=${encodeURIComponent(job.address)}`} target="_blank" rel="noreferrer"
                    style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "var(--sky2)", textDecoration: "none", marginTop: 2, padding: "2px 6px", background: "rgba(59,130,246,.12)", borderRadius: 6, border: "1px solid rgba(59,130,246,.25)" }}
                    onClick={e => e.stopPropagation()}>
                    <Icon n="pin" s={12} c="var(--sky2)" /> {job.address} — {t.navigate}
                  </a>
                )}
              </div>
              {/* Status only — no duplicate buttons in the tile (Scott).
                  Clock In/Out live on the one hero at the top. */}
              {openCheckins[jid] && props.pendingCheckoutIds?.has(openCheckins[jid].id)
                ? <span className="muted">{lang === "es" ? "Salida pendiente" : "Checkout pending"}</span>
                : openCheckins[jid]
                ? <span style={{ color: "var(--green)", fontWeight: 700, fontSize: 13, whiteSpace: "nowrap" }}>
                    ● {openCheckins[jid]?.pendingSync ? (lang === "es" ? "Sin confirmar" : "Pending sync") : (lang === "es" ? "Registrado" : "Clocked in")}
                  </span>
                : ci
                ? <span style={{ color: "var(--green)", fontWeight: 700, fontSize: 13, whiteSpace: "nowrap" }}>● {t.checkedIn}</span>
                : null
              }
            </div>

            {/* ── Recurring tasks stay with their job (Scott): inside this
                job's tile, never a separate tile above the checked-in job. ── */}
            {(() => {
              const jobRecurring = myRecurring.filter(t => t.jobId === jid);
              if (!jobRecurring.length) return null;
              const doneCount = jobRecurring.filter(t => t.completedAt && localDateOf(t.completedAt) === today).length;
              return (
                <div style={{ padding: "10px 12px", borderBottom: "1px solid rgba(245,158,11,.25)", background: "rgba(245,158,11,.05)" }}>
                  <div className="flexb" style={{ marginBottom: 8 }}>
                    <span style={{ fontWeight: 800, fontSize: 14, fontFamily: "'Barlow Condensed'" }}>🔁 {lang === "es" ? "Tareas Recurrentes" : "Recurring Tasks"}</span>
                    <span style={{ fontSize: 12, fontWeight: 700, color: doneCount === jobRecurring.length ? "var(--green)" : "var(--accent)", fontFamily: "'Barlow Condensed'" }}>{doneCount}/{jobRecurring.length} {lang === "es" ? "hoy" : "today"}</span>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {jobRecurring.map(task => {
                      const doneToday = task.completedAt && localDateOf(task.completedAt) === today;
                      return (
                        <div key={task.id} onClick={() => toggleRecurring(task)}
                          style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 12px", borderRadius: 10, cursor: "pointer",
                            background: doneToday ? "rgba(16,185,129,.1)" : "rgba(255,255,255,.04)",
                            border: `1px solid ${doneToday ? "rgba(16,185,129,.3)" : "var(--border)"}`, transition: ".15s" }}>
                          <div style={{ width: 26, height: 26, borderRadius: 6, flexShrink: 0,
                            border: `2px solid ${doneToday ? "var(--green)" : "var(--accent)"}`,
                            background: doneToday ? "var(--green)" : "transparent",
                            display: "flex", alignItems: "center", justifyContent: "center" }}>
                            {doneToday && <Icon n="check" s={14} c="#fff" />}
                          </div>
                          <div style={{ flex: 1, fontSize: 14, fontWeight: 600, color: doneToday ? "var(--slate)" : "var(--white)", textDecoration: doneToday ? "line-through" : "none" }}>
                            {lang === "es" && task.titleEs ? task.titleEs : task.title}
                          </div>
                          <div style={{ fontSize: 11, fontWeight: 700, color: doneToday ? "var(--green)" : "var(--slate)", fontFamily: "'Barlow Condensed'", flexShrink: 0 }}>
                            {doneToday ? (lang === "es" ? "HECHO" : "DONE") : (lang === "es" ? "PENDIENTE" : "PENDING")}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {/* ── Quick-action strip ── */}
            <div style={{ display: "flex", gap: 5, padding: "7px 12px", background: "rgba(0,0,0,.22)", borderBottom: "1px solid rgba(255,255,255,.04)", flexWrap: "wrap", alignItems: "center" }}>
              {PHOTO_TYPES.map(pt => (
                <button key={pt.k}
                  onClick={() => { setPhotoType(pt.k); togglePanel(jid, "photo"); }}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "5px 10px", borderRadius: 8,
                    fontSize: 11, fontWeight: 700, fontFamily: "'Barlow Condensed'", letterSpacing: .5, border: "none", cursor: "pointer",
                    background: panel === "photo" && photoType === pt.k ? `rgba(${pt.k==="before"?"249,115,22":pt.k==="after"?"16,185,129":"239,68,68"},.18)` : "rgba(255,255,255,.07)",
                    color: panel === "photo" && photoType === pt.k ? pt.c : "var(--silver)",
                    outline: panel === "photo" && photoType === pt.k ? `1px solid ${pt.c}` : "none" }}>
                  <Icon n="camera" s={12} /> {pt.l}
                </button>
              ))}
              <div style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                <button onClick={() => togglePanel(jid, "receipt")}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "5px 10px", borderRadius: 8,
                    fontSize: 11, fontWeight: 700, fontFamily: "'Barlow Condensed'", letterSpacing: .5, border: "none", cursor: "pointer",
                    background: panel === "receipt" ? "rgba(245,158,11,.18)" : "rgba(255,255,255,.07)",
                    color: panel === "receipt" ? "var(--accent)" : "var(--silver)",
                    outline: panel === "receipt" ? "1px solid var(--accent)" : "none" }}>
                  <Icon n="receipt" s={12} /> {lang === "es" ? "Recibo" : "Receipt"}
                </button>
                <button onClick={() => { setIssueText(""); setIssueDataUrl(null); togglePanel(jid, "issue"); }}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "5px 10px", borderRadius: 8,
                    fontSize: 11, fontWeight: 700, fontFamily: "'Barlow Condensed'", letterSpacing: .5, border: "none", cursor: "pointer",
                    background: panel === "issue" ? "rgba(239,68,68,.18)" : "rgba(255,255,255,.07)",
                    color: panel === "issue" ? "var(--red)" : "var(--silver)",
                    outline: panel === "issue" ? "1px solid var(--red)" : "none" }}>
                  ⚠ {t.flagIssue}
                </button>
              </div>
            </div>

            {/* ── Photo success flash ── */}
            {photoSuccess === jid && (
              <div style={{ padding: "6px 14px", background: "rgba(16,185,129,.15)", color: "var(--green)", fontSize: 12, fontWeight: 600, borderBottom: "1px solid rgba(16,185,129,.2)" }}>
                ✓ {t.photoSaved}
              </div>
            )}

            {/* ── Photo panel ── */}
            {panel === "photo" && (
              <div style={{ padding: "14px 16px", background: "rgba(8,15,22,.85)", borderBottom: "1px solid rgba(255,255,255,.06)" }}>
                <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
                  {PHOTO_TYPES.map(pt => (
                    <button key={pt.k} onClick={() => setPhotoType(pt.k)}
                      style={{ padding: "6px 12px", borderRadius: 8, border: `1px solid ${photoType === pt.k ? pt.c : "transparent"}`,
                        background: photoType === pt.k ? `rgba(${pt.k==="before"?"249,115,22":pt.k==="after"?"16,185,129":"239,68,68"},.18)` : "rgba(255,255,255,.06)",
                        color: photoType === pt.k ? pt.c : "var(--silver)", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "'Barlow Condensed'" }}>
                      {pt.l}
                    </button>
                  ))}
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <button className="btn btn-p" disabled={photoBusy}
                    onClick={() => photoCamRef.current?.click()}>
                    {photoBusy ? <span className="spin" /> : <><Icon n="camera" s={15} /> {t.takePhoto}</>}
                  </button>
                  <button className="btn btn-s" disabled={photoBusy}
                    onClick={() => openGallery(captureJobPhoto)}>
                    <Icon n="photo" s={15} /> {t.library}
                  </button>
                  <button onClick={() => setActivePanel(null)}
                    style={{ marginLeft: "auto", background: "none", border: "none", color: "var(--slate)", cursor: "pointer", fontSize: 18, lineHeight: 1 }}>✕</button>
                </div>
                <p style={{ fontSize: 11, color: "var(--slate)", marginTop: 8 }}>
                  {t.photoType}: {PHOTO_TYPES.find(p=>p.k===photoType)?.l} — {t.photoSaved.toLowerCase()}
                </p>
              </div>
            )}

            {/* ── Receipt panel ── */}
            {panel === "receipt" && (
              <div style={{ padding: "14px 16px", background: "rgba(8,15,22,.85)", borderBottom: "1px solid rgba(255,255,255,.06)" }}>
                
                <div style={{ display:"flex", gap:8, marginBottom:10, alignItems:"center" }}>
                  <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
                    {rcForm.dataUrl && <img src={rcForm.dataUrl} alt="receipt" style={{ width: 38, height: 38, objectFit: "cover", borderRadius: 6, border: "2px solid var(--green)" }} />}
                    <button className="btn btn-s btn-sm"
                      onClick={() => { rcPhotoRef.current?.setAttribute("capture","environment"); rcPhotoRef.current?.click(); }}>
                      <Icon n="camera" s={13} /> {rcForm.dataUrl ? t.retake : t.photo}
                    </button>
                  </div>
                </div>
                <div className="grid2" style={{ marginBottom: 10 }}>
                  <div><label className="fl">{t.store}</label>
                    <input className="fi" value={rcForm.store} onChange={e => setRcForm(p => ({ ...p, store: e.target.value }))} placeholder="Home Depot" style={{ padding: "9px 12px" }} /></div>
                  <div><label className="fl">{t.amount} ($)</label>
                    <input className="fi" type="number" value={rcForm.amount} onChange={e => setRcForm(p => ({ ...p, amount: e.target.value }))} placeholder="0.00" style={{ padding: "9px 12px" }} /></div>
                </div>
                <div style={{ marginBottom: 10 }}><label className="fl">{t.notes}</label>
                  <input className="fi" value={rcForm.note} onChange={e => setRcForm(p => ({ ...p, note: e.target.value }))} placeholder={t.whatBought} style={{ padding: "9px 12px" }} /></div>
                <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap", alignItems: "center" }}>
                  <button className={`btn btn-sm ${rcForm.paidBy === "crew" ? "btn-a" : "btn-s"}`} onClick={() => setRcForm(p => ({ ...p, paidBy: "crew" }))}>
                    {t.iPaid}
                  </button>
                  <button className={`btn btn-sm ${rcForm.paidBy === "company" ? "btn-p" : "btn-s"}`} onClick={() => setRcForm(p => ({ ...p, paidBy: "company" }))}>
                    {t.companyPaid}
                  </button>
                </div>
                {rcScanMsg && <p style={{ fontSize: 11, color: rcScanMsg.startsWith("✓") ? "var(--green)" : "var(--slate)", marginBottom: 8 }}>{rcScanMsg}</p>}
                {rcForm.paidBy === "company" && <CardField value={rcForm.paymentMethod} onChange={v => setRcForm(p => ({ ...p, paymentMethod: v }))} receipts={receipts} lang={lang} compact />}
                {rcForm.paidBy === "crew" && (
                  <p style={{ fontSize: 11, color: "var(--orange)", marginBottom: 10 }}>
                    ⚠ {t.flaggedReimb}
                  </p>
                )}
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-p" style={{ flex: 1 }}
                    disabled={!rcForm.store || !rcForm.amount || rcBusy}
                    onClick={() => submitJobReceipt(jid)}>
                    {rcBusy ? <span className="spin" /> : <><Icon n="check" s={15} /> {t.submitReceipt}</>}
                  </button>
                  <button onClick={() => setActivePanel(null)}
                    style={{ background: "none", border: "none", color: "var(--slate)", cursor: "pointer", fontSize: 18, padding: "0 8px" }}>✕</button>
                </div>
              </div>
            )}

            {/* ── Issue / question panel ── */}
            {panel === "issue" && (
              <div style={{ padding: "14px 16px", background: "rgba(8,15,22,.85)", borderBottom: "1px solid rgba(239,68,68,.2)" }}>
                <div style={{ fontFamily: "'Barlow Condensed'", fontSize: 14, fontWeight: 700, color: "var(--red)", marginBottom: 10 }}>
                  ⚠ {t.reportIssue} — {t.alertsAdmin}
                </div>
                <div style={{ marginBottom: 10 }}>
                  <textarea className="fi" rows={3} value={issueText} onChange={e => setIssueText(e.target.value)}
                    placeholder={t.describeIssue} />
                </div>
                <div style={{ display: "flex", gap: 8, marginBottom: 12, alignItems: "center" }}>
                  {issueDataUrl
                    ? <img src={issueDataUrl} alt="issue" style={{ width: 48, height: 48, objectFit: "cover", borderRadius: 6, border: "2px solid var(--red)" }} />
                    : null}
                  <button className="btn btn-s btn-sm" onClick={() => issuePhotoRef.current?.click()}>
                    <Icon n="camera" s={13} /> {issueDataUrl ? t.retake : t.attachPhoto}
                  </button>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-full" style={{ flex: 1, background: "linear-gradient(135deg,#dc2626,var(--red))", color: "#fff", justifyContent: "center" }}
                    disabled={(!issueText.trim() && !issueDataUrl) || issueBusy}
                    onClick={() => submitIssue(jid)}>
                    {issueBusy ? <span className="spin" /> : <><Icon n="check" s={15} /> {t.sendToAdmin}</>}
                  </button>
                  <button onClick={() => setActivePanel(null)}
                    style={{ background: "none", border: "none", color: "var(--slate)", cursor: "pointer", fontSize: 18, padding: "0 8px" }}>✕</button>
                </div>
              </div>
            )}

            {/* ── GPS distance banner ── */}
            {ci && checkedJob.dist != null && (
              <div style={{ padding: "6px 18px", fontSize: 12, color: checkedJob.dist < 0.5 ? "var(--green)" : "var(--orange)", background: "rgba(0,0,0,.2)" }}>
                📍 {checkedJob.dist < 0.5 ? t.onSite : `${checkedJob.dist.toFixed(1)} mi ${t.fromSite}`}
              </div>
            )}

            {/* ── Locked tasks notice — assigned here, but not checked in today ── */}
            {lockedTaskCount > 0 && (
              <div style={{ padding: "8px 18px", fontSize: 12, color: "var(--amber2)", background: "rgba(0,0,0,.15)" }}>
                🔒 {lockedTaskCount} task{lockedTaskCount !== 1 ? "s" : ""} assigned here — check in above to work on {lockedTaskCount !== 1 ? "them" : "it"}.
              </div>
            )}

            {/* ── Task rows ── */}
            <div className="jobbody">{jt.map(task => {
              const s = st(task);
              const tp = taskPanel?.taskId === task.id ? taskPanel.type : null;
              const TPTYPES = [
                { k: "before", l: t.before, c: "var(--orange)" },
                { k: "after",  l: t.after,  c: "var(--green)"  },
                { k: "concern",l: t.concern,c: "var(--red)"    },
              ];
              const rowCls = `trow${task.recurring ? " trow-recurring" : task.priority === "urgent" ? " trow-urgent" : ""}`;
              return (
                <div key={task.id}>
                  {/* ── Row ── */}
                  <div className={rowCls}>
                    <div className="tchk"><input type="checkbox" checked={task.status === "done"} onChange={() => toggle(task.id)} /></div>
                    <div className="tinfo">
                      <div className="ten" style={{ textDecoration: task.status === "done" ? "line-through" : "none", opacity: task.status === "done" ? .6 : 1 }}>
                        {task.recurring && <span style={{ fontSize: 11, marginRight: 4 }}>🔁</span>}
                        {tt(task)}
                      </div>
                      <div className="tmeta">
                        {task.recurring && <span className="tag tag-recurring">{lang === "es" ? "Recurrente" : "Recurring"}</span>}
                        {task.priority === "urgent" && <span className="tag tag-urgent">⚡ {lang === "es" ? "Urgente" : "Urgent"}</span>}
                        <span className={`tag tag-${s}`}>{t[s]}</span>
                        {task.dueDate && <span className="tag" style={{ background: "rgba(255,255,255,.06)", color: "var(--silver)" }}>{task.dueDate}</span>}
                        {task.photoRequired && !photos.some(p => p.taskId === task.id) && task.status !== "done" && <span className="tag" style={{ background: "rgba(249,115,22,.15)", color: "var(--orange)", border: "1px solid rgba(249,115,22,.35)" }}>📷 {lang === "es" ? "Foto requerida" : "Photo required"}</span>}
                        {task.status !== "done" && loggedWorkToday(task.id) && <span className="tag" style={{ background: "rgba(16,185,129,.15)", color: "var(--green)", border: "1px solid rgba(16,185,129,.35)" }}>🔧 {t.loggedToday}</span>}
                        {task.status === "done" && taskSignoff(signoffs, task.id) && <span className="tag tag-done">✅ {lang === "es" ? "Verificada" : "Verified"}</span>}
                      </div>
                      {(task.checklist || []).length > 0 && (
                        <div style={{ marginTop: 6 }}>
                          {task.checklist.map(c => (
                            <label key={c.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", fontSize: 13, cursor: "pointer" }}>
                              <input type="checkbox" checked={!!c.done} onChange={() => toggleCheckItem(task, c.id)} style={{ width: 18, height: 18, accentColor: "var(--green)", flexShrink: 0 }} />
                              <span style={{ textDecoration: c.done ? "line-through" : "none", opacity: c.done ? .6 : 1 }}>{c.text}</span>
                            </label>
                          ))}
                        </div>
                      )}
                      {task.notes && (
                        <div style={{ marginTop: 6, padding: "6px 10px", background: "rgba(245,158,11,.08)", border: "1px solid rgba(245,158,11,.25)", borderRadius: 6, fontSize: 12 }}>
                          📝 {lang === "es" && task.notesEs ? task.notesEs : task.notes}
                        </div>
                      )}
                    </div>
                    {/* Icon-only, unlabeled, 7-9px padding -- too small and
                        too cryptic to tap confidently on a phone (title
                        tooltips don't even show on touch devices). Bumped to
                        a real touch target size with more breathing room
                        between buttons and a real aria-label per button --
                        same onClick handlers, same behavior, just usable. */}
                    <div className="tact" style={{ gap: 8 }}>
                      {task.status !== "done" && (
                        <button aria-label={t.workedToday} title={t.workedToday} disabled={loggedWorkToday(task.id)}
                          onClick={() => workedOnTask(task)}
                          style={{ minWidth: 40, minHeight: 40, padding:"9px 11px", borderRadius:10, border:"none", cursor: loggedWorkToday(task.id) ? "default" : "pointer", fontSize:17,
                            background: loggedWorkToday(task.id) ? "rgba(16,185,129,.15)" : "rgba(255,255,255,.08)",
                            color: loggedWorkToday(task.id) ? "var(--green)" : "var(--slate)" }}>
                          {loggedWorkToday(task.id) ? "✅" : "🔧"}
                        </button>
                      )}
                      <button aria-label={t.photoFor + " " + tt(task)} title={t.photoFor + " " + tt(task)}
                        onClick={() => { const closing = taskPanel?.taskId === task.id && taskPanel?.type === "photo"; setTaskPanel(closing ? null : { taskId: task.id, jobId: task.jobId, type: "photo", photoType: "before" }); if (closing) { setPendingPhoto(null); setSavedCount(0); } }}
                        style={{ minWidth: 40, minHeight: 40, padding:"9px 11px", borderRadius:10, border:"none", cursor:"pointer", fontSize:17,
                          background: tp === "photo" ? "rgba(249,115,22,.2)" : "rgba(255,255,255,.08)",
                          color: tp === "photo" ? "var(--orange)" : "var(--slate)" }}>📷</button>
                      <button aria-label={t.receiptFor + " " + tt(task)} title={t.receiptFor + " " + tt(task)}
                        onClick={() => { setTaskPanel(p => p?.taskId === task.id && p.type === "receipt" ? null : { taskId: task.id, jobId: task.jobId, type: "receipt" }); setTaskRcForm({ store:"",amount:"",note:"",paidBy:"crew",dataUrl:null }); }}
                        style={{ minWidth: 40, minHeight: 40, padding:"9px 11px", borderRadius:10, border:"none", cursor:"pointer", fontSize:17,
                          background: tp === "receipt" ? "rgba(245,158,11,.2)" : "rgba(255,255,255,.08)",
                          color: tp === "receipt" ? "var(--accent)" : "var(--slate)" }}>🧾</button>
                      <button className="btn btn-s btn-sm btn-ic" aria-label={t.materials} title={t.materials} onClick={() => setMatModal(task.id)}
                        style={{ minWidth: 40, minHeight: 40 }}><Icon n="tools" s={16} /></button>
                      <button aria-label={lang === "es" ? "Comentarios" : "Comments"} title={lang === "es" ? "Comentarios" : "Comments"}
                        onClick={() => setCommentPanel(p => p === task.id ? null : task.id)}
                        style={{ minWidth: 40, minHeight: 40, padding:"9px 11px", borderRadius:10, border:"none", cursor:"pointer", fontSize:17,
                          background: commentPanel === task.id ? "rgba(59,130,246,.2)" : "rgba(255,255,255,.08)",
                          color: commentPanel === task.id ? "var(--sky2)" : "var(--slate)" }}>💬</button>
                    </div>
                  </div>

                  {/* ── Task comments panel — free-form notes/questions to admin ── */}
                  {commentPanel === task.id && (() => {
                    const thread = logs.filter(l => l.taskId === task.id && !/^(?:Worked on|Completed): /.test(l.en || "")).sort((a,b) => (a.date||"").localeCompare(b.date||""));
                    return (
                      <div style={{ padding:"12px 16px", background:"rgba(8,15,22,.92)", borderBottom:"1px solid rgba(255,255,255,.06)" }}>
                        <div style={{ fontSize:12, color:"var(--sky2)", fontWeight:700, marginBottom:8 }}>
                          💬 {lang === "es" ? "Comentarios sobre esta tarea" : "Comments on this task"}
                        </div>
                        {thread.length === 0
                          ? <div className="muted" style={{ fontSize:12, marginBottom:10 }}>{lang === "es" ? "Sin comentarios todavía." : "No comments yet."}</div>
                          : <div style={{ marginBottom:10 }}>
                              {thread.map(l => (
                                <div key={l.id} style={{ marginBottom:8, padding:"8px 10px", background:"rgba(255,255,255,.04)", borderRadius:8 }}>
                                  <div style={{ fontSize:11, color:"var(--slate)", marginBottom:2 }}>{users.find(u=>u.id===l.crewId)?.name?.split(" ")[0] || l.crewId} · {l.date}</div>
                                  <div style={{ fontSize:13 }}>{lang === "es" && l.es ? l.es : l.en}</div>
                                  {l.adminReply && (
                                    <div style={{ marginTop:6, padding:"6px 8px", background:"rgba(16,185,129,.1)", borderRadius:6, fontSize:12 }}>
                                      <strong style={{ color:"var(--green)" }}>{lang === "es" ? "Respuesta de oficina:" : "Office replied:"}</strong> {l.adminReply}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                        }
                        <div style={{ display:"flex", gap:8 }}>
                          <input className="fi" value={commentText} onChange={e => setCommentText(e.target.value)}
                            placeholder={lang === "es" ? "Pregunta, comentario, o lo que necesites..." : "Question, comment, or what you need..."}
                            style={{ flex:1, padding:"9px 12px" }} onKeyDown={e => e.key === "Enter" && submitTaskComment(task)} />
                          <button className="btn btn-p btn-sm" disabled={commentBusy || !commentText.trim()} onClick={() => submitTaskComment(task)}>
                            {commentBusy ? <span className="spin"/> : (lang === "es" ? "Enviar" : "Send")}
                          </button>
                        </div>
                        <div style={{ fontSize:10, color:"var(--slate)", marginTop:6 }}>{lang === "es" ? "Esto notifica a la oficina de inmediato." : "This alerts the office immediately."}</div>
                      </div>
                    );
                  })()}

                  {/* ── Task photo panel ── */}
                  {tp === "photo" && (
                    <div style={{ padding:"14px 16px", background:"rgba(8,15,22,.92)", borderBottom:"1px solid rgba(255,255,255,.06)" }}>
                      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:10 }}>
                        <div style={{ fontSize:12, color:"var(--orange)", fontWeight:700 }}>
                          📷 {t.photoFor} <span style={{ color:"var(--white)" }}>{tt(task)}</span>
                        </div>
                        <button onClick={() => { setTaskPanel(null); setPendingPhoto(null); setSavedCount(0); }}
                          style={{ background:"none", border:"none", color:"var(--slate)", cursor:"pointer", fontSize:18 }}>✕</button>
                      </div>

                      {/* Saved count badge */}
                      {savedCount > 0 && (
                        <div style={{ marginBottom:8, padding:"4px 10px", background:"rgba(16,185,129,.15)", borderRadius:8, fontSize:12, color:"var(--green)", fontWeight:600 }}>
                          ✓ {savedCount} {lang==="es"?"foto(s) guardada(s)":"photo(s) saved"} — {lang==="es"?"agrega más o cierra":"add more or close"}
                        </div>
                      )}

                      {/* STEP 1: no pending photo — show type picker + camera/library buttons */}
                      {!pendingPhoto && (
                        <>
                          <div style={{ display:"flex", gap:6, marginBottom:12 }}>
                            {TPTYPES.map(pt => (
                              <button key={pt.k} onClick={() => setTaskPanel(p => ({ ...p, photoType: pt.k }))}
                                style={{ flex:1, padding:"7px 8px", borderRadius:8, border:`1px solid ${taskPanel?.photoType===pt.k?pt.c:"rgba(255,255,255,.1)"}`,
                                  background: taskPanel?.photoType===pt.k?`rgba(${pt.k==="before"?"249,115,22":pt.k==="after"?"16,185,129":"239,68,68"},.18)`:"rgba(255,255,255,.05)",
                                  color: taskPanel?.photoType===pt.k?pt.c:"var(--silver)", fontSize:12, fontWeight:700, cursor:"pointer", textAlign:"center" }}>
                                {pt.l}
                              </button>
                            ))}
                          </div>
                          <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:10 }}>
                            <button className="btn btn-p" style={{ justifyContent:"center", padding:"14px 10px", fontSize:15 }}
                              disabled={taskPhotoBusy}
                              onClick={() => taskPhotoCamRef.current?.click()}>
                              {taskPhotoBusy ? <span className="spin"/> : <><Icon n="camera" s={18}/><br/><span style={{ fontSize:11, marginTop:4, display:"block" }}>{t.takePhoto}<br/>{lang==="es"?"(Abrir Cámara)":"(Open Camera)"}</span></>}
                            </button>
                            <button className="btn btn-s" style={{ justifyContent:"center", padding:"14px 10px", fontSize:15 }}
                              disabled={taskPhotoBusy}
                              onClick={() => openGallery(captureTaskPhoto)}>
                              <Icon n="photo" s={18}/><br/><span style={{ fontSize:11, marginTop:4, display:"block" }}>{t.library}<br/>{lang==="es"?"(Elegir Archivo)":"(Choose File)"}</span>
                            </button>
                          </div>
                        </>
                      )}

                      {/* STEP 2: photo captured — show preview + description input */}
                      {pendingPhoto && (
                        <>
                          <div style={{ display:"flex", gap:12, marginBottom:12, alignItems:"flex-start" }}>
                            <img src={pendingPhoto.dataUrl} alt="preview"
                              style={{ width:90, height:90, objectFit:"cover", borderRadius:10, border:"2px solid var(--orange)", flexShrink:0 }} />
                            <div style={{ flex:1 }}>
                              <label className="fl" style={{ marginBottom:4 }}>{lang==="es"?"¿Qué muestra esta foto?":"What does this photo show?"}</label>
                              <textarea className="fi" rows={3}
                                value={photoNote} onChange={e => setPhotoNote(e.target.value)}
                                placeholder={lang==="es"?"ej. Grieta en la pared norte, progreso del techo...":"e.g. Crack on north wall, roof progress..."}
                                style={{ padding:"8px 12px", resize:"none" }}
                                autoFocus />
                            </div>
                          </div>
                          <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:8 }}>
                            <button className="btn btn-p" disabled={taskPhotoBusy} onClick={() => saveTaskPhoto(false)}
                              style={{ justifyContent:"center", fontSize:13 }}>
                              {taskPhotoBusy ? <span className="spin"/> : <>{lang==="es"?"💾 Guardar + Otra Foto":"💾 Save + Take Another"}</>}
                            </button>
                            <button className="btn btn-g" disabled={taskPhotoBusy} onClick={() => saveTaskPhoto(true)}
                              style={{ justifyContent:"center", fontSize:13 }}>
                              {taskPhotoBusy ? <span className="spin"/> : <>{lang==="es"?"✓ Guardar y Listo":"✓ Save & Done"}</>}
                            </button>
                          </div>
                          <button onClick={() => { setPendingPhoto(null); setPhotoNote(""); }}
                            style={{ marginTop:8, background:"none", border:"none", color:"var(--slate)", cursor:"pointer", fontSize:12, textDecoration:"underline" }}>
                            {lang==="es"?"✕ Descartar foto":"✕ Discard this photo"}
                          </button>
                        </>
                      )}
                    </div>
                  )}

                  {/* ── Task photo thumbnails ── */}
                  {(() => {
                    const taskPhotos = photos.filter(p => p.taskId === task.id);
                    if (!taskPhotos.length) return null;
                    return (
                      <div style={{ display:"flex", gap:10, flexWrap:"wrap", padding:"10px 14px", background:"rgba(0,0,0,.18)", borderBottom:"1px solid rgba(255,255,255,.04)" }}>
                        {taskPhotos.map((p, i) => (
                          <div key={i} style={{ display:"flex", flexDirection:"column", width:64, flexShrink:0 }}>
                            <div style={{ position:"relative", width:64, height:64, borderRadius:8, overflow:"hidden",
                              border:`2px solid ${p.type==="before"?"var(--orange)":p.type==="after"?"var(--green)":p.type==="reference"?"var(--sky2)":"var(--red)"}` }}>
                              <div onClick={() => setCrewLightbox(p)} style={{ width:"100%", height:"100%", cursor:"zoom-in" }}>
                                {p.dataUrl
                                  ? <img src={p.dataUrl} alt={p.type} style={{ width:"100%", height:"100%", objectFit:"cover" }} />
                                  : <div style={{ width:"100%", height:"100%", display:"flex", alignItems:"center", justifyContent:"center" }}><Icon n="camera" s={20} c="var(--slate)" /></div>}
                              </div>
                              <div style={{ position:"absolute", bottom:0, left:0, right:0, background:"rgba(0,0,0,.65)", fontSize:8, textAlign:"center", color:"#fff", padding:"1px 0", fontWeight:700, textTransform:"uppercase" }}>
                                {p.type === "reference" ? "📌 Office" : p.type}
                              </div>
                              {/* Office reference photo is the example crew works from -- never
                                  crew-deletable, only the office removes it (from the task detail
                                  screen in Admin). */}
                              {p.type !== "reference" && <button onClick={() => removePhoto(p)}
                                style={{ position:"absolute",top:2,right:2,background:"rgba(239,68,68,.9)",border:"none",borderRadius:3,color:"#fff",cursor:"pointer",fontSize:9,padding:"1px 3px",lineHeight:1,zIndex:2 }}>✕</button>}
                            </div>
                            {p.note && <div style={{ fontSize:9, color:"var(--silver)", marginTop:3, lineHeight:1.3, wordBreak:"break-word", maxHeight:28, overflow:"hidden" }}>{p.note}</div>}
                          </div>
                        ))}
                      </div>
                    );
                  })()}

                  {/* ── Task receipt panel ── */}
                  {tp === "receipt" && (
                    <div style={{ padding:"12px 16px", background:"rgba(8,15,22,.9)", borderBottom:"1px solid rgba(255,255,255,.06)" }}>
                      <div style={{ fontSize:12, color:"var(--accent)", fontWeight:700, marginBottom:8 }}>
                        🧾 {t.receiptFor} {tt(task)}
                      </div>
                      
                <div style={{ display:"flex", gap:8, marginBottom:10, alignItems:"center" }}>
                        <div style={{ marginLeft:"auto", display:"flex", alignItems:"center", gap:8 }}>
                          {taskRcForm.dataUrl && <img src={taskRcForm.dataUrl} alt="rcpt" style={{ width:36,height:36,objectFit:"cover",borderRadius:6,border:"2px solid var(--green)" }}/>}
                          <button className="btn btn-s btn-sm" onClick={()=>{taskRcPhotoRef.current?.setAttribute("capture","environment");taskRcPhotoRef.current?.click();}}>
                            <Icon n="camera" s={13}/> {taskRcForm.dataUrl?t.retake:t.photo}
                          </button>
                        </div>
                </div>
                <div className="grid2" style={{ marginBottom:8 }}>
                        <div><label className="fl">{t.store}</label>
                          <input className="fi" value={taskRcForm.store} onChange={e=>setTaskRcForm(p=>({...p,store:e.target.value}))} placeholder="Home Depot" style={{ padding:"8px 12px" }} /></div>
                        <div><label className="fl">{t.amount} ($)</label>
                          <input className="fi" type="number" value={taskRcForm.amount} onChange={e=>setTaskRcForm(p=>({...p,amount:e.target.value}))} placeholder="0.00" style={{ padding:"8px 12px" }} /></div>
                      </div>
                      <div style={{ marginBottom:8 }}><label className="fl">{t.notes}</label>
                        <input className="fi" value={taskRcForm.note} onChange={e=>setTaskRcForm(p=>({...p,note:e.target.value}))} placeholder={t.whatBought} style={{ padding:"8px 12px" }} /></div>
                      <div style={{ display:"flex", gap:8, marginBottom:10, flexWrap:"wrap", alignItems:"center" }}>
                        <button className={`btn btn-sm ${taskRcForm.paidBy==="crew"?"btn-a":"btn-s"}`} onClick={()=>setTaskRcForm(p=>({...p,paidBy:"crew"}))}>{t.iPaid}</button>
                        <button className={`btn btn-sm ${taskRcForm.paidBy==="company"?"btn-p":"btn-s"}`} onClick={()=>setTaskRcForm(p=>({...p,paidBy:"company"}))}>{t.companyPaid}</button>
                      </div>
                      {rcScanMsg && <p style={{ fontSize: 11, color: rcScanMsg.startsWith("✓") ? "var(--green)" : "var(--slate)", marginBottom: 8 }}>{rcScanMsg}</p>}
                      {taskRcForm.paidBy==="company" && <CardField value={taskRcForm.paymentMethod} onChange={v => setTaskRcForm(p => ({ ...p, paymentMethod: v }))} receipts={receipts} lang={lang} compact />}
                      {taskRcForm.paidBy==="crew" && <p style={{ fontSize:11,color:"var(--orange)",marginBottom:8 }}>⚠ {t.flaggedReimb}</p>}
                      <div style={{ display:"flex", gap:8 }}>
                        <button className="btn btn-p" style={{ flex:1 }}
                          disabled={!taskRcForm.store||!taskRcForm.amount||taskRcBusy}
                          onClick={submitTaskReceipt}>
                          {taskRcBusy?<span className="spin"/>:<><Icon n="check" s={15}/> {t.submitReceipt}</>}
                        </button>
                        <button onClick={()=>setTaskPanel(null)}
                          style={{ background:"none",border:"none",color:"var(--slate)",cursor:"pointer",fontSize:18,padding:"0 8px" }}>✕</button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}</div>

          </div>;
        })}

      {/* ── Job photo description modal ── */}
      {pendingJobPhoto && (
        <div className="modal-bg">
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="mt">📷 {lang === "es" ? "¿Qué muestra esta foto?" : "Describe this photo"}</div>
            <div style={{ display:"flex", gap:12, marginBottom:16, alignItems:"flex-start" }}>
              <img src={pendingJobPhoto.dataUrl} alt="preview"
                style={{ width:90, height:90, objectFit:"cover", borderRadius:10, flexShrink:0,
                  border:`2px solid ${pendingJobPhoto.type==="before"?"var(--orange)":pendingJobPhoto.type==="after"?"var(--green)":"var(--red)"}` }} />
              <div style={{ flex:1 }}>
                <div style={{ fontSize:12, color:"var(--silver)", marginBottom:8 }}>
                  {lang==="es"?"Agrega una descripción para que todos entiendan esta foto.":"Add a description so everyone understands what this photo shows."}
                </div>
                <textarea className="fi" rows={4} autoFocus
                  value={jobPhotoNote} onChange={e => setJobPhotoNote(e.target.value)}
                  placeholder={lang==="es"
                    ? "ej. Grieta en la pared norte, nivel de progreso, material dañado..."
                    : "e.g. Crack on north wall, progress level, damaged material..."} />
              </div>
            </div>
            <div className="macts">
              <button className="btn btn-s" onClick={() => saveJobPhoto("")}>
                {lang==="es"?"Guardar sin descripción":"Save without description"}
              </button>
              <button className="btn btn-p" disabled={photoBusy} onClick={() => saveJobPhoto(jobPhotoNote)}>
                {photoBusy ? <span className="spin"/> : <><Icon n="check" s={14}/> {lang==="es"?"Guardar foto":"Save Photo"}</>}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Photo lightbox ── */}
      {crewLightbox && (
        <div className="modal-bg" onClick={() => setCrewLightbox(null)}>
          <div style={{ maxWidth:"95vw", textAlign:"center" }} onClick={e => e.stopPropagation()}>
            <img src={crewLightbox.dataUrl} alt={crewLightbox.type}
              style={{ maxWidth:"100%", maxHeight:"72vh", borderRadius:12, objectFit:"contain",
                border:`3px solid ${crewLightbox.type==="before"?"var(--orange)":crewLightbox.type==="after"?"var(--green)":"var(--red)"}` }} />
            {crewLightbox.note && (
              <div style={{ marginTop:10, padding:"8px 16px", background:"rgba(0,0,0,.6)", borderRadius:8, color:"var(--white)", fontSize:14, maxWidth:400, margin:"10px auto 0" }}>
                {crewLightbox.note}
              </div>
            )}
            <div style={{ marginTop:12, display:"flex", gap:10, justifyContent:"center" }}>
              <span style={{ padding:"3px 12px", borderRadius:20, fontSize:11, fontWeight:700, textTransform:"uppercase",
                background: crewLightbox.type==="before"?"rgba(249,115,22,.25)":crewLightbox.type==="after"?"rgba(16,185,129,.25)":"rgba(239,68,68,.25)",
                color: crewLightbox.type==="before"?"var(--orange)":crewLightbox.type==="after"?"var(--green)":"var(--red)" }}>
                {crewLightbox.type}
              </span>
              <button className="btn btn-s btn-sm" onClick={() => setCrewLightbox(null)}>{t.cancel}</button>
            </div>
          </div>
        </div>
      )}

      {checkoutGate && (
        <CheckoutGate jobName={checkoutGate.job.name} tasks={checkoutGate.tasks} lang={lang} t={t}
          needsPhoto={task => task.photoRequired && !photos.some(p => p.taskId === task.id)}
          loggedIds={loggedTaskIdsToday(logs, user.id, today)}
          intro={checkoutGate.then ? checkoutText(lang, "otherJobFirst", checkoutGate.job.name) : null}
          askLeave={!checkoutGate.then && openCheckins[checkoutGate.job.id] && askLeaveTime(today, openCheckins[checkoutGate.job.id].checkIn)
            ? { date: today, checkIn: openCheckins[checkoutGate.job.id].checkIn } : null}
          onSubmit={async work => {
            const gate = checkoutGate;
            await checkOut(gate.job, work, gate.tasks);
            if (gate.then) await checkIn(gate.then, { loc: gate.loc, skipOtherOpen: true });
          }}
          onCancel={() => setCheckoutGate(null)} />
      )}

      {matModal && <div className="modal-bg" onClick={e => e.target === e.currentTarget && setMatModal(null)}>
        <div className="modal"><div className="mt">{t.materials}</div>
          <div className="fg"><label className="fl">{t.whatNeed}</label>
            <textarea className="fi" value={mat} onChange={e => setMat(e.target.value)} placeholder={lang === "es" ? "ej. madera 2x4, tornillos..." : "e.g. 2x4 lumber, screws..."} /></div>
          <div className="macts"><button className="btn btn-s" onClick={() => setMatModal(null)}>{t.cancel}</button>
            <button className="btn btn-a" onClick={() => submitMat(matModal)}><Icon n="tools" s={14} /> {t.submit}</button></div></div></div>}

      {/* ── My material requests ── */}
      {(() => {
        const myMats = (mats || []).filter(m => m.crewId === user.id);
        if (!myMats.length) return null;
        return (
          <div className="card" style={{ marginTop: 20, border: "1px solid rgba(245,158,11,.25)" }}>
            <div style={{ fontFamily: "'Barlow Condensed'", fontWeight: 800, fontSize: 14, letterSpacing: 1, color: "var(--accent)", marginBottom: 10 }}>
              🔧 {lang === "es" ? "Mis solicitudes de materiales" : "My Material Requests"}
            </div>
            {myMats.map(m => {
              const job = jobs.find(j => j.id === m.jobId);
              const task = tasks.find(tk => tk.id === m.taskId);
              return (
                <div key={m.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
                  <span style={{ fontSize: 18 }}>{m.fulfilled ? "✅" : "⏳"}</span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: m.fulfilled ? "var(--green)" : "var(--white)" }}>{m.en}</div>
                    <div style={{ fontSize: 11, color: "var(--slate)" }}>{job?.name}{task ? ` — ${task.title}` : ""}</div>
                  </div>
                  <span className={`tag tag-${m.fulfilled ? "done" : "pending"}`} style={{ fontSize: 10 }}>
                    {m.fulfilled ? (lang === "es" ? "Cumplido" : "Fulfilled") : (lang === "es" ? "Pendiente" : "Pending")}
                  </span>
                </div>
              );
            })}
          </div>
        );
      })()}
    </div>
  );
}


function CrewPhotos(props) {
  const { user, tasks, jobs, photos, setPhotos, settings, users, t, todayJobIds } = props;
  // Only offer tasks on a job checked into today — same rule as CrewTasks,
  // stops a photo getting attached to the wrong job's task.
  const my = tasks.filter(tk => (Array.isArray(tk.assignedTo) ? tk.assignedTo.includes(user.id) : tk.assignedTo === user.id) && todayJobIds?.has(tk.jobId));
  // Regular crew only ever see their own photos here by default -- a
  // supervisor stuck on the same view would otherwise be just as blind to
  // the crew they're supposed to be overseeing. Supervisors always see
  // everyone's; regular crew only do too if office explicitly turns on
  // crew photo sharing in Settings (off by default).
  const canSeeAllPhotos = user.isSupervisor === true || settings?.crewPhotoSharing === true;
  const visiblePhotos = canSeeAllPhotos ? photos : photos.filter(p => p.crewId === user.id);
  const [task, setTask] = useState(""); const [type, setType] = useState("before"); const [busy, setBusy] = useState(false);
  const fileRef = useRef();
  const camRef  = useRef();
  const TYPES = [
    { k: "before",  l: t.before,  c: "var(--orange)" },
    { k: "after",   l: t.after,   c: "var(--green)"  },
    { k: "concern", l: t.concern, c: "var(--red)"    },
  ];
  const typeLabel = k => TYPES.find(x => x.k === k)?.l || k;
  const typeColor = k => ({ before:"var(--orange)", after:"var(--green)", concern:"var(--red)", progress:"var(--sky2)" })[k] || "var(--sky2)";
  const removePhoto = async (photo) => {
    setPhotos(p => p.filter(x => x.id !== photo.id));
    try { await sbDelete("field_photos", photo.id); } catch {}
    if (photo.storagePath) { try { await deleteFromStorage(photo.storagePath); } catch {} }
  };
  const upload = async e => {
    const file = e.target.files[0]; if (!file || !task) return;
    setBusy(true);
    let compressed;
    try { compressed = await compressImage(file); }
    catch { setBusy(false); alert("Could not process image. Try again."); return; }
    const { dataUrl, sizeKB } = compressed;
    const tk = tasks.find(x => x.id === task);
    const id = "p" + Date.now();
    const dbType = type === "concern" ? "progress" : type;
    let storagePath = null;
    try { storagePath = await uploadToStorage(dataUrl, `${user.id}/${id}.jpg`, tk?.jobId, "photo"); } catch {}
    const photo = { id, dataUrl, type, taskId: task, jobId: tk?.jobId, crewId: user.id, sizeKB, date: new Date().toISOString() };
    setPhotos(p => [...p, photo]);
    const row = { id, data_url: storagePath ? mediaUrl(storagePath) : dataUrl, storage_path: storagePath, photo_type: dbType, task_id: task, job_id: tk?.jobId, crew_id: user.id, size_kb: sizeKB };
    try { await sbPost("field_photos", row); } catch { enqueue({ table: "field_photos", payload: row }); }
    e.target.value = ""; setBusy(false);
  };
  return (
    <div><h2 className="h2" style={{ marginBottom: 18 }}>{t.photos}</h2>
      <div className="card">
        <div className="fg"><label className="fl">{t.task}</label>
          <select className="fi" value={task} onChange={e => setTask(e.target.value)}>
            <option value="">{t.choose}</option>
            {my.map(tk => { const j = jobs.find(j => j.id === tk.jobId); return <option key={tk.id} value={tk.id}>{j?.name} — {tk.title}</option>; })}
          </select></div>
        <div className="fg"><label className="fl">{t.photoType}</label>
          <div style={{ display: "flex", gap: 8 }}>
            {TYPES.map(x => (
              <button key={x.k} className={`btn btn-sm ${type === x.k ? "btn-p" : "btn-s"}`}
                onClick={() => setType(x.k)} style={{ color: type === x.k ? "#fff" : x.c }}>{x.l}</button>
            ))}
          </div></div>
        <input ref={camRef}  type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={upload} />
        <input ref={fileRef} type="file" accept="image/*" style={{ display: "none" }} onChange={upload} />
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn btn-p" disabled={!task || busy}
            onClick={() => camRef.current?.click()}>
            {busy ? <span className="spin" /> : <><Icon n="camera" s={16} /> {t.takePhoto}</>}
          </button>
          <button className="btn btn-s" disabled={!task || busy}
            onClick={() => openGallery(upload)}>
            <Icon n="photo" s={16} /> {t.library}
          </button>
        </div>
        <p className="muted" style={{ fontSize: 11, marginTop: 8 }}>{t.photoNote}</p>
      </div>
      {[...new Set(visiblePhotos.map(p => p.taskId))].map(tid => {
        const tk = tasks.find(x => x.id === tid), j = jobs.find(j => j.id === tk?.jobId), tp = visiblePhotos.filter(p => p.taskId === tid);
        return <div key={tid} className="card"><div className="ct" style={{ fontSize: 15 }}>{j?.name} — {tk?.title}</div>
          <div className="pgrid">{tp.map((p, i) => <div key={i} className="pthumb" style={{ position:"relative" }}>
            {p.dataUrl ? <img src={p.dataUrl} alt={p.type} /> : <Icon n="camera" s={28} c="var(--slate)" />}
            <div className="plabel" style={{ color: typeColor(p.type) }}>{typeLabel(p.type)} · {p.sizeKB}kb{p.crewId !== user.id ? ` · ${users?.find(u => u.id === p.crewId)?.name?.split(" ")[0] || "crew"}` : ""}</div>
            {p.crewId === user.id && <button onClick={() => removePhoto(p)}
              style={{ position:"absolute",top:3,right:3,background:"rgba(239,68,68,.85)",border:"none",borderRadius:4,color:"#fff",cursor:"pointer",fontSize:10,padding:"2px 4px",lineHeight:1,zIndex:2 }}>✕</button>}
          </div>)}</div></div>;
      })}
    </div>
  );
}

function ReceiptShortcutBanner({ lang }) {
  const [open, setOpen] = useState(false);
  const installed = isInStandalone();
  const ios = isIOS();
  const url = window.location.origin + "/?tab=rec";
  const [copied, setCopied] = useState(false);
  const copy = () => { navigator.clipboard?.writeText(url).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }); };
  const es = lang === "es";
  if (installed) return null;
  return (
    <>
      <button onClick={() => setOpen(true)}
        style={{ display:"flex", alignItems:"center", gap:8, width:"100%", padding:"10px 14px", background:"rgba(59,130,246,.1)", border:"1px solid rgba(59,130,246,.25)", borderRadius:10, color:"var(--sky2)", fontSize:13, fontWeight:700, cursor:"pointer", marginBottom:14 }}>
        <span style={{ fontSize:18 }}>📲</span>
        {es ? "Agregar acceso rápido a Recibos en tu pantalla" : "Add Receipt shortcut to your home screen"}
        <span style={{ marginLeft:"auto", fontSize:16 }}>›</span>
      </button>
      {open && (
        <div style={{ position:"fixed", inset:0, zIndex:600, background:"rgba(0,0,0,.7)", display:"flex", alignItems:"flex-end" }} onClick={() => setOpen(false)}>
          <div style={{ background:"var(--navy)", borderRadius:"18px 18px 0 0", padding:24, width:"100%", maxWidth:480, margin:"0 auto", boxSizing:"border-box" }} onClick={e => e.stopPropagation()}>
            <div style={{ fontFamily:"'Barlow Condensed'", fontSize:20, fontWeight:800, color:"var(--sky2)", marginBottom:16 }}>
              {es ? "📲 Acceso rápido a Recibos" : "📲 Receipt Home Screen Shortcut"}
            </div>
            {ios ? (<>
              <div style={{ fontSize:13, color:"var(--silver)", marginBottom:12 }}>
                {es ? "Abre este enlace en Safari y añádelo a tu pantalla de inicio:" : "Open this link in Safari and add it to your home screen:"}
              </div>
              <div style={{ background:"rgba(255,255,255,.06)", borderRadius:8, padding:"10px 12px", fontSize:12, fontFamily:"monospace", color:"var(--white)", marginBottom:12, wordBreak:"break-all" }}>{url}</div>
              <button onClick={copy} className="btn btn-p" style={{ width:"100%", justifyContent:"center", marginBottom:12 }}>
                {copied ? (es ? "✓ Copiado" : "✓ Copied!") : (es ? "Copiar enlace" : "Copy Link")}
              </button>
              <div style={{ fontSize:12, color:"var(--slate)", lineHeight:1.6 }}>
                {es
                  ? "1. Pega el enlace en Safari\n2. Toca Compartir (⬆)\n3. Toca «Agregar a pantalla de inicio»\n4. Nómbralo «Recibos GSM» y toca Agregar"
                  : "1. Paste the link in Safari\n2. Tap Share (⬆)\n3. Tap \"Add to Home Screen\"\n4. Name it \"GSM Receipts\" and tap Add"}
                  .split("\n").map((l,i) => <div key={i}>{l}</div>)
                </div>
            </>) : (<>
              <div style={{ fontSize:13, color:"var(--silver)", marginBottom:12 }}>
                {es ? "En Chrome, abre el menú y agrega a pantalla de inicio:" : "In Chrome, open the menu and add to home screen:"}
              </div>
              <div style={{ fontSize:12, color:"var(--slate)", lineHeight:1.8, marginBottom:12 }}>
                {(es
                  ? ["1. Toca el menú de 3 puntos (⋮) en Chrome","2. Toca «Agregar a pantalla de inicio»","3. Nómbralo «Recibos GSM» y toca Agregar","4. Aparecerá un ícono de Recibos en tu pantalla"]
                  : ["1. Tap the 3-dot menu (⋮) in Chrome","2. Tap \"Add to Home Screen\"","3. Name it \"GSM Receipts\" and tap Add","4. A Receipts icon appears on your home screen"]
                ).map((l,i) => <div key={i}>{l}</div>)}
              </div>
              <button onClick={copy} className="btn btn-p" style={{ width:"100%", justifyContent:"center", marginBottom:8 }}>
                {copied ? (es ? "✓ Copiado" : "✓ Copied!") : (es ? "Copiar enlace directo" : "Copy Direct Link")}
              </button>
            </>)}
            <button onClick={() => setOpen(false)} className="btn btn-s" style={{ width:"100%", justifyContent:"center", marginTop:8 }}>
              {es ? "Cerrar" : "Close"}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function CrewReceipts(props) {
  const { user, tasks, jobs, receipts, setReceipts, t, lang, todayJobIds } = props;
  // Only offer tasks on a job checked into today — stops a receipt getting
  // attached to the wrong job's task.
  const my = tasks.filter(t => (Array.isArray(t.assignedTo) ? t.assignedTo.includes(user.id) : t.assignedTo === user.id) && todayJobIds?.has(t.jobId));
  const [task, setTask] = useState(""); const [store, setStore] = useState(""); const [amount, setAmount] = useState(""); const [note, setNote] = useState(""); const [paidBy, setPaidBy] = useState("crew"); const [dataUrl, setDataUrl] = useState(null); const [busy, setBusy] = useState(false); const [done, setDone] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [dest, setDest] = useState("task"); // "task" | "office" | "auto" | "tools"
  const [card, setCard] = useState("");
  const [scanMsg, setScanMsg] = useState("");
  const es = lang === "es";
  const fileRef = useRef();
  const camRef  = useRef();
  const capturePhoto = async e => {
    const file = e.target.files[0]; if (!file) return;
    e.target.value = "";
    let url;
    try { ({ dataUrl: url } = await compressImage(file, 1000, 0.6)); setDataUrl(url); }
    catch { alert("Could not process image. Try again."); return; }
    // AI read fills store/amount/note only where still blank.
    setScanMsg(es ? "Leyendo recibo…" : "Reading receipt…");
    const bridge = fn => { const cur = fn({ store, amount, note }); if (!store && cur.store) setStore(cur.store); if (!amount && cur.amount) setAmount(cur.amount); if (!note && cur.note) setNote(cur.note); };
    setScanMsg(await scanIntoForm(url, bridge, lang));
  };
  const submit = async () => {
    const usingTask = dest === "task";
    if ((usingTask && !task) || !store || !amount) return;
    if (!confirmNotDuplicate(receipts, store, amount, lang)) return;
    setBusy(true);
    const tk = usingTask ? tasks.find(t => t.id === task) : null;
    const category = usingTask ? null : rcDestCategory(dest);
    const id = "r" + Date.now();
    const today = localDate();
    let storagePath = null;
    if (dataUrl) { try { storagePath = await uploadToStorage(dataUrl, `${user.id}/${id}.jpg`, tk?.jobId, "receipt"); } catch {} }
    const receipt = { id, dataUrl, taskId: usingTask ? task : null, jobId: tk?.jobId || null, category, crewId: user.id, store, amount, note, paidBy, reimbursementStatus: paidBy === "crew" ? "pending" : "na", createdAt: today };
    setReceipts(p => [...p, receipt]);
    const row = { id, data_url: storagePath ? mediaUrl(storagePath) : dataUrl, storage_path: storagePath, task_id: usingTask ? task : null, job_id: tk?.jobId || null, category, crew_id: user.id, store, amount: parseFloat(amount) || 0, note, paid_by: paidBy, reimbursement_status: paidBy === "crew" ? "pending" : "na", payment_method: paidBy === "company" ? (card || null) : null };
    try { await sbPost("field_receipts", row); } catch { enqueue({ table: "field_receipts", payload: row }); }
    setTask(""); setStore(""); setAmount(""); setNote(""); setPaidBy("crew"); setDataUrl(null); setBusy(false); setDest("task"); setCard(""); setScanMsg("");
    setDone(true); setTimeout(() => setDone(false), 3000);
  };
  return (
    <div><h2 className="h2" style={{ marginBottom: 14 }}>{t.receipts}</h2>
      <ReceiptShortcutBanner lang={lang} />
      {done && <div style={{ padding: "10px 14px", background: "rgba(16,185,129,.15)", border: "1px solid rgba(16,185,129,.3)", borderRadius: 10, marginBottom: 16, color: "var(--green)", fontWeight: 600 }}>✓ {t.receiptSubmitted}</div>}
      <div className="card">
        <p className="muted" style={{ marginBottom: 14, fontSize: 13 }}>{t.snapReceipt}</p>
        <div className="fg"><label className="fl">{t.receiptPhoto}</label>
          <input ref={camRef}  type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={capturePhoto} />
          <input ref={fileRef} type="file" accept="image/*" style={{ display: "none" }} onChange={capturePhoto} />
          {dataUrl
            ? <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                <img src={dataUrl} alt="receipt" style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 8, border: "2px solid var(--green)" }} />
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <span style={{ fontSize: 12, color: "var(--green)" }}>✓ {t.photoReady}</span>
                  {scanMsg && <span style={{ fontSize: 11, color: scanMsg.startsWith("✓") ? "var(--green)" : "var(--slate)" }}>{scanMsg}</span>}
                  <button className="btn btn-s btn-sm" onClick={() => { setDataUrl(null); openGallery(capturePhoto); }}><Icon n="camera" s={13} /> {t.retake}</button>
                </div>
              </div>
            : <div style={{ display: "flex", gap: 8 }}>
                <button className="btn btn-s btn-sm" onClick={() => camRef.current?.click()}><Icon n="camera" s={14} /> {t.takePhoto}</button>
                <button className="btn btn-s btn-sm" onClick={() => openGallery(capturePhoto)}><Icon n="photo" s={14} /> {t.library}</button>
              </div>
          }
        </div>

        <div className="fg"><label className="fl">{es ? "Cobrar a" : "Charge to"}</label>
          <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
            {[["task", es ? "🏗 Trabajo" : "🏗 Job Task"],["tools", es ? "🔧 Herramientas" : "🔧 Tools"],["auto", es ? "🚗 Auto" : "🚗 Auto"],["office", es ? "🏢 Oficina" : "🏢 Office"]].map(([k,label]) => (
              <button key={k} className={`btn btn-sm ${dest===k?"btn-a":"btn-s"}`} onClick={()=>setDest(k)}>{label}</button>
            ))}
          </div>
        </div>
        {dest === "task" && <div className="fg"><label className="fl">{t.task}</label>
          <select className="fi" value={task} onChange={e => setTask(e.target.value)}><option value="">{t.choose}</option>
            {my.map(tk => { const j = jobs.find(j => j.id === tk.jobId); return <option key={tk.id} value={tk.id}>{j?.name} — {tk.title}</option>; })}</select></div>}
        <div className="grid2"><div className="fg"><label className="fl">{t.store}</label>
          <input className="fi" value={store} onChange={e => setStore(e.target.value)} placeholder="Home Depot" /></div>
          <div className="fg"><label className="fl">{t.amount} ($)</label>
            <input className="fi" type="number" value={amount} onChange={e => setAmount(e.target.value)} placeholder="0.00" /></div></div>
        <div className="fg"><label className="fl">{t.notes}</label>
          <input className="fi" value={note} onChange={e => setNote(e.target.value)} placeholder={t.whatBought} /></div>
        <div className="fg"><label className="fl">{t.whoPaid}</label>
          <div style={{ display: "flex", gap: 8 }}>
            <button className={`btn btn-sm ${paidBy === "crew" ? "btn-a" : "btn-s"}`} onClick={() => setPaidBy("crew")}>{t.iPaid}</button>
            <button className={`btn btn-sm ${paidBy === "company" ? "btn-p" : "btn-s"}`} onClick={() => setPaidBy("company")}>{t.companyPaid}</button>
          </div>
          {paidBy === "crew" && <p style={{ fontSize: 11, color: "var(--orange)", marginTop: 6 }}>{t.flaggedReimb}</p>}
        </div>
        {paidBy === "company" && <CardField value={card} onChange={setCard} receipts={receipts} lang={lang} />}
        <button className="btn btn-p btn-full" disabled={(dest === "task" && !task) || !store || !amount || busy} onClick={submit}>
          {busy ? <span className="spin" /> : <><Icon n="check" s={16} /> {t.submitReceipt}</>}
        </button>
        {(!task || !store || !amount) && <p style={{ fontSize: 11, color: "var(--slate)", marginTop: 8, textAlign: "center" }}>{t.requireFields}</p>}
      </div>
      {(() => {
        const mine = receipts.filter(r => r.crewId === user.id);
        const active = mine.filter(r => r.reimbursementStatus !== "paid");
        const archived = mine.filter(r => r.reimbursementStatus === "paid");
        return <>
          <h3 style={{ margin: "18px 0 8px", fontSize: 14, color: "var(--cream4)" }}>📂 {t.activeReceipts} ({active.length})</h3>
          {!active.length && <div className="muted" style={{ padding: "8px 0" }}>{t.noActiveReceipts}</div>}
          {active.map(r => <ReceiptCard key={r.id} r={r} jobs={jobs} tasks={tasks} user={user} t={t} />)}
          <button className="btn btn-s btn-sm" style={{ marginTop: 16, marginBottom: 8 }} onClick={() => setShowArchive(v => !v)}>
            {showArchive ? "📂" : "📁"} {t.archivedReceipts} ({archived.length})
          </button>
          {showArchive && <>
            {!archived.length && <div className="muted" style={{ padding: "8px 0" }}>{t.noArchivedReceipts}</div>}
            {archived.map(r => <ReceiptCard key={r.id} r={r} jobs={jobs} tasks={tasks} user={user} t={t} archived />)}
          </>}
        </>;
      })()}
    </div>
  );
}

function ReceiptCard({ r, jobs, tasks, user, t, archived }) {
        const j = jobs.find(x => x.id === r.jobId);
        const tk = tasks.find(t => t.id === r.taskId);
        const reimb = r.paidBy === "crew" ? (r.reimbursementStatus === "paid" ? "Crew — Reimbursed ✓" : "Crew — Reimbursement Pending") : `Company${r.paymentMethod ? " — " + r.paymentMethod : ""}`;
        const extras = [tk ? `Task: ${tk.title}` : "", r.note ? `Note: ${r.note}` : ""].filter(Boolean).join("  ·  ");
        const printRc = () => {
          const w = window.open("", "_blank", "width=850,height=1100");
          w.document.write(`<!DOCTYPE html><html><head><title>Receipt — ${r.store||""}</title><style>@page{size:8.5in 11in;margin:.35in}*{box-sizing:border-box;margin:0;padding:0}html,body{width:100%;height:100%}body{font-family:'Helvetica Neue',Arial,sans-serif;color:#1a1a1a;background:#fff;display:flex;flex-direction:column;height:10.3in;overflow:hidden}.hdr{display:flex;align-items:center;gap:12px;padding-bottom:8px;border-bottom:2px solid #7c3f1e;flex-shrink:0}.logo{width:44px;height:44px;object-fit:contain;border-radius:6px;flex-shrink:0}.co-name{font-size:16px;font-weight:bold;color:#4a2c1a}.co-sub{font-size:9px;color:#888;margin-top:1px}.badge{margin-left:auto;background:#4a2c1a;color:#fff;font-size:9px;font-weight:bold;text-transform:uppercase;letter-spacing:1.5px;padding:4px 10px;border-radius:4px;white-space:nowrap}.info{display:flex;gap:0;border:1px solid #d4b896;border-radius:6px;overflow:hidden;margin:8px 0;flex-shrink:0}.cell{flex:1;padding:7px 10px;background:#fdf8f3;border-right:1px solid #d4b896}.cell:last-child{border-right:none}.cell.wide{flex:2}.cell .lbl{font-size:7px;font-weight:bold;color:#7c3f1e;text-transform:uppercase;letter-spacing:.8px;display:block;margin-bottom:2px}.cell .val{font-size:11px;font-weight:600;color:#1a1a1a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.amt-row{display:flex;align-items:center;gap:10px;margin-bottom:8px;flex-shrink:0}.amt-box{background:#4a2c1a;color:#fff;padding:6px 18px;border-radius:6px;display:flex;align-items:baseline;gap:6px}.amt-lbl{font-size:8px;text-transform:uppercase;letter-spacing:1px;opacity:.75}.amt-val{font-size:26px;font-weight:bold;line-height:1}.extras{font-size:10px;color:#666;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.photo-wrap{flex:1;min-height:0;overflow:hidden;border-radius:6px;border:1px solid #ddd}.photo-wrap img{width:100%;height:100%;object-fit:cover;display:block}.no-photo{flex:1;display:flex;align-items:center;justify-content:center;color:#aaa;font-style:italic;font-size:13px;border:1px dashed #ddd;border-radius:6px}.foot{flex-shrink:0;margin-top:6px;font-size:7.5px;color:#bbb;text-align:center}@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}</style></head><body><div class="hdr"><img class="logo" src="https://quiet-seahorse-2ba028.netlify.app/icon-admin.png" alt="GSM"/><div><div class="co-name">G.S. MASTERS, INC.</div><div class="co-sub">255 Grande View Pkwy, Maylene AL 35114 &nbsp;&middot;&nbsp; (205) 620-1698</div></div><div class="badge">Field Receipt</div></div><div class="info"><div class="cell"><span class="lbl">Date</span><span class="val">${r.createdAt}</span></div><div class="cell wide"><span class="lbl">Job</span><span class="val">${j?.name||"—"}</span></div><div class="cell wide"><span class="lbl">Vendor</span><span class="val">${r.store||"—"}</span></div><div class="cell"><span class="lbl">Submitted By</span><span class="val">${user.name}</span></div><div class="cell"><span class="lbl">Paid By</span><span class="val">${reimb}</span></div></div><div class="amt-row"><div class="amt-box"><span class="amt-lbl">Amount</span><span class="amt-val">$${(+r.amount||0).toFixed(2)}</span></div>${extras?`<div class="extras">${extras}</div>`:""}</div>${r.dataUrl?`<div class="photo-wrap"><img src="${r.dataUrl}" alt="Receipt"/></div>`:`<div class="no-photo">No photo attached</div>`}<div class="foot">GS Masters Field App &nbsp;&middot;&nbsp; Printed ${new Date().toLocaleString()} &nbsp;&middot;&nbsp; ID: ${r.id}</div><script>window.onload=function(){window.print();window.onafterprint=function(){window.close();}}</script></body></html>`);
          w.document.close();
        };
        return <div className="card" style={{ display: "flex", gap: 14, alignItems: "center", opacity: archived ? .75 : 1 }}>
          {r.dataUrl && <img src={r.dataUrl} alt="receipt" style={{ width: 56, height: 56, borderRadius: 8, objectFit: "cover" }} />}
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600 }}>{r.store}</div>
            <div className="muted">{j?.name} · {r.note}</div>
            {r.paidBy === "crew" && <span className={`tag ${r.reimbursementStatus === "paid" ? "tag-done" : "tag-overdue"}`} style={{ marginTop: 4, display: "inline-block" }}>{r.reimbursementStatus === "paid" ? `✓ ${t.paidByCheck}${r.reimbursementDate ? " · " + r.reimbursementDate : ""}` : t.awaitingReimb}</span>}
          </div>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
            <div style={{ fontSize: 18, fontWeight: 800, color: "var(--accent)" }}>${(+r.amount).toFixed(2)}</div>
            <button onClick={printRc} style={{ background:"none",border:"none",cursor:"pointer",color:"var(--sky2)",fontSize:13,padding:0 }}>🖨 Print</button>
          </div>
        </div>;
}

function CrewLog(props) {
  const { user, tasks, jobs, logs, setLogs, lang, t, settings, todayJobIds } = props;
  // Only offer tasks on a job checked into today — stops a log entry getting
  // tied to the wrong job's task.
  const my = tasks.filter(t => (Array.isArray(t.assignedTo) ? t.assignedTo.includes(user.id) : t.assignedTo === user.id) && todayJobIds?.has(t.jobId));
  const [task, setTask] = useState(""); const [en, setEn] = useState(""); const [es, setEs] = useState(""); const [weather, setWeather] = useState(""); const [busy, setBusy] = useState(false); const [done, setDone] = useState(false);
  const today = localDate();
  const loggedToday = logs.some(l => l.crewId === user.id && l.date === today);
  const submit = async () => {
    if (!en && !es) return; setBusy(true);
    try {
      let e = en, s = es;
      try {
        if (e && !s && settings.gtKey) s = await translateText(e, "es", settings.gtKey);
        if (s && !e && settings.gtKey) e = await translateText(s, "en", settings.gtKey);
      } catch {}
      const tk = tasks.find(t => t.id === task);
      const id = "l" + Date.now();
      const log = { id, en: e, es: s, weather, taskId: task, jobId: tk?.jobId, crewId: user.id, date: today };
      setLogs(p => [...p, log]);
      const row = { id, text_en: e, text_es: s, weather, task_id: task || null, job_id: tk?.jobId || null, crew_id: user.id, log_date: today };
      try { await sbPost("field_logs", row); } catch { enqueue({ table: "field_logs", payload: row }); }
      setEn(""); setEs(""); setWeather(""); setDone(true); setTimeout(() => setDone(false), 3000);
    } finally { setBusy(false); }
  };
  return (
    <div><h2 className="h2">{t.logYourDay}</h2>
      <p className="muted" style={{ marginBottom: 16 }}>{t.tellUs}</p>
      {!loggedToday && <div style={{ padding: "10px 14px", background: "rgba(249,115,22,.12)", border: "1px solid rgba(249,115,22,.3)", borderRadius: 10, marginBottom: 16, color: "var(--orange)", fontSize: 13, display: "flex", alignItems: "center", gap: 8 }}>
        <Icon n="report" s={16} /> {t.notLogged}</div>}
      {done && <div style={{ padding: "10px 14px", background: "rgba(16,185,129,.15)", border: "1px solid rgba(16,185,129,.3)", borderRadius: 10, marginBottom: 16, color: "var(--green)", fontWeight: 600 }}>✓ {t.logSubmitted}</div>}
      <div className="card">
        <div className="fg"><label className="fl">{t.task}</label>
          <select className="fi" value={task} onChange={e => setTask(e.target.value)}><option value="">{t.generalLog}</option>
            {my.map(tk => { const j = jobs.find(j => j.id === tk.jobId); return <option key={tk.id} value={tk.id}>{j?.name} — {tk.title}</option>; })}</select></div>
        <div className="fg"><label className="fl">{t.whatEn}</label>
          <textarea className="fi" value={en} onChange={e => setEn(e.target.value)} placeholder={t.descWork} /></div>
        <div className="fg"><label className="fl">{t.whatEs}</label>
          <textarea className="fi" value={es} onChange={e => setEs(e.target.value)} placeholder={t.descWorkEs} /></div>
        <div className="fg"><label className="fl">{t.weather}</label>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>{[["sunny", "☀️"], ["cloudy", "☁️"], ["rainy", "🌧️"], ["hot", "🔥"]].map(([k, ic]) =>
            <button key={k} className={`btn btn-sm ${weather === k ? "btn-p" : "btn-s"}`} onClick={() => setWeather(weather === k ? "" : k)}>{ic} {t[k]}</button>)}</div></div>
        <button className="btn btn-p btn-full" disabled={busy} onClick={submit}>{busy ? <span className="spin" /> : <><Icon n="check" s={16} /> {t.log}</>}</button>
      </div>
      {logs.filter(l => l.crewId === user.id).map(l => { const j = jobs.find(j => j.id === l.jobId);
        const isIssue = (l.en || "").startsWith("🚩");
        return <div key={l.id} className="card"><div className="log">
          <div className="log-en" style={ isIssue ? { color: l.resolved ? "var(--green)" : "var(--red)" } : {} }>{l.en}</div>
          <div className="log-es">{l.es}</div>
          <div className="log-m">{j?.name && `${j.name} · `}{l.weather && `${l.weather} · `}{l.date}{l.resolved ? " · ✓ Resolved" : ""}</div>
          {l.adminReply && <div style={{ marginTop: 5, fontSize: 12, color: "var(--sky2)", background: "rgba(59,130,246,.08)", borderRadius: 6, padding: "4px 8px", borderLeft: "2px solid var(--sky2)" }}><span style={{ fontWeight: 700 }}>Admin:</span> {l.adminReply}</div>}
        </div></div>; })}
    </div>
  );
}

// Exported for src/gpsGate.test.js only.
export { useGpsGate, GpsSettingRow, locSummary, Crew, CrewTasks, QRClockIn, JobDetail, saveTaskStatus };
