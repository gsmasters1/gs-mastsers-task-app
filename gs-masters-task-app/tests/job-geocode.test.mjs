import test from "node:test";
import assert from "node:assert/strict";
import { censusUrl, pickMatch } from "../netlify/functions/job-geocode.mjs";

test("asks the free Census geocoder for one address", () => {
  const u = new URL(censusUrl("239 Highland View Drive, Pelham, AL"));
  assert.equal(u.hostname, "geocoding.geo.census.gov");
  assert.equal(u.searchParams.get("address"), "239 Highland View Drive, Pelham, AL");
  assert.equal(u.searchParams.get("format"), "json");
});

test("reads lat/lng from the first match (Census gives x = longitude, y = latitude)", () => {
  const hit = pickMatch({ result: { addressMatches: [{ matchedAddress: "239 HIGHLAND VIEW DR, PELHAM, AL, 35124", coordinates: { x: -86.79, y: 33.28 } }] } });
  assert.deepEqual(hit, { lat: 33.28, lng: -86.79, matched: "239 HIGHLAND VIEW DR, PELHAM, AL, 35124" });
});

test("no match -> null", () => {
  assert.equal(pickMatch({ result: { addressMatches: [] } }), null);
  assert.equal(pickMatch(null), null);
});
