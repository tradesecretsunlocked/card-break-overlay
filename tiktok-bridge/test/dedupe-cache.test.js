import { test } from "node:test";
import assert from "node:assert/strict";
import { LruSet, emittedKey, unmatchedKey } from "../src/dedupeCache.js";
test("LruSet remembers and evicts oldest", () => {
  const s = new LruSet(2); s.add("a"); s.add("b"); assert.ok(s.has("a")); s.add("c");
  assert.ok(s.has("a")); assert.ok(!s.has("b")); assert.ok(s.has("c")); assert.equal(s.size, 2);
});
test("keys keep the (saleId, code) grain", () => {
  assert.notEqual(emittedKey("k", "tt:1", "MIN"), emittedKey("k", "tt:1", "DAL"));
  assert.notEqual(emittedKey("k1", "tt:1", "MIN"), emittedKey("k2", "tt:1", "MIN"));
  assert.notEqual(emittedKey("k", "tt:1", null), unmatchedKey("k", "tt:1"));
});
