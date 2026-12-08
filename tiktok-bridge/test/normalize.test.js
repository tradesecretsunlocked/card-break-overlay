import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { orderToEvents, productStatsToBoard, toCents, normalizeStatus, detectSaleFormat } from "../src/normalize.js";
import { validateSaleEvent, saleKey } from "../src/eventContract.js";

/**
 * The reference event is a REAL production row read out of bridge_events on
 * 2026-08-16 (client northland-breaks-overlay). Every assertion about shape is
 * checked against it so a TikTok event stays renderable by an unmodified overlay.
 */
const WHATNOT_REFERENCE_KEYS = [
  "id", "ts", "code", "type", "buyer", "sport", "title", "amount", "liveId",
  "saleId", "channel", "currency", "teamCode", "buyerName", "listingId",
  "productId", "overlay_id", "amountCents",
];
// Contract v2 and TikTok additions. Additive only: the Whatnot set above must stay a subset.
const ADDITIVE_KEYS = ["v", "platform", "saleFormat"];

const order = (over = {}) => ({
  id: "5789xxxxxxxxx",
  status: "UNPAID",
  buyer_nickname: "yanjos49778",
  line_items: [
    {
      id: "li_1",
      product_id: "p_1",
      sku_id: "sku_1",
      sku_name: "Minnesota Vikings",
      sale_price: "4.00",
      currency: "USD",
      room_id: "room_abc",
    },
  ],
  ...over,
});

test("emitted payload is the Whatnot production key set plus only the additive v2 keys", () => {
  const [e] = orderToEvents(order(), { overlayId: "northland-breaks-overlay", sport: "nfl" });
  assert.deepEqual(Object.keys(e.payload).sort(), [...WHATNOT_REFERENCE_KEYS, ...ADDITIVE_KEYS].sort());
});

test("every emitted event passes the shared contract in strict mode", () => {
  const [e] = orderToEvents(order(), { overlayId: "northland-breaks-overlay", sport: "nfl" });
  const r = validateSaleEvent(e.payload, { platform: "tiktok", strict: true });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(e.payload.v, 3);
  assert.equal(e.payload.platform, "tiktok");
});

test("src/eventContract.js is a byte copy of shared/eventContract.js", () => {
  const here = readFileSync(new URL("../src/eventContract.js", import.meta.url), "utf8");
  let shared;
  try { shared = readFileSync(new URL("../../shared/eventContract.js", import.meta.url), "utf8"); }
  catch { return; } // Render builds only tiktok-bridge/, the monorepo copy is absent there
  assert.equal(here, shared, "contract drifted, re-copy shared/eventContract.js into tiktok-bridge/src/");
});

test("LIVE auction orders are tagged saleFormat auction and otherwise identical", () => {
  const [a] = orderToEvents(order({ order_type: "AUCTION" }), { sport: "nfl" });
  const [f] = orderToEvents(order(), { sport: "nfl" });
  assert.equal(a.payload.saleFormat, "auction");
  assert.equal(f.payload.saleFormat, "fixed");
  assert.equal(a.payload.code, f.payload.code);
  assert.equal(detectSaleFormat({}), "fixed");
});

test("identity grain is saleId plus code, not saleId alone", () => {
  const o = order({ line_items: [
    { id: "li_a", sku_name: "Arizona Cardinals", sale_price: "3.00" },
    { id: "li_b", sku_name: "Minnesota Vikings", sale_price: "3.00" },
  ]});
  const keys = orderToEvents(o, { sport: "nfl" }).map((e) => saleKey(e.payload));
  assert.equal(new Set(keys).size, 2);
});

test("resolves the team code identically to the Whatnot extension", () => {
  const [e] = orderToEvents(order(), { sport: "nfl" });
  assert.equal(e.payload.code, "MIN");
  assert.equal(e.payload.teamCode, "MIN");
  assert.equal(e.eventType, "team_sold");
});

test("resolves numbered slots to the CUSTOM_nnn form the board expects", () => {
  const o = order({ line_items: [{ id: "li_9", sku_name: "#22", sale_price: "4.00" }] });
  const [e] = orderToEvents(o, { sport: "nil" });
  assert.equal(e.payload.code, "CUSTOM_022");
});

test("saleId is namespaced so TikTok can never collide with Whatnot in the overlay dedupe set", () => {
  const [e] = orderToEvents(order(), { sport: "nfl" });
  assert.equal(e.payload.saleId, "tt:li_1");
  assert.equal(e.payload.id, e.payload.saleId);
  assert.ok(e.payload.saleId.startsWith("tt:"));
});

test("UNPAID counts as sold, because that is when TikTok says to hold inventory", () => {
  const [e] = orderToEvents(order({ status: "UNPAID" }), { sport: "nfl" });
  assert.equal(e.eventType, "team_sold");
});

test("the webhook's CANCEL and the API's CANCELLED both release the slot", () => {
  assert.equal(normalizeStatus("CANCEL"), "CANCELLED");
  const [a] = orderToEvents(order({ status: "CANCEL" }), { sport: "nfl" });
  const [b] = orderToEvents(order({ status: "CANCELLED" }), { sport: "nfl" });
  assert.equal(a.eventType, "team_unsold");
  assert.equal(b.eventType, "team_unsold");
});

test("two of the same SKU are two line items and produce two events, never a multiplied one", () => {
  const o = order({
    line_items: [
      { id: "li_1", sku_name: "Arizona Cardinals", sale_price: "3.00" },
      { id: "li_2", sku_name: "Arizona Cardinals", sale_price: "3.00" },
    ],
  });
  const events = orderToEvents(o, { sport: "nfl" });
  assert.equal(events.length, 2);
  assert.notEqual(events[0].payload.saleId, events[1].payload.saleId);
  assert.equal(events[0].payload.amountCents, 300);
});

test("money is carried as integer cents and a matching decimal amount", () => {
  assert.equal(toCents("4.00"), 400);
  assert.equal(toCents("24.99"), 2499);
  assert.equal(toCents(null), 0);
  assert.equal(toCents("not a number"), 0);
  const [e] = orderToEvents(order(), { sport: "nfl" });
  assert.equal(e.payload.amountCents, 400);
  assert.equal(e.payload.amount, 4);
});

test("line items with no resolvable code are dropped rather than emitted untargeted", () => {
  const o = order({ line_items: [{ id: "li_x", sku_name: "Mystery Repack Box", sale_price: "10.00" }] });
  assert.equal(orderToEvents(o, { sport: "nfl" }).length, 0);
});

test("junk titles the extension already rejects are rejected here too", () => {
  const o = order({ line_items: [{ id: "li_y", sku_name: "Sale", sale_price: "1.00" }] });
  assert.equal(orderToEvents(o, { sport: "nfl" }).length, 0);
});

test("a status the board does not care about produces nothing", () => {
  assert.equal(orderToEvents(order({ status: "UNKNOWN_FUTURE_STATE" }), { sport: "nfl" }).length, 0);
});

test("liveId carries the TikTok room_id so orders can be grouped into a session later", () => {
  const [e] = orderToEvents(order(), { sport: "nfl" });
  assert.equal(e.payload.liveId, "room_abc");
});

test("productStatsToBoard yields sold and remaining per tile", () => {
  const board = productStatsToBoard(
    {
      product_stats: [
        {
          product_id: "p1",
          product_name: "Arizona Cardinals",
          paid_order_count: 2,
          created_order_count: 3,
          inventory_left_count: 1,
          is_live: true,
        },
        { product_id: "p2", product_name: "Unmatchable Thing", paid_order_count: 1 },
      ],
    },
    { sport: "nfl" }
  );
  assert.equal(board.length, 1);
  assert.deepEqual(
    { code: board[0].code, sold: board[0].sold, remaining: board[0].remaining, isLive: board[0].isLive },
    { code: "ARI", sold: 2, remaining: 1, isLive: true }
  );
});

/**
 * Regression tests for the dedupe grain.
 *
 * Production evidence (2026-08-18): of 128,887 distinct saleIds in team_sold, 93,487
 * carry more than one event and 78,142 span more than one code. One saleId covered 31
 * codes across 146 events. A single checkout legitimately takes many tiles off the
 * board, so saleId alone is NOT a unique key and must never be used as one.
 */
test("two identical SKUs still get distinct saleIds when the line item id is missing", () => {
  const o = {
    id: "order_1",
    status: "UNPAID",
    buyer_nickname: "b",
    line_items: [
      { sku_id: "sku_same", sku_name: "Arizona Cardinals", sale_price: "3.00" },
      { sku_id: "sku_same", sku_name: "Arizona Cardinals", sale_price: "3.00" },
    ],
  };
  const events = orderToEvents(o, { sport: "nfl" });
  assert.equal(events.length, 2);
  assert.notEqual(
    events[0].payload.saleId,
    events[1].payload.saleId,
    "an id-less fallback must not collide, or the replay guard swallows the second tile"
  );
});

test("one order spanning many teams yields one event per tile, all sharing the buyer", () => {
  const teams = ["Arizona Cardinals", "Minnesota Vikings", "Baltimore Ravens", "Atlanta Falcons"];
  const o = {
    id: "order_multi",
    status: "UNPAID",
    buyer_nickname: "whale",
    line_items: teams.map((t, i) => ({ id: `li_${i}`, sku_id: `s${i}`, sku_name: t, sale_price: "5.00" })),
  };
  const events = orderToEvents(o, { sport: "nfl" });
  assert.equal(events.length, 4);
  assert.deepEqual(events.map((e) => e.payload.code), ["ARI", "MIN", "BAL", "ATL"]);
  assert.equal(new Set(events.map((e) => e.payload.saleId)).size, 4);
  assert.ok(events.every((e) => e.payload.buyer === "whale"));
});

test("a saleFormat outside fixed or auction is rejected by the contract", () => {
  const [e] = orderToEvents(order(), { sport: "nfl" });
  const r = validateSaleEvent({ ...e.payload, saleFormat: "bogus" }, { platform: "tiktok" });
  assert.equal(r.ok, false);
});

/* ---- 2026-10-30: sku_name "Default" must not hide the listing title ---- */
const dflt = (over = {}) => order({ line_items: [{ id: "li_d", product_id: "p_d", sku_id: "sku_d", sku_name: "Default", product_name: "Minnesota Vikings", sale_price: "5.00", ...over }] });

test("single-variant listing: sku_name Default falls back to product_name", () => {
  const events = orderToEvents(dflt(), { overlayId: "x", sport: "nfl" });
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.code, "MIN");
  assert.equal(events[0].payload.title, "Minnesota Vikings");
});

test("nickname-only product_name resolves with Default sku", () => {
  const events = orderToEvents(dflt({ product_name: "Vikings" }), { overlayId: "x", sport: "nfl" });
  assert.equal(events[0].payload.code, "MIN");
});

test("variant that names the team still wins over the listing title", () => {
  const events = orderToEvents(dflt({ sku_name: "Arizona Cardinals", product_name: "Surprise Break Spot" }), { overlayId: "x", sport: "nfl" });
  assert.equal(events[0].payload.code, "ARI");
});

test("unresolvable listing reports the real product name, not Default", () => {
  const drops = [];
  const events = orderToEvents(dflt({ product_name: "Mystery Repack Box" }), { overlayId: "x", sport: "nfl", onDrop: (reason, d) => drops.push({ reason, ...d }) });
  assert.equal(events.length, 0);
  assert.equal(drops[0].reason, "no_matching_tile");
  assert.equal(drops[0].rawTitle, "Mystery Repack Box");
  assert.equal(drops[0].skuName, "Default");
  assert.equal(drops[0].listingTitle, "Mystery Repack Box");
});

test("both names Default or empty is unusable_title", () => {
  const drops = [];
  const events = orderToEvents(dflt({ product_name: "" }), { overlayId: "x", sport: "nfl", onDrop: (reason, d) => drops.push({ reason, ...d }) });
  assert.equal(events.length, 0);
  assert.equal(drops[0].reason, "unusable_title");
});


/* 2026-10-30: old orders must never reach the board */
import { isOutsideBoardWindow } from "../src/normalize.js";
test("board window: an order from weeks ago is outside, one from minutes ago is inside", () => {
  const now = Date.now();
  assert.equal(isOutsideBoardWindow({ create_time: Math.floor((now - 20 * 86400e3) / 1000) }, now), true);
  assert.equal(isOutsideBoardWindow({ create_time: Math.floor((now - 5 * 60e3) / 1000) }, now), false);
});
test("board window: edges, ms timestamps, and a missing create_time stays fresh", () => {
  const now = 1_800_000_000_000;
  const w = 6 * 3600 * 1000;
  assert.equal(isOutsideBoardWindow({ create_time: (now - w + 1000) / 1000 }, now, w), false);
  assert.equal(isOutsideBoardWindow({ create_time: (now - w - 1000) / 1000 }, now, w), true);
  assert.equal(isOutsideBoardWindow({ create_time: now - w - 1000 }, now, w), true); // ms form
  assert.equal(isOutsideBoardWindow({}, now, w), false);
  assert.equal(isOutsideBoardWindow({ create_time: "garbage" }, now, w), false);
});

// ---- 2026-12-07 multi-sport fallback: active layout first, safe cross-sport second ----
import { resolveTeam } from "../src/normalize.js";

const one = (name, sport) => orderToEvents(order({ line_items: [{ id: "li_x", sku_id: "s", product_id: "p", sku_name: "Default", product_name: name, sale_price: "5.00", currency: "USD" }] }), { overlayId: "o", sport });

test("active sport still wins: an NFL team on an NFL board is unchanged", () => {
  assert.deepEqual(resolveTeam("Minnesota Vikings", "nfl"), { code: "MIN", sport: "nfl" });
});
test("NBA team on an NFL board now resolves and stamps the NBA sport", () => {
  const [e] = one("Miami Heat", "nfl");
  assert.equal(e.payload.code, "MIA");
  assert.equal(e.payload.sport, "nba");
});
test("every NBA team name from the Coldcollector log resolves", () => {
  for (const n of ["LA Clippers", "Denver Nuggets", "Houston Rockets", "Minnesota Timberwolves", "San Antonio Spurs", "Orlando Magic", "Philadelphia Sixers", "New Orleans Pelicans", "Cleveland Cavaliers", "Chicago Bulls", "Golden State Warriors", "Washington Wizards", "Indiana Pacers", "Detroit Pistons", "Boston Celtics", "Atlanta Hawks", "Sacramento Kings", "Oklahoma City Thunder", "Portland Trail Blazers", "Toronto Raptors", "Phoenix Suns", "Charlotte Hornets", "New York Knicks", "Dallas Mavericks", "Brooklyn Nets", "Utah Jazz", "Milwaukee Bucks", "Memphis Grizzlies"]) {
    assert.equal(resolveTeam(n, "nfl").sport, "nba", n);
  }
});
test("a hobby box never lights a tile (the substring trap: 'Class' contains 'as')", () => {
  for (const n of ["2025 Topps Signature Class Football Blaster Box", "2026-2027 Topps Flagship NBA Hobby Box", "Blizzard Sports Team Break", "Single card", "Travis Kelce", "NIL V-Z"]) {
    assert.equal(resolveTeam(n, "nfl").code, "", n);
    assert.equal(one(n, "nba").length, 0, n);
  }
});
test("nicknames that live in two sports are never guessed", () => {
  assert.equal(resolveTeam("Giants", "nfl").code, "");
  assert.equal(resolveTeam("Cardinals", "nba").code, "");
});
test("'kings' inside 'vikings' and 'hawks' inside 'seahawks' do not cross-match", () => {
  assert.deepEqual(resolveTeam("Minnesota Vikings", "nba"), { code: "MIN", sport: "nfl" });
  assert.deepEqual(resolveTeam("Seattle Seahawks", "nba"), { code: "SEA", sport: "nfl" });
});
test("numbered slots and unknown sport nil behave as before", () => {
  assert.equal(resolveTeam("#22", "nfl").code, "CUSTOM_022");
  assert.equal(resolveTeam("Miami Heat", "nil").code, "MIA");
});
