// Sign-in security for the crew app (Scott, 2026-12-09). The server side
// lives in the office app (gsm-builder: netlify/functions/auth-*.js).
//   - A new phone signs in only after "Is this you?" on a phone the crew
//     member already uses, or a text/email code, or the owner's OK.
//   - Forgot PIN: any two of email code, text code, or "Yes" on another phone.
//     If that fails, the request goes to the company owner.
//   - "Is this you?" shows here when someone signs in as you somewhere new.
// The device token is a random value this phone keeps; the server only stores its hash.
import React, { useEffect, useRef, useState } from "react";
import ReactDOM from "react-dom/client";

const OFFICE_FUNCTIONS = "https://app.gsmastersinc.com/.netlify/functions";
const PREVIEW_API = /^https:\/\/[a-z0-9-]+--marvelous-capybara-873c45\.netlify\.app$/;

// A deploy preview of this app can point at a deploy preview of the office
// app (?signin_api=https://<id>--marvelous-capybara-873c45.netlify.app) for testing.
// The live crew app always uses the live office app.
export function apiBase() {
  try {
    const host = window.location.hostname;
    const previewHere = /--quiet-seahorse-2ba028\.netlify\.app$/.test(host) || host === "localhost";
    if (!previewHere) return OFFICE_FUNCTIONS;
    const q = new URLSearchParams(window.location.search).get("signin_api");
    if (q && PREVIEW_API.test(q)) sessionStorage.setItem("gsm_signin_api", q);
    const s = sessionStorage.getItem("gsm_signin_api");
    if (s && PREVIEW_API.test(s)) return s + "/.netlify/functions";
  } catch {}
  return OFFICE_FUNCTIONS;
}

const KEY = "gsm_device_token";
export function deviceToken() {
  let t = "";
  try { t = localStorage.getItem(KEY) || ""; } catch {}
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(t)) {
    const a = new Uint8Array(32);
    crypto.getRandomValues(a);
    t = btoa(String.fromCharCode.apply(null, a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    try { localStorage.setItem(KEY, t); } catch {}
  }
  return t;
}

export async function api(fn, body, { bearer, signal } = {}) {
  let r;
  try {
    r = await fetch(`${apiBase()}/${fn}`, { method: "POST", signal, cache: "no-store",
      headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ ...body, device: deviceToken() }) });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw Object.assign(new Error("network"), { status: 0, network: true });
  }
  let d = {};
  try { d = await r.json(); } catch {}
  if (!r.ok) throw Object.assign(new Error(d.error || "request_failed"), { status: r.status, userMessage: d.error || "" });
  return d;
}

// ── Overlay host: one small React root on top of whatever screen is showing ──
function openOverlay(render) {
  return new Promise((resolve, reject) => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = ReactDOM.createRoot(el);
    const close = () => setTimeout(() => { root.unmount(); el.remove(); }, 0);
    root.render(render({ done: v => { close(); resolve(v); }, fail: e => { close(); reject(e); } }));
  });
}

const S = {
  ov: { position: "fixed", inset: 0, zIndex: 100000, background: "rgba(0,0,0,.6)", display: "grid", placeItems: "center", padding: 16 },
  box: { width: "min(400px,100%)", background: "#1a2738", color: "#f8fafc", border: "1px solid rgba(59,130,246,.35)", borderRadius: 14, padding: 22, fontSize: 14, lineHeight: 1.5, maxHeight: "90vh", overflowY: "auto" },
  h: { fontFamily: "'Barlow Condensed',sans-serif", fontSize: 24, fontWeight: 800, marginBottom: 8 },
  p: { color: "#cbd5e1", marginBottom: 12 },
  err: { color: "#ef4444", fontSize: 13, margin: "8px 0" },
  muted: { color: "#94a3b8", fontSize: 12, margin: "8px 0" },
  input: { width: "100%", textAlign: "center", fontSize: 24, letterSpacing: 6, padding: 10, borderRadius: 8, border: "1px solid #243650", background: "#0f1923", color: "#f8fafc" },
  step: done => ({ border: `1px solid ${done ? "#10b981" : "#243650"}`, borderRadius: 10, padding: 12, marginBottom: 10 }),
  link: { background: "none", border: 0, color: "#60a5fa", textDecoration: "underline", fontSize: 13, padding: 0, cursor: "pointer" },
};
const Btn = ({ primary, ...p }) => <button className={`btn ${primary ? "btn-p" : "btn-s"} btn-full`} style={{ marginTop: 8 }} {...p} />;
const L = (lang, en, es) => (lang === "es" ? es : en);

function useLatest(v) { const r = useRef(v); r.current = v; return r; }

// Poll a check every 3 seconds until it ends.
function usePoll(fn, body, onResult, active) {
  const cb = useLatest(onResult);
  useEffect(() => {
    if (!active) return undefined;
    let stop = false, t;
    const tick = async () => {
      try { const d = await api(fn, { action: "poll", ...body }); if (stop) return; if (cb.current(d) === false) return; }
      catch (e) { if (stop) return; if (e.status === 404 || e.status === 403) { cb.current({ status: "expired", error: e.userMessage }); return; } }
      t = setTimeout(tick, 3000);
    };
    tick();
    return () => { stop = true; clearTimeout(t); };
  }, [fn, body.challengeId, active]); // eslint-disable-line react-hooks/exhaustive-deps
}

function OwnerAsk({ fn, ids, lang, onBack }) {
  const [note, setNote] = useState(""), [sent, setSent] = useState(false), [err, setErr] = useState("");
  const send = async () => {
    setErr("");
    try { await api(fn, { action: "ask_owner", ...ids, note }); setSent(true); }
    catch (e) { setErr(e.userMessage || L(lang, "Could not send. Try again.", "No se pudo enviar. Intenta de nuevo.")); }
  };
  if (sent) return <>
    <p style={S.p}><span className="spin" /> {L(lang, "We told the owner. Keep this screen open. Once they approve, you'll go straight in.", "Le avisamos al dueño. Deja esta pantalla abierta. Cuando lo apruebe, entrarás directo.")}</p>
    <p style={S.muted}>{L(lang, "The owner should call you first to make sure it's you.", "El dueño debe llamarte primero para confirmar que eres tú.")}</p>
  </>;
  return <>
    <p style={S.p}>{L(lang, "We'll ask the company owner to approve this. They should call you first.", "Le pediremos al dueño de la compañía que lo apruebe. Debe llamarte primero.")}</p>
    <textarea className="fi" rows={2} maxLength={300} value={note} onChange={e => setNote(e.target.value)} placeholder={L(lang, "Note (optional): new phone, lost my old one", "Nota (opcional): teléfono nuevo")} style={{ width: "100%" }} />
    {err && <p style={S.err}>{err}</p>}
    <Btn primary onClick={send}>{L(lang, "Send to the Owner", "Enviar al dueño")}</Btn>
    <Btn onClick={onBack}>{L(lang, "Back", "Atrás")}</Btn>
  </>;
}

// ── New phone: "Is this you?" ─────────────────────────────────────
function DeviceCheck({ check, lang, done, fail }) {
  const ids = { challengeId: check.challengeId, pollKey: check.pollKey };
  const [mode, setMode] = useState(check.knownDevices ? "wait" : "codes");
  const [channel, setChannel] = useState(""), [sentTo, setSentTo] = useState(""), [code, setCode] = useState(""), [err, setErr] = useState(""), [busy, setBusy] = useState(false);
  usePoll("auth-signin", ids, d => {
    if (d.status === "ok") { done(d.session); return false; }
    if (d.status === "denied") { fail(Object.assign(new Error("check_denied"), { code: "check_denied" })); return false; }
    if (d.status === "expired" || d.status === "done") { fail(Object.assign(new Error("check_ended"), { code: "check_ended" })); return false; }
    if (d.waitingOwner && mode !== "owner") setMode("owner");
    return true;
  }, true);
  const send = async ch => {
    setErr(""); setBusy(true);
    try { const d = await api("auth-signin", { action: "send_code", ...ids, channel: ch }); setChannel(ch); setSentTo((d.sentTo || "") + (d.preview ? " (test site: nothing sent)" : "")); }
    catch (e) { setErr(e.userMessage || L(lang, "Could not send. Try again.", "No se pudo enviar.")); }
    setBusy(false);
  };
  const verify = async () => {
    setErr(""); if (!/^\d{6}$/.test(code)) return setErr(L(lang, "Enter the 6-digit code.", "Ingresa el código de 6 dígitos."));
    setBusy(true);
    try { const d = await api("auth-signin", { action: "verify_code", ...ids, channel, code }); if (d.status === "ok") return done(d.session); }
    catch (e) { setErr(e.userMessage || L(lang, "That code didn't work.", "Ese código no funcionó.")); }
    setBusy(false);
  };
  const cancel = () => { api("auth-signin", { action: "cancel", ...ids }).catch(() => {}); fail(Object.assign(new Error("check_cancelled"), { code: "check_cancelled" })); };
  return <div style={S.ov}><div style={S.box} role="dialog" aria-modal="true">
    <div style={S.h}>{L(lang, "Is this you?", "¿Eres tú?")}</div>
    {mode === "owner" ? <OwnerAsk fn="auth-signin" ids={ids} lang={lang} onBack={() => setMode(check.knownDevices ? "wait" : "codes")} /> : <>
      {mode === "wait" ? <>
        <p style={S.p}>{L(lang, "This is a new phone for your login. We sent a request to ", "Este es un teléfono nuevo para tu cuenta. Enviamos una solicitud a ")}<b>{(check.knownLabels || []).join(", ") || L(lang, "your other phone", "tu otro teléfono")}</b>{L(lang, ". Open the G.S. Masters app there and tap Yes, it's me.", ". Abre la app de G.S. Masters allí y toca Sí, soy yo.")}</p>
        <p style={S.muted}><span className="spin" /> {L(lang, "Waiting…", "Esperando…")}</p>
        <Btn onClick={() => setMode("codes")}>{L(lang, "I can't get to that phone", "No tengo ese teléfono")}</Btn>
      </> : <>
        <p style={S.p}>{check.text || check.email ? L(lang, "This is a new phone for your login. We'll send you a 6-digit code.", "Este es un teléfono nuevo. Te enviaremos un código de 6 dígitos.") : L(lang, "There's no cell number or email on file for you, so the owner needs to approve this.", "No hay teléfono ni email en tu perfil, así que el dueño debe aprobarlo.")}</p>
        {check.text && <Btn disabled={busy} onClick={() => send("text")}>{L(lang, "Text a code to ", "Enviar código por texto a ")}{check.text}</Btn>}
        {check.email && <Btn disabled={busy} onClick={() => send("email")}>{L(lang, "Email a code to ", "Enviar código por email a ")}{check.email}</Btn>}
        {channel && <div style={{ marginTop: 12 }}>
          <p style={S.muted}>{L(lang, "Code sent to ", "Código enviado a ")}{sentTo}</p>
          <input style={S.input} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} onKeyDown={e => e.key === "Enter" && verify()} autoFocus />
          <Btn primary disabled={busy} onClick={verify}>{L(lang, "Check Code", "Verificar")}</Btn>
        </div>}
      </>}
      {err && <p style={S.err}>{err}</p>}
      <Btn onClick={() => setMode("owner")}>{L(lang, "Ask the owner", "Pedir al dueño")}</Btn>
      <div style={{ textAlign: "center", marginTop: 12 }}><button style={S.link} onClick={cancel}>{L(lang, "Cancel", "Cancelar")}</button></div>
    </>}
  </div></div>;
}

export function runDeviceCheck(check, lang) {
  return openOverlay(({ done, fail }) => <DeviceCheck check={check} lang={lang} done={done} fail={fail} />);
}

// ── Forgot PIN ────────────────────────────────────────────────────
function ForgotPin({ profileId, name, lang, done, fail }) {
  const [c, setC] = useState(null), [err, setErr] = useState(""), [steps, setSteps] = useState({}), [codes, setCodes] = useState({ email: "", text: "" });
  const [resetKey, setResetKey] = useState(""), [mode, setMode] = useState("steps"), [pin, setPin] = useState(""), [pin2, setPin2] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => {
    api("auth-recover", { action: "start", app: "field", profileId })
      .then(d => setC(d))
      .catch(e => setErr(e.userMessage || L(lang, "Could not start. Try again.", "No se pudo iniciar.")));
  }, [profileId, lang]);
  const ids = c ? { challengeId: c.challengeId, pollKey: c.pollKey } : {};
  usePoll("auth-recover", ids, d => {
    if (d.status === "approved") { setResetKey(d.resetKey); setMode("pin"); return false; }
    if (d.status === "denied") { setErr(L(lang, "That reset was turned down.", "Ese cambio fue rechazado.")); return false; }
    if (d.status === "expired" || d.status === "done") { if (!resetKey) setErr(L(lang, "This reset ended. Start again.", "Este cambio terminó. Empieza de nuevo.")); return false; }
    if (d.steps) setSteps(d.steps);
    if (d.waitingOwner && mode === "steps") setMode("owner");
    return true;
  }, !!c && !resetKey);
  const verify = async ch => {
    setErr("");
    const code = codes[ch];
    if (!/^\d{6}$/.test(code)) return setErr(L(lang, "Enter the 6-digit code.", "Ingresa el código de 6 dígitos."));
    try {
      const d = await api("auth-recover", { action: "verify", ...ids, channel: ch, code });
      setSteps(d.steps || {});
      if (d.status === "approved") { setResetKey(d.resetKey); setMode("pin"); }
    } catch (e) { setErr(e.userMessage || L(lang, "That code didn't work.", "Ese código no funcionó.")); }
  };
  const resend = async ch => { setErr(""); try { await api("auth-recover", { action: "resend", ...ids, channel: ch }); } catch (e) { setErr(e.userMessage || ""); } };
  const save = async () => {
    setErr("");
    if (!/^\d{4,6}$/.test(pin)) return setErr(L(lang, "PIN must be 4 to 6 digits.", "El PIN debe tener de 4 a 6 dígitos."));
    if (pin !== pin2) return setErr(L(lang, "The two PINs don't match.", "Los dos PIN no coinciden."));
    setBusy(true);
    try { const d = await api("auth-recover", { action: "set", ...ids, resetKey, pin }); done(d.session); }
    catch (e) { setErr(e.userMessage || L(lang, "Could not save. Try again.", "No se pudo guardar.")); setBusy(false); }
  };
  const n = ["email", "text", "device"].filter(k => steps[k]).length;
  return <div style={S.ov}><div style={S.box} role="dialog" aria-modal="true">
    <div style={S.h}>{L(lang, "Reset your PIN", "Cambia tu PIN")}</div>
    {!c && !err && <p style={S.muted}><span className="spin" /></p>}
    {c && mode === "steps" && <>
      <p style={S.p}>{L(lang, `Hi ${name || ""}. Finish any two of these. `, `Hola ${name || ""}. Completa dos de estos. `)}<b>{n} {L(lang, "of 2 done.", "de 2 listos.")}</b></p>
      {["email", "text"].map(ch => c[ch] ? <div key={ch} style={S.step(steps[ch])}>
        <div style={{ marginBottom: 6 }}>{steps[ch] ? "✓ " : ""}{ch === "text" ? L(lang, "Code we texted to ", "Código enviado por texto a ") : L(lang, "Code we emailed to ", "Código enviado por email a ")}{c[ch]}</div>
        {!steps[ch] && <>
          <input style={S.input} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={codes[ch]} onChange={e => setCodes({ ...codes, [ch]: e.target.value.replace(/\D/g, "").slice(0, 6) })} />
          <Btn primary onClick={() => verify(ch)}>{L(lang, "Check", "Verificar")}</Btn>
          <div style={{ marginTop: 6 }}><button style={S.link} onClick={() => resend(ch)}>{L(lang, "Send again", "Enviar otra vez")}</button></div>
        </>}
      </div> : null)}
      {c.knownDevices > 0 && <div style={S.step(steps.device)}>{steps.device ? "✓ " : ""}{L(lang, 'Tap "Yes, it\'s me" on a phone you already use.', 'Toca "Sí, soy yo" en un teléfono que ya usas.')}</div>}
      {c.canFinishAlone === false && <p style={S.muted}>{L(lang, "There aren't two ways on file to confirm it's you, so the owner needs to approve this.", "No hay dos formas de confirmar que eres tú, así que el dueño debe aprobarlo.")}</p>}
      {(c.emailError || c.textError) && <p style={S.err}>{[c.emailError, c.textError].filter(Boolean).join(" ")}</p>}
      <Btn onClick={() => setMode("owner")}>{L(lang, "Ask the owner instead", "Pedir al dueño")}</Btn>
    </>}
    {c && mode === "owner" && <OwnerAsk fn="auth-recover" ids={ids} lang={lang} onBack={() => setMode("steps")} />}
    {mode === "pin" && <>
      <p style={S.p}>{L(lang, "Choose a new PIN, 4 to 6 digits.", "Elige un PIN nuevo de 4 a 6 dígitos.")}</p>
      <input style={S.input} type="password" inputMode="numeric" maxLength={6} placeholder={L(lang, "New PIN", "PIN nuevo")} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))} />
      <div style={{ height: 8 }} />
      <input style={S.input} type="password" inputMode="numeric" maxLength={6} placeholder={L(lang, "Again", "Otra vez")} value={pin2} onChange={e => setPin2(e.target.value.replace(/\D/g, "").slice(0, 6))} onKeyDown={e => e.key === "Enter" && save()} />
      <Btn primary disabled={busy} onClick={save}>{L(lang, "Save & Sign In", "Guardar y entrar")}</Btn>
    </>}
    {err && <p style={S.err}>{err}</p>}
    {mode !== "pin" && <div style={{ textAlign: "center", marginTop: 12 }}><button style={S.link} onClick={() => fail(Object.assign(new Error("check_cancelled"), { code: "check_cancelled" }))}>{L(lang, "Cancel", "Cancelar")}</button></div>}
  </div></div>;
}

export function runForgotPin(profileId, name, lang) {
  return openOverlay(({ done, fail }) => <ForgotPin profileId={profileId} name={name} lang={lang} done={done} fail={fail} />);
}

// ── "Is this you?" on a phone you already use ─────────────────────
// Remembers this phone for someone who was already signed in before the check
// existed, then shows sign-in requests for them.
export function PromptWatcher({ token, userKey, lang, sbFetch }) {
  const [prompts, setPrompts] = useState([]), [trusted, setTrusted] = useState(false), [msg, setMsg] = useState(""), [busy, setBusy] = useState(false);
  const tokenRef = useLatest(token);
  useEffect(() => {
    if (!token || !userKey) return;
    const k = "gsm_signin_reg_" + userKey;
    const cached = sessionStorage.getItem(k);
    if (cached) { setTrusted(cached === "trusted"); return; }
    api("auth-account", { action: "register_device" }, { bearer: token })
      .then(r => { const st = r.enrolled && r.trusted ? "trusted" : "no"; sessionStorage.setItem(k, st); setTrusted(st === "trusted"); })
      .catch(() => {});
  }, [token, userKey]);
  useEffect(() => {
    if (!trusted) return undefined;
    let stop = false;
    const load = async () => {
      try {
        const rows = await sbFetch(`sign_in_prompts?status=eq.pending&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=id,device_label,place,created_at,expires_at&order=created_at`);
        if (!stop) setPrompts(Array.isArray(rows) ? rows : []);
      } catch {}
    };
    load();
    const t = setInterval(load, 15000);
    const vis = () => { if (!document.hidden) load(); };
    document.addEventListener("visibilitychange", vis);
    return () => { stop = true; clearInterval(t); document.removeEventListener("visibilitychange", vis); };
  }, [trusted, sbFetch]);
  const p = prompts[0];
  if (!p && !msg) return null;
  const answer = async a => {
    setBusy(true);
    try {
      const r = await api("auth-account", { action: "answer_prompt", promptId: p.id, answer: a }, { bearer: tokenRef.current });
      setPrompts(ps => ps.slice(1));
      if (a === "no") setMsg(L(lang, "Blocked. We told the owner." + (r.changeNow ? " Someone may know your PIN. Change it soon with Forgot PIN." : ""), "Bloqueado. Le avisamos al dueño." + (r.changeNow ? " Alguien puede saber tu PIN. Cámbialo pronto con Olvidé mi PIN." : "")));
    } catch (e) {
      setMsg(e.userMessage || L(lang, "Could not answer. Try again.", "No se pudo responder."));
      if (e.status === 410) setPrompts(ps => ps.slice(1));
    }
    setBusy(false);
  };
  if (!p) return <div style={S.ov}><div style={S.box}><p style={S.p}>{msg}</p><Btn primary onClick={() => setMsg("")}>OK</Btn></div></div>;
  const reset = /reset/i.test(p.device_label || "");
  const label = String(p.device_label || "").replace(/^(PIN|Password) reset · /, "");
  return <div style={S.ov}><div style={S.box} role="dialog" aria-modal="true">
    <div style={S.h}>{reset ? L(lang, "Is this you changing your PIN?", "¿Eres tú cambiando tu PIN?") : L(lang, "Is this you signing in?", "¿Eres tú entrando?")}</div>
    <p style={S.p}>{L(lang, "Someone is ", "Alguien está ")}{reset ? L(lang, "resetting your PIN", "cambiando tu PIN") : L(lang, "signing in as you", "entrando como tú")}{L(lang, " on ", " en ")}<b>{label}</b>{p.place ? ` (${p.place})` : ""}{L(lang, " at ", " a las ")}{new Date(p.created_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.</p>
    {msg && <p style={S.err}>{msg}</p>}
    <Btn primary disabled={busy} onClick={() => answer("yes")}>{L(lang, "Yes, it's me", "Sí, soy yo")}</Btn>
    <Btn disabled={busy} onClick={() => answer("no")}>{L(lang, "No, it wasn't me", "No, no fui yo")}</Btn>
  </div></div>;
}
