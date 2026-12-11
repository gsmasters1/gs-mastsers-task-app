import test from "node:test";
import assert from "node:assert/strict";
import { nominatimUrl, formatAddress } from "../netlify/functions/job-reverse-geocode.mjs";

test("asks the free OpenStreetMap lookup for one point, nothing else", () => {
  const u = new URL(nominatimUrl(33.22933, -86.33159));
  assert.equal(u.hostname, "nominatim.openstreetmap.org");
  assert.equal(u.searchParams.get("lat"), "33.22933");
  assert.equal(u.searchParams.get("lon"), "-86.33159");
  assert.deepEqual([...u.searchParams.keys()].sort(), ["addressdetails", "format", "lat", "lon", "zoom"]);
});

test("formats a US street address", () => {
  const a = formatAddress({ address: { house_number: "1235", road: "Tallasahatchee Road", town: "Sylacauga", state: "Alabama", "ISO3166-2-lvl4": "US-AL", postcode: "35150" } });
  assert.equal(a, "1235 Tallasahatchee Road, Sylacauga, AL 35150");
});

test("no house number or nothing found still works", () => {
  assert.equal(formatAddress({ address: { road: "Gould Road", county: "Shelby County", "ISO3166-2-lvl4": "US-AL" } }), "Gould Road, Shelby County, AL");
  assert.equal(formatAddress({}), "");
  assert.equal(formatAddress(null), "");
});
