// ════════════════════════════════════════════════════════════════════════
//  GS MASTERS — job address -> map spot (lat/lng)
//  POST { "address": "239 Highland View Drive, Pelham, AL" }
//  Returns { lat, lng, matched } or { error }.
//  Uses the U.S. Census Bureau geocoder: free, no key, no account. The
//  office confirms the matched address before it is saved on the job; the
//  crew clock-in snapshot is then checked against that spot.
// ════════════════════════════════════════════════════════════════════════

import { requireSession } from "../lib/require-session.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function censusUrl(address) {
  const q = new URLSearchParams({ address, benchmark: "Public_AR_Current", format: "json" });
  return "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?" + q.toString();
}

export function pickMatch(data) {
  const m = data?.result?.addressMatches?.[0];
  if (!m || !m.coordinates) return null;
  const lat = Number(m.coordinates.y), lng = Number(m.coordinates.x);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng, matched: m.matchedAddress || "" };
}

export default async (req) => {
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  const auth = await requireSession(req);
  if (auth.error) return json({ error: auth.error }, auth.status);
  let address;
  try { ({ address } = await req.json()); } catch { return json({ error: "Bad JSON" }, 400); }
  address = String(address || "").trim();
  if (address.length < 5 || address.length > 200) return json({ error: "Enter the job's street address" }, 400);
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    let res;
    try { res = await fetch(censusUrl(address), { signal: ctrl.signal }); } finally { clearTimeout(timer); }
    if (!res.ok) return json({ error: "Address lookup is not answering. Try again, or use 'Use where I'm standing'." }, 502);
    const hit = pickMatch(await res.json());
    if (!hit) return json({ error: "No match for that address. Check the street and city, or use 'Use where I'm standing'." }, 404);
    return json(hit);
  } catch {
    return json({ error: "Address lookup is not answering. Try again, or use 'Use where I'm standing'." }, 502);
  }
};
