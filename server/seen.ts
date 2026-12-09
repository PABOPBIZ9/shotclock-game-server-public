/**
 * Recently seen questions per player, so back-to-back games feel fresh.
 * A match asks for the players' "avoid" scores (see quiz.ts buildFromPool): unseen questions score 0, and a question
 * the players saw recently scores higher, so least-recently-seen questions are drawn first. The same score map is
 * used for every player in the match, so everyone still gets identical questions in identical order.
 * Kept in memory and (best effort) in Neon so it survives restarts.
 */
import { neon } from "@neondatabase/serverless";

const KEEP = 150; // ~11 games of 13 questions per player
const MAX_PLAYERS_SCANNED = 3000;

export class SeenStore {
  private m = new Map<string, string[]>();
  private dirty = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writes: Promise<void> = Promise.resolve();
  durability: { store: "neon" | "memory"; players: number; lastError?: string } = { store: "memory", players: 0 };
  constructor(private db = (process.env.DATABASE_URL || "").trim()) {}

  /** question id -> sum of recency ranks over the given players (1 = oldest remembered, KEEP = newest). */
  avoidFor(playerIds: Iterable<string>): Map<string, number> {
    const out = new Map<string, number>();
    let n = 0;
    for (const id of playerIds) {
      if (++n > MAX_PLAYERS_SCANNED) break;
      const list = this.m.get(id);
      if (!list) continue;
      for (let i = 0; i < list.length; i++) out.set(list[i], (out.get(list[i]) ?? 0) + i + 1);
    }
    return out;
  }

  record(playerIds: Iterable<string>, questionIds: string[]) {
    for (const id of playerIds) {
      const cur = (this.m.get(id) ?? []).filter((q) => !questionIds.includes(q));
      cur.push(...questionIds);
      this.m.set(id, cur.slice(-KEEP));
      this.dirty.add(id);
    }
    this.durability.players = this.m.size;
    this.schedule();
  }

  get(id: string) { return this.m.get(id)?.slice() ?? []; }

  private schedule() {
    if (!this.db || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 5000);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private flush() {
    const ids = [...this.dirty].slice(0, 500);
    for (const id of ids) this.dirty.delete(id);
    if (this.dirty.size) this.schedule();
    if (!ids.length) return;
    const q = neon(this.db);
    this.writes = this.writes.then(async () => {
      await this.schema(q);
      for (const id of ids) {
        const data = JSON.stringify(this.m.get(id) ?? []);
        await q`INSERT INTO sc3_seen_q (user_id, ids, updated_at) VALUES (${id}, ${data}, now()) ON CONFLICT (user_id) DO UPDATE SET ids = EXCLUDED.ids, updated_at = now()`;
      }
      this.durability.store = "neon";
    }).catch((e) => { this.durability.lastError = (e as Error).message; console.warn("seen-questions write failed", (e as Error).message); });
  }

  private ready: Promise<void> | null = null;
  private schema(q: ReturnType<typeof neon>) {
    if (!this.ready) this.ready = (async () => { await q`CREATE TABLE IF NOT EXISTS sc3_seen_q (user_id text PRIMARY KEY, ids text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`; })().catch((e) => { this.ready = null; throw e; });
    return this.ready;
  }

  async hydrate() {
    if (!this.db) return;
    const q = neon(this.db);
    await this.schema(q);
    const rows = (await q`SELECT user_id, ids FROM sc3_seen_q ORDER BY updated_at DESC LIMIT 20000`) as { user_id: string; ids: string }[];
    for (const r of rows) {
      if (this.m.has(r.user_id)) continue;
      try { const ids = JSON.parse(r.ids); if (Array.isArray(ids)) this.m.set(r.user_id, ids.map(String).slice(-KEEP)); } catch { /* skip bad row */ }
    }
    this.durability = { ...this.durability, store: "neon", players: this.m.size };
  }
}
