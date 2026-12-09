/**
 * Game book for the owner desk: one record per match (players, questions, answer timeline, results),
 * provably-fair groundwork (server seed committed before play, revealed after), admin audit log and bans.
 * Write-through to Neon when DATABASE_URL is set (sc3_games, sc3_admin_audit, sc3_bans). No wallet keys here.
 */
import { createHash, randomBytes } from "node:crypto";
import { neon } from "@neondatabase/serverless";

export type GamePlayer = {
  id: string; name: string; wallet?: string; userId?: string; entryId?: string;
  place?: number; score?: number; correct?: number; timeMs?: number; best?: number; eliminated?: boolean;
};
export type GameQuestion = { i: number; cardId?: string; prompt?: string; choices?: string[]; answerIndex?: number; startedAt?: number; deadline?: number };
export type GameAnswer = { p: string; i: number; c?: number; at: number; ok?: boolean };
export type GameEvent = { at: number; kind: string; by?: string; note?: string; detail?: Record<string, unknown> };
export type Game = {
  id: string; key: string; format: string; speed: string; deckId: string; size: number; tier: string; paid: boolean;
  createdAt: number; finishedAt?: number; status: "ongoing" | "finished" | "aborted";
  closedAt?: number; closedBy?: string; closeNote?: string;
  players: GamePlayer[]; rankGroups?: string[][];
  questions: GameQuestion[]; answers: GameAnswer[];
  /** commit = sha256(serverSeed) is recorded before the first question; serverSeed is revealed when the game ends.
   *  Question order = buildQuestions(deck, 31, seed) where seed = first 31 bits of sha256(serverSeed + ":questions"). */
  fair?: { commit: string; serverSeed?: string; seed?: number; algo: string };
  events: GameEvent[];
};
export type Audit = { id?: number; at: number; admin: string; action: string; target: string; detail?: Record<string, unknown> };
export type Ban = { subject: string; kind: "wallet" | "user"; reason: string; by: string; at: number };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const MAX_GAMES = 5000;

export function fairSeed() {
  const serverSeed = randomBytes(32).toString("hex");
  const seed = parseInt(sha(serverSeed + ":questions").slice(0, 8), 16) >>> 1;
  return { serverSeed, seed, commit: sha(serverSeed) };
}
/** Anyone can check a revealed game: commit matches and seed derives from the seed. */
export function verifyFair(f: { commit: string; serverSeed?: string; seed?: number }) {
  if (!f.serverSeed) return false;
  return sha(f.serverSeed) === f.commit && (parseInt(sha(f.serverSeed + ":questions").slice(0, 8), 16) >>> 1) === f.seed;
}

type Sql = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Snap = {
  id: string; format: string; speed: string; deckId: string; phase: string; qIndex: number; maxPlayers: number; deadline?: number; secondsPerQ: number;
  question?: { id?: string; cardId?: string; prompt?: string; choices?: string[]; answerIndex?: number };
  players: { id: string; name: string; answered: boolean; lastChoice?: number }[];
};

export class GameBook {
  games = new Map<string, Game>();
  audit: Audit[] = [];
  bans = new Map<string, Ban>();
  private pendingSeeds = new Map<string, { serverSeed: string; seed: number; commit: string }>();
  private dirty = new Set<string>();
  private writes: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  durability: { store: "neon" | "memory"; hydrated: boolean; lastError?: string } = { store: "memory", hydrated: false };

  constructor(private now: () => number = Date.now, private db = (process.env.DATABASE_URL || "").trim()) {}

  /** Seed for a new match (called by the lobby before questions are built). */
  seedFor(matchId: string) {
    const f = fairSeed();
    this.pendingSeeds.set(matchId, f);
    return f.seed;
  }

  /** Called with every match snapshot the server pushes: builds the timeline without touching game rules. */
  observe(s: Snap, ctx: { tier: string; paid: boolean; key?: string; walletOf?: (pid: string) => string | undefined; userOf?: (pid: string) => string | undefined; entryOf?: (pid: string) => string | undefined }) {
    const now = this.now();
    let g = this.games.get(s.id);
    if (!g) {
      const f = this.pendingSeeds.get(s.id);
      this.pendingSeeds.delete(s.id);
      g = {
        id: s.id, key: ctx.key ?? `${s.format}:${s.speed}:${s.deckId}:${s.maxPlayers}:${ctx.tier}`, format: s.format, speed: s.speed, deckId: s.deckId,
        size: s.maxPlayers, tier: ctx.tier, paid: ctx.paid, createdAt: now, status: "ongoing",
        players: s.players.map((p) => ({ id: p.id, name: p.name, wallet: ctx.walletOf?.(p.id), userId: ctx.userOf?.(p.id), entryId: ctx.entryOf?.(p.id) })),
        questions: [], answers: [], events: [{ at: now, kind: "started", note: `${s.players.length} players` }],
        fair: f ? { commit: f.commit, seed: f.seed, algo: "seed = sha256(serverSeed+':questions')[0:8]>>>1. The draw = buildQuestions(deck, 31, seed, avoid): the seed shuffles the deck pool and the answer order, then questions the seated players have seen least recently are moved first (avoid = the recently-seen lists of the seated players). So the server seed alone does not reproduce the questions; use the seed together with the avoid list. The questions actually asked are recorded in this game's questions list." } : undefined,
      };
      if (f) (g as Game & { _seed?: string })._seed = f.serverSeed;
      this.games.set(g.id, g);
      this.trim();
      this.touch(g.id);
    }
    if (s.qIndex >= 0 && s.question) {
      let q = g.questions.find((x) => x.i === s.qIndex);
      if (!q) {
        q = { i: s.qIndex, cardId: s.question.cardId ?? s.question.id, prompt: s.question.prompt, choices: s.question.choices, startedAt: s.deadline ? s.deadline - s.secondsPerQ * 1000 : now, deadline: s.deadline };
        g.questions.push(q);
      }
      if (s.question.answerIndex !== undefined) q.answerIndex = s.question.answerIndex;
      for (const p of s.players) {
        const a = g.answers.find((x) => x.p === p.id && x.i === s.qIndex);
        if (p.answered && !a) g.answers.push({ p: p.id, i: s.qIndex, at: now });
        if ((s.phase === "reveal" || s.phase === "finished") && p.lastChoice !== undefined) {
          const rec = a ?? g.answers.find((x) => x.p === p.id && x.i === s.qIndex);
          if (rec && rec.c === undefined) { rec.c = p.lastChoice; rec.ok = q.answerIndex !== undefined ? p.lastChoice === q.answerIndex : undefined; }
        }
      }
    }
  }

  /** Match finished: final standings, reveal the server seed. */
  finish(m: { id: string; players: { id: string; score: number; correct: number; timeMs: number; best?: number; eliminated: boolean }[]; rankGroups(): string[][]; questions?: { cardId?: string; answerIndex?: number }[]; qIndex?: number }, extra?: { payouts?: number }) {
    const g = this.games.get(m.id);
    if (!g) return;
    const groups = m.rankGroups();
    const place = new Map<string, number>();
    let n = 0;
    for (const grp of groups) { grp.forEach((id) => place.set(id, n + 1)); n += grp.length; }
    for (const p of m.players) {
      const gp = g.players.find((x) => x.id === p.id);
      if (gp) Object.assign(gp, { place: place.get(p.id), score: Math.round(p.score), correct: p.correct, timeMs: p.timeMs, best: p.best ?? 0, eliminated: p.eliminated });
    }
    if (m.questions && m.qIndex !== undefined) for (const q of g.questions) if (q.answerIndex === undefined) q.answerIndex = m.questions[q.i]?.answerIndex;
    for (const a of g.answers) if (a.ok === undefined && a.c !== undefined) { const q = g.questions.find((x) => x.i === a.i); if (q?.answerIndex !== undefined) a.ok = a.c === q.answerIndex; }
    g.rankGroups = groups;
    g.status = "finished";
    g.finishedAt = this.now();
    const sd = (g as Game & { _seed?: string })._seed;
    if (g.fair && sd) { g.fair.serverSeed = sd; delete (g as Game & { _seed?: string })._seed; }
    g.events.push({ at: g.finishedAt, kind: "finished", note: extra?.payouts ? `${extra.payouts} prize payout(s) queued` : undefined });
    this.touch(g.id);
  }

  /** After a restart, games still "ongoing" can never finish. */
  markAbortedExcept(live: Set<string>) {
    for (const g of this.games.values()) if (g.status === "ongoing" && !live.has(g.id)) {
      g.status = "aborted"; g.events.push({ at: this.now(), kind: "aborted", note: "server restarted mid-game" }); this.touch(g.id);
    }
  }

  event(id: string, e: Omit<GameEvent, "at">) {
    const g = this.games.get(id);
    if (!g) return;
    g.events.push({ at: this.now(), ...e });
    this.touch(id);
  }

  close(id: string, by: string, note?: string) {
    const g = this.games.get(id);
    if (!g) throw new Error("Unknown game");
    g.closedAt = this.now(); g.closedBy = by; g.closeNote = note;
    g.events.push({ at: g.closedAt, kind: "closed", by, note });
    this.touch(id);
    return g;
  }

  log(a: Omit<Audit, "at">) {
    const rec = { at: this.now(), ...a };
    this.audit.push(rec);
    if (this.audit.length > 20000) this.audit.splice(0, this.audit.length - 20000);
    this.queue(async (q) => { await q`INSERT INTO sc3_admin_audit (at, admin, action, target, detail) VALUES (${new Date(rec.at).toISOString()}, ${rec.admin}, ${rec.action}, ${rec.target}, ${JSON.stringify(rec.detail ?? {})}::jsonb)`; });
    return rec;
  }

  isBanned(...subjects: (string | undefined)[]) {
    return subjects.some((s) => !!s && this.bans.has(s));
  }
  setBan(subject: string, kind: Ban["kind"], banned: boolean, by: string, reason = "") {
    if (!subject) throw new Error("Nothing to ban");
    if (banned) {
      const b: Ban = { subject, kind, reason: reason.slice(0, 200), by, at: this.now() };
      this.bans.set(subject, b);
      this.queue(async (q) => { await q`INSERT INTO sc3_bans (subject, kind, reason, by_admin, at) VALUES (${b.subject}, ${b.kind}, ${b.reason}, ${b.by}, ${new Date(b.at).toISOString()}) ON CONFLICT (subject) DO UPDATE SET reason = EXCLUDED.reason, by_admin = EXCLUDED.by_admin, at = EXCLUDED.at`; });
    } else {
      this.bans.delete(subject);
      this.queue(async (q) => { await q`DELETE FROM sc3_bans WHERE subject = ${subject}`; });
    }
  }

  /** Public view of a game (server seed only once revealed). */
  view(g: Game) {
    const { _seed, ...rest } = g as Game & { _seed?: string };
    void _seed;
    return rest;
  }

  private trim() {
    if (this.games.size <= MAX_GAMES) return;
    const old = [...this.games.values()].filter((g) => g.status !== "ongoing").sort((a, b) => a.createdAt - b.createdAt);
    for (const g of old.slice(0, this.games.size - MAX_GAMES)) this.games.delete(g.id);
  }

  private touch(id: string) {
    this.dirty.add(id);
    if (!this.db || this.timer) return;
    // Batch game writes every 2s (answers arrive several times a second).
    this.timer = setTimeout(() => { this.timer = null; this.flushDirty(); }, 2000) as unknown as ReturnType<typeof setInterval>;
  }
  private flushDirty() {
    const ids = [...this.dirty]; this.dirty.clear();
    for (const id of ids) {
      const g = this.games.get(id);
      if (!g) continue;
      const data = JSON.stringify(g);
      this.queue(async (q) => { await q`INSERT INTO sc3_games (id, status, created_at, updated_at, data) VALUES (${g.id}, ${g.status}, ${new Date(g.createdAt).toISOString()}, now(), ${data}::jsonb) ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = now(), data = EXCLUDED.data`; });
    }
  }
  /** Wait for pending writes (tests, admin actions). */
  async flush() { if (this.timer) { clearTimeout(this.timer as unknown as number); this.timer = null; this.flushDirty(); } await this.writes; }

  private ready: Promise<void> | null = null;
  private schema(q: Sql) {
    if (!this.ready) this.ready = (async () => {
      await q`CREATE TABLE IF NOT EXISTS sc3_games (id text PRIMARY KEY, status text NOT NULL, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), data jsonb NOT NULL)`;
      await q`CREATE INDEX IF NOT EXISTS sc3_games_created ON sc3_games (created_at)`;
      await q`CREATE TABLE IF NOT EXISTS sc3_admin_audit (id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), admin text NOT NULL, action text NOT NULL, target text NOT NULL, detail jsonb)`;
      await q`CREATE TABLE IF NOT EXISTS sc3_bans (subject text PRIMARY KEY, kind text NOT NULL, reason text, by_admin text, at timestamptz NOT NULL DEFAULT now())`;
    })().catch((e) => { this.ready = null; throw e; });
    return this.ready;
  }
  private queue(fn: (q: Sql) => Promise<void>) {
    if (!this.db) return;
    const q = neon(this.db);
    this.writes = this.writes.then(async () => { await this.schema(q); await fn(q); }).catch((e) => { this.durability.lastError = (e as Error).message; console.warn("gamebook write failed", (e as Error).message); });
  }

  async hydrate() {
    if (!this.db) return;
    const q = neon(this.db);
    await this.schema(q);
    const rows = (await q`SELECT data FROM sc3_games ORDER BY created_at DESC LIMIT ${MAX_GAMES}`) as { data: Game }[];
    for (const r of rows) if (!this.games.has(r.data.id)) this.games.set(r.data.id, r.data);
    const au = (await q`SELECT id, at, admin, action, target, detail FROM sc3_admin_audit ORDER BY id DESC LIMIT 20000`) as { id: number; at: string; admin: string; action: string; target: string; detail: Record<string, unknown> }[];
    this.audit = au.reverse().map((a) => ({ id: Number(a.id), at: new Date(a.at).getTime(), admin: a.admin, action: a.action, target: a.target, detail: a.detail ?? undefined }));
    const bans = (await q`SELECT subject, kind, reason, by_admin, at FROM sc3_bans`) as { subject: string; kind: string; reason: string; by_admin: string; at: string }[];
    for (const b of bans) this.bans.set(b.subject, { subject: b.subject, kind: b.kind === "user" ? "user" : "wallet", reason: b.reason ?? "", by: b.by_admin ?? "", at: new Date(b.at).getTime() });
    this.durability = { store: "neon", hydrated: true };
  }
}
