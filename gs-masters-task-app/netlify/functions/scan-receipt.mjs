// ════════════════════════════════════════════════════════════════════════
//  GS MASTERS — AI receipt read (Groq vision)
//  POST { "dataUrl": "data:image/jpeg;base64,..." }
//  Returns { vendor, amount, date, note, category } — category is one of
//  "Office" | "Auto" | "Tools" | "Side Job" | "Job" | null.
//  Used by AdminReceipts (Add Receipt modal) and AdminFieldMode (Receipt tab)
//  to pre-fill the form right after a photo is captured; admin still reviews
//  and can edit every field before saving.
// ════════════════════════════════════════════════════════════════════════

import { requireSession } from "../lib/require-session.mjs";

const GROQ_KEY = process.env.GROQ_API_KEY;
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;

// Groq retires vision models often: Llama 4 Scout, the model this function
// used to name, went away late 2026 and every receipt read came back
// "AI read failed". So the model is picked from the key's live model list
// (same approach as GSM Builder's lib/ai-provider.js), newest picks first,
// with GROQ_VISION_MODEL as an override and Claude as the backup.
const GROQ_VISION_PREFERRED = ["qwen/qwen3.8-27b", "qwen/qwen3.6-27b", "meta-llama/llama-4-maverick-17b-128e-instruct", "meta-llama/llama-4-scout-17b-16e-instruct", "qwen/qwen2.5-vl-32b-instruct"];
const GROQ_VISION_RE = /vision|maverick|scout|(?:^|[-/])vl(?:[-/]|$)|qwen3\.[5-9]\d*-\d+b|qwen[4-9]/i;
const GROQ_NOT_CHAT_RE = /whisper|tts|guard|embed|orpheus|playai/i;
let cachedModels = null, cachedAt = 0;
export function resetModelCache() { cachedModels = null; cachedAt = 0; }

export async function groqVisionModels(apiKey, fetchImpl = fetch) {
  if (process.env.GROQ_VISION_MODEL) return [process.env.GROQ_VISION_MODEL];
  if (!cachedModels || Date.now() - cachedAt > 30 * 60e3) {
    const r = await fetchImpl("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${apiKey}` } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error?.message || `Groq model list failed (${r.status})`);
    cachedModels = (d.data || []).filter(m => m && m.id && m.active !== false).map(m => m.id);
    cachedAt = Date.now();
  }
  const ids = cachedModels;
  const list = [...GROQ_VISION_PREFERRED.filter(id => ids.includes(id)), ...ids.filter(id => GROQ_VISION_RE.test(id) && !GROQ_NOT_CHAT_RE.test(id))];
  return [...new Set(list)];
}

export function parseReceiptJson(raw) {
  const cleaned = String(raw || "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = cleaned.indexOf("{"), end = cleaned.lastIndexOf("}");
  return JSON.parse(start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned);
}

async function readWithGroq(dataUrl, fetchImpl) {
  const models = await groqVisionModels(GROQ_KEY, fetchImpl);
  if (!models.length) throw new Error("No Groq vision model on this key");
  let lastErr;
  for (const model of models.slice(0, 3)) {
    const res = await fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${GROQ_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model, max_tokens: 400, temperature: 0.1,
        messages: [{ role: "user", content: [{ type: "text", text: PROMPT }, { type: "image_url", image_url: { url: dataUrl } }] }],
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return parseReceiptJson(data.choices?.[0]?.message?.content);
    lastErr = new Error(data.error?.message || `Groq error (${res.status})`);
    console.error("scan-receipt groq", model, res.status, lastErr.message);
    if (res.status === 401) break;
  }
  throw lastErr;
}

async function readWithClaude(dataUrl, fetchImpl) {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
  if (!m) throw new Error("Photo is not a data URL");
  let lastErr;
  for (const model of [...new Set([process.env.ANTHROPIC_MODEL, "claude-sonnet-5-5", "claude-sonnet-4-5"].filter(Boolean))]) {
    const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 400, temperature: 0.1,
        messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: m[1], data: m[2] } }, { type: "text", text: PROMPT }] }] }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return parseReceiptJson((data.content || []).map(c => c.text || "").join(""));
    lastErr = new Error(data.error?.message || `Claude error (${res.status})`);
    console.error("scan-receipt claude", model, res.status, lastErr.message);
  }
  throw lastErr;
}

export async function readReceipt(dataUrl, fetchImpl = fetch) {
  const errors = [];
  if (GROQ_KEY) { try { return await readWithGroq(dataUrl, fetchImpl); } catch (e) { errors.push(e.message); } }
  if (ANTHROPIC_KEY) { try { return await readWithClaude(dataUrl, fetchImpl); } catch (e) { errors.push(e.message); } }
  if (!GROQ_KEY && !ANTHROPIC_KEY) throw new Error("GROQ_API_KEY not set in Netlify env");
  throw new Error(errors.join(" / ") || "AI read failed");
}

const PROMPT = `You are reading a purchase receipt photo for a construction company (G.S. Masters, Inc.).
Extract and return ONLY a JSON object with this exact structure, no markdown, no explanation:
{
  "vendor": "store/vendor name or null",
  "amount": 0,
  "date": "YYYY-MM-DD or null",
  "note": "short 3-6 word summary of what was purchased, e.g. 'Lumber, screws, paint'",
  "category": one of "Office", "Auto", "Tools", "Side Job", "Job", or null — pick "Office" for office
    supplies, "Auto" for fuel/vehicle/parts, "Tools" for tool purchases or rentals, "Side Job" only if
    clearly unrelated to a job site, otherwise "Job" for general construction materials/supplies
}
"amount" must be the final total paid, as a plain number (no currency symbol).`;

export default async (req) => {
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  if (!GROQ_KEY && !ANTHROPIC_KEY) return new Response(JSON.stringify({ error: "GROQ_API_KEY not set in Netlify env" }), { status: 500, headers: { "Content-Type": "application/json" } });
  const auth = await requireSession(req);
  if (auth.error) return new Response(JSON.stringify({ error: auth.error }), { status: auth.status, headers: { "Content-Type": "application/json" } });

  let dataUrl;
  try { ({ dataUrl } = await req.json()); }
  catch { return new Response(JSON.stringify({ error: "Bad JSON" }), { status: 400, headers: { "Content-Type": "application/json" } }); }
  if (!dataUrl) return new Response(JSON.stringify({ error: "Missing dataUrl" }), { status: 400, headers: { "Content-Type": "application/json" } });

  try {
    const parsed = await readReceipt(dataUrl);
    return new Response(JSON.stringify({ success: true, result: parsed }),
      { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (e) {
    console.error("scan-receipt failed:", e.message);
    const status = e instanceof SyntaxError ? 502 : 500;
    return new Response(JSON.stringify({ error: e instanceof SyntaxError ? "Could not parse AI response" : e.message }), { status, headers: { "Content-Type": "application/json" } });
  }
};
