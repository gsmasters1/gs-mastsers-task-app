// Receipt AI read must not depend on one hard-coded Groq model: Llama 4 Scout
// was retired and every "Scan receipt" came back "AI read failed".
import test from "node:test";
import assert from "node:assert/strict";

process.env.GROQ_API_KEY = "test-groq";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.GROQ_VISION_MODEL;
const { readReceipt, parseReceiptJson, resetModelCache } = await import("../netlify/functions/scan-receipt.mjs");

const json = (status, body) => ({ ok: status < 400, status, json: async () => body });

test("uses a vision model the key still has, never the retired Scout", async () => {
  const calls = [];
  const fake = async (url, opts = {}) => {
    if (url.endsWith("/models")) return json(200, { data: [{ id: "openai/gpt-oss-120b" }, { id: "qwen/qwen3.6-27b" }, { id: "whisper-large-v3" }] });
    const body = JSON.parse(opts.body); calls.push(body.model);
    assert.equal(body.messages[0].content[1].image_url.url, "data:image/jpeg;base64,AAA");
    return json(200, { choices: [{ message: { content: '```json\n{"vendor":"Lowe\'s","amount":42.17,"date":"2026-12-21","note":"Screws, caulk","category":"Job"}\n```' } }] });
  };
  const r = await readReceipt("data:image/jpeg;base64,AAA", fake);
  assert.deepEqual(calls, ["qwen/qwen3.6-27b"]);
  assert.equal(r.vendor, "Lowe's");
  assert.equal(r.amount, 42.17);
});

test("tries the next vision model when one errors", async () => {
  resetModelCache();
  const calls = [];
  const fake = async (url, opts = {}) => {
    if (url.endsWith("/models")) return json(200, { data: [{ id: "qwen/qwen3.6-27b" }, { id: "qwen/qwen2.5-vl-32b-instruct" }] });
    const m = JSON.parse(opts.body).model; calls.push(m);
    if (calls.length === 1) return json(400, { error: { message: "model decommissioned" } });
    return json(200, { choices: [{ message: { content: '{"vendor":"Home Depot","amount":"$1,050.00"}' } }] });
  };
  const r = await readReceipt("data:image/jpeg;base64,AAA", fake);
  assert.equal(calls.length, 2);
  assert.equal(r.vendor, "Home Depot");
});

test("parses JSON with stray words around it", () => {
  assert.equal(parseReceiptJson('Here you go: {"vendor":"Ace"} thanks').vendor, "Ace");
});
