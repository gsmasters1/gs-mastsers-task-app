// ════════════════════════════════════════════════════════════════════════
//  GS MASTERS — check-in spot -> street address (Scott, Dec 11 2026)
//  POST { "lat": 33.2, "lng": -86.3 } -> { address } or { address: "" }.
//  Used only when a crew member says "yes, I'm at a new job location": the
//  new job is named from this address. Free OpenStreetMap lookup, no key,
//  no account, and nothing about the crew member is sent (just the point).
//  If the lookup fails the job still starts; the office names it.
// ════════════════════════════════════════════════════════════════════════

import { requireSession } from "../lib/require-session.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function nominatimUrl(lat, lng) {
  const q = new URLSearchParams({ format: "jsonv2", lat: String(lat), lon: String(lng), zoom: "18", addressdetails: "1" });
  return "https://nominatim.openstreetmap.org/reverse?" + q.toString();
}

// "1235 Tallasahatchee Road, Sylacauga, AL 35150"
export function formatAddress(data) {
  const a = data?.address;
  if (!a) return "";
  const street = [a.house_number, a.road].filter(Boolean).join(" ");
  const city = a.city || a.town || a.village || a.hamlet || a.suburb || a.county || "";
  const iso = String(a["ISO3166-2-lvl4"] || "");
  const state = iso.startsWith("US-") ? iso.slice(3) : (a.state || "");
  const tail = [state, a.postcode].filter(Boolean).join(" ");
  return [street, city, tail].filter(Boolean).join(", ").slice(0, 200);
}

export default async (req) => {
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  const auth = await requireSession(req);
  if (auth.error) return json({ error: auth.error }, auth.status);
  let lat, lng;
  try { ({ lat, lng } = await req.json()); } catch { return json({ error: "Bad JSON" }, 400); }
  lat = Number(lat); lng = Number(lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return json({ error: "Bad location" }, 400);
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    let res;
    try { res = await fetch(nominatimUrl(lat, lng), { signal: ctrl.signal, headers: { "User-Agent": "gsm-field-app/1.0", "Accept-Language": "en" } }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return json({ address: "" });
    return json({ address: formatAddress(await res.json()) });
  } catch {
    return json({ address: "" });
  }
};
