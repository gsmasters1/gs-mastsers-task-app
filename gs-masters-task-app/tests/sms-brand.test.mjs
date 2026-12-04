import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { brandSms } from "../netlify/lib/sms-brand.mjs";

test("plain text gets the full company name in front", () => {
  assert.equal(brandSms("Reminder: check out"), "G. S. Masters, Inc.: Reminder: check out");
});

test("older short names are replaced, never doubled", () => {
  assert.equal(brandSms("GSM: Daily Summary"), "G. S. Masters, Inc.: Daily Summary");
  assert.equal(brandSms("G.S. Masters: hi"), "G. S. Masters, Inc.: hi");
  assert.equal(brandSms("G.S. Masters here, hi"), "G. S. Masters, Inc. here, hi");
  assert.equal(brandSms("G. S. Masters, Inc.: hi"), "G. S. Masters, Inc.: hi");
});

test("every function that texts brands the body", () => {
  const dir = new URL("../netlify/functions/", import.meta.url);
  for (const f of fs.readdirSync(dir)) {
    const src = fs.readFileSync(new URL(f, dir), "utf8");
    if (!src.includes("Messages.json")) continue;
    assert.match(src, /Body:\s*brandSms\(/, `${f} sends a text without brandSms()`);
  }
});
