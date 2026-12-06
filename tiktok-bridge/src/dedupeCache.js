/**
 * Tiny in-memory LRU set used to remember which sales this process has already checked or
 * written, so the 5 minute reconcile pass does not re-query bridge_events for every sale.
 * Pure module on purpose (no imports) so it can be unit tested without Supabase.
 * Memory only: a restart empties it and the database check takes over again, so the
 * "survives restarts" guarantee in store.js is unchanged.
 */
export class LruSet {
  constructor(max = 50000) { this.max = Math.max(1, max | 0); this.m = new Map(); }
  has(k) {
    if (!this.m.has(k)) return false;
    this.m.delete(k); this.m.set(k, 1); // refresh recency
    return true;
  }
  add(k) {
    if (this.m.has(k)) this.m.delete(k);
    this.m.set(k, 1);
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value);
  }
  get size() { return this.m.size; }
}
export const emittedKey = (bridgeKey, saleId, code) => `E|${bridgeKey}|${saleId}|${code ?? ""}`;
export const unmatchedKey = (bridgeKey, saleId) => `U|${bridgeKey}|${saleId}`;
