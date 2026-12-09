/**
 * Scheduled multi-table tournaments (Blastoff Sunday: Launch Day).
 *
 * Built on the existing Match engine: every round seats the remaining field at
 * tables of up to 9. All tables in a round get the SAME questions (one seed), so
 * the whole round is ranked together: most correct, then fastest total time.
 * The top third (at least 6) advances; once 9 or fewer remain they play the
 * final table. Short breaks between rounds. Paid entries reuse the paid ledger
 * (same intent/confirm/on-chain verification); prizes land in the admin payout
 * queue. Transport-agnostic and time-injected so it can be tested without sockets.
 */
import { createHash, randomInt } from "node:crypto";
import { DECKS, defaultDeckId, getDeck, isPlayableDeck } from "../src/shared/decks";
import { ENTRY_TIERS, prizePool, type TierId } from "../src/shared/config";
import { Match, QUESTIONS_PER_GAME, SPEEDS, type MatchSnapshot, type Speed } from "../src/shared/match";
import type { PaidLedger } from "./paid/ledger";

/** Launch Day start (one instant for every tier). Override with MTT_LAUNCH_START (ISO) to reschedule without a code change. */
export const LAUNCH_START_DEFAULT = Date.UTC(2026, 10, 29, 14, 30, 0);

export const MTT_RULES = {
  tableMax: 9,
  finalTableMax: 9,
  /** Share of a round that advances (top third), never fewer than this many. */
  advanceMin: 6,
  breakMs: 3 * 60_000,
  finalBreakMs: 5 * 60_000,
  speed: "regular" as Speed,
  /** Default deck for tournaments that do not name one: "mixed" when the question bank is loaded (see defaultDeckId()). */
  deckId: "mixed",
  minPaid: 3,
  minFree: 2,
  maxField: 2000,
};

export interface MttDef {
  id: string;
  name: string;
  short: string;
  series: string;
  tier: TierId;
  tierLabel: string;
  entrySol: number;
  paid: boolean;
  startAt: number;
  minPlayers: number;
  maxPlayers: number;
  /** Deck for every round of this event. Defaults to Mixed. */
  deckId?: string;
}

export function launchStart(env: Record<string, string | undefined> = process.env) {
  const t = Date.parse(env.MTT_LAUNCH_START || "");
  return Number.isFinite(t) ? t : LAUNCH_START_DEFAULT;
}

export function launchDayDefs(startAt = launchStart()): MttDef[] {
  return ENTRY_TIERS.map((t) => ({
    id: `launch-${t.id}`,
    name: `Blastoff Sunday: Launch Day · ${t.label}`,
    short: "Launch Day",
    series: "Blastoff Sunday",
    tier: t.id,
    tierLabel: t.label,
    entrySol: t.entrySol,
    paid: t.paid,
    startAt,
    minPlayers: t.paid ? MTT_RULES.minPaid : MTT_RULES.minFree,
    maxPlayers: MTT_RULES.maxField,
  }));
}

/** How many players move on from a round of n (top third, min 6). n <= 9 means this round IS the final table. */
export function advanceCount(n: number) {
  if (n <= MTT_RULES.finalTableMax) return 1;
  return Math.min(n - 1, Math.max(MTT_RULES.advanceMin, Math.ceil(n / 3)));
}

/** Field size at the start of each round, e.g. 100 -> [100, 34, 12, 6]. Last entry is the final table. */
export function roundPlan(n: number): number[] {
  const out: number[] = [];
  let k = Math.max(0, n);
  if (k < 2) return [k];
  while (k > MTT_RULES.finalTableMax) { out.push(k); k = advanceCount(k); }
  out.push(k);
  return out;
}

/** Split n players into ceil(n/9) balanced tables. */
export function tableSizes(n: number): number[] {
  if (n <= MTT_RULES.finalTableMax) return [n];
  const k = Math.ceil(n / MTT_RULES.tableMax);
  return Array.from({ length: k }, (_, i) => Math.floor(n / k) + (i < n % k ? 1 : 0));
}

/** Share of the field that gets paid (18-theme): 18% of entrants, rounded up, min 1. */
export const PAID_PCT = 18;
export function mttPlacesPaid(n: number) {
  if (n <= 1) return 1;
  return Math.min(n, Math.max(1, Math.ceil((n * PAID_PCT) / 100)));
}

/** Launch Day Freeroll: a guaranteed 350,000 PlayPoints pool ("tree fiddy"). Pays 18% of the field, never fewer than 9 places, so a small field (9 or fewer) all place. */
export const LAUNCH_FREEROLL_POOL = 350_000;
export const LAUNCH_FREEROLL_MIN_PLACES = 9;
export const isLaunchFreeroll = (d: { paid: boolean; id: string }) => !d.paid && d.id.startsWith("launch-");
export function launchFreerollPlaces(n: number) {
  return Math.max(1, Math.min(n, Math.max(LAUNCH_FREEROLL_MIN_PLACES, mttPlacesPaid(n))));
}
/** Points per place for the Launch Day Freeroll (sum = LAUNCH_FREEROLL_POOL, top-heavy 1/(i+1) curve). */
export function launchFreerollTable(n: number): number[] {
  const paid = launchFreerollPlaces(n);
  const w = Array.from({ length: paid }, (_, i) => 1 / (i + 1));
  const sum = w.reduce((a, b) => a + b, 0);
  const pts = w.map((x) => Math.floor((LAUNCH_FREEROLL_POOL * x) / sum));
  pts[0] += LAUNCH_FREEROLL_POOL - pts.reduce((a, b) => a + b, 0);
  return pts;
}

/** Fraction of the net pool per place (sums to 1). Top-heavy with a min-cash of ~1.5x the buy-in on bigger fields. */
export function mttPayoutTable(n: number): number[] {
  const paid = mttPlacesPaid(n);
  if (paid === 1) return [1];
  if (paid === 2) return [0.65, 0.35];
  if (paid === 3) return [0.5, 0.3, 0.2];
  const w = Array.from({ length: paid }, (_, i) => 1 / (i + 1));
  const sum = w.reduce((a, b) => a + b, 0);
  let f = w.map((x) => x / sum);
  // Min-cash floor: 1.5 buy-ins = 1.5 / (n * 0.8889) of the net pool.
  const floor = 1.5 / (n * 0.8889);
  if (f[paid - 1] < floor && floor * paid < 1) {
    const extra = f.reduce((a, x) => a + Math.max(0, floor - x), 0);
    const above = f.reduce((a, x) => a + (x > floor ? x - floor : 0), 0);
    f = f.map((x) => (x <= floor ? floor : x - ((x - floor) / above) * extra));
  }
  const s = f.reduce((a, b) => a + b, 0);
  return f.map((x) => x / s);
}

/** Split `net` (human units) by place with ties sharing the places they occupy. Micro-unit floor; dust stays in the pool. */
export function splitByTable(net: number, table: number[], rankGroups: string[][]) {
  const total = Math.round(net * 1e6);
  const out: { id: string; place: number; amount: number }[] = [];
  let place = 0;
  for (const g of rankGroups) {
    const share = g.reduce((s, _, i) => s + (table[place + i] ?? 0), 0);
    const each = Math.floor((total * share) / g.length);
    for (const id of g) if (each > 0) out.push({ id, place: place + 1, amount: each / 1e6 });
    place += g.length;
  }
  return out;
}

/** Freeroll prizes are PlayPoints (no cash value). */
export function freerollPoints(place: number, paid: number) {
  if (place > paid) return 0;
  return [5000, 3000, 2000][place - 1] ?? 1000;
}

/**
 * Small-field freerolls: when a FREE scheduled tournament (not Launch Day) has SMALL_FIELD_MAX or fewer players,
 * nobody busts out empty-handed: every finisher gets PlayPoints, scaled by finish. Paid SOL events never change.
 */
export const SMALL_FIELD_MAX = 5;
export const SMALL_FIELD_POINTS = [5000, 3000, 2000, 1188, 900];
export const smallFieldEligible = (d: { paid: boolean; id: string }) => !d.paid && !d.id.startsWith("launch-");
export const isSmallField = (d: { paid: boolean; id: string }, n: number) => smallFieldEligible(d) && n >= 2 && n <= SMALL_FIELD_MAX;
export const smallFieldPoints = (place: number) => SMALL_FIELD_POINTS[place - 1] ?? SMALL_FIELD_POINTS[SMALL_FIELD_POINTS.length - 1];

/** PlayPoints for taking part (before the OG/beta multiplier), awarded once round 1 ends and only to players who answered at least one question. Registering alone earns nothing, so sign-ups can't be farmed. */
export const REG_POINTS: Record<string, number> = { free: 1188, mini: 1800, micro: 3456, low: 5400, mid: 9000, degen: 18000, whale: 36000 };
/** Shown when a player tries to join a second event that starts at the same moment. Names the event they're already in. */
export const sameTimeMsg = (other: Tournament) => `You're already registered for ${other.def.name}, which starts at the same time. You can play one tournament per start time.`;
export const ROUND_POINTS = 369; // each round survived
export const FINAL_TABLE_POINTS = 3456;

export const pidFor = (key: string) => "p" + createHash("sha256").update("mtt|" + key).digest("hex").slice(0, 16);

export interface Participant {
  pid: string;
  name: string;
  userId?: string;
  wallet?: string;
  entryId?: string;
  regAt: number;
  /** Round (1-based) they were knocked out in; undefined while alive. */
  outRound?: number;
  last?: { correct: number; timeMs: number };
  place?: number;
  prizeSol?: number;
  prizePts?: number;
}

export interface FreeReg { eventId: string; userId: string; name: string; regAt: number }
export interface Link { eventId: string; entryId: string; userId: string; name: string }

export interface MttStore {
  load(): Promise<{ regs: FreeReg[]; links: Link[] }>;
  saveReg(r: FreeReg): Promise<void>;
  deleteReg(eventId: string, userId: string): Promise<void>;
  saveLink(l: Link): Promise<void>;
}

export interface MttHooks {
  now(): number;
  /** Send to a socket room (pid rooms and "mtt:<eventId>" watcher rooms). */
  emit(room: string, event: string, data: unknown): void;
  /** Is a socket for this pid connected right now? */
  online(pid: string): boolean;
  /** Award PlayPoints once per (userId, key). */
  award?(userId: string, key: string, base: number, reason: string): Promise<unknown>;
  /** A round table finished (results/points recording). */
  onTable?(t: { eventId: string; tier: string; round: number; final: boolean; match: Match; users: Map<string, string> }): void;
  log?(msg: string): void;
  /** Recently-seen scores for these players (higher = seen more recently), so a round draws fresh questions first. */
  avoid?(playerIds: string[]): ReadonlyMap<string, number>;
  /** A round's questions were chosen: remember them for these players. */
  onRoundQuestions?(playerIds: string[], questionIds: string[]): void;
}

type Phase = "scheduled" | "round" | "break" | "finished" | "cancelled";

interface Round { n: number; final: boolean; seed: number; tables: Match[]; startedAt: number; field: number }

export class Tournament {
  phase: Phase = "scheduled";
  parts = new Map<string, Participant>();
  rounds: Round[] = [];
  nextAt?: number;
  cancelReason?: string;
  finishedAt?: number;
  seq = 0;
  /** Players who answered at least one question in round 1. */
  played?: Set<string>;
  constructor(public def: MttDef) {}

  alive() { return [...this.parts.values()].filter((p) => p.outRound === undefined); }
  get round() { return this.rounds[this.rounds.length - 1]; }
}

const short = (w?: string) => (w ? `${w.slice(0, 4)}…${w.slice(-4)}` : "Player");

export class MttDirector {
  events = new Map<string, Tournament>();
  freeRegs = new Map<string, Map<string, FreeReg>>(); // eventId -> userId -> reg
  links = new Map<string, Link>(); // entryId -> link
  /** pid -> eventId of the table they are seated at. */
  seated = new Map<string, string>();

  constructor(defs: MttDef[], private hooks: MttHooks, private ledger?: PaidLedger, private store?: MttStore) {
    for (const d of defs) { this.events.set(d.id, new Tournament(d)); this.freeRegs.set(d.id, new Map()); }
  }

  /** Ticks wait for hydrate() so a restart never starts (or cancels) an event from half-loaded state. */
  ready = false;

  async hydrate() {
    try {
      if (this.store) {
        const { regs, links } = await this.store.load();
        for (const r of regs) this.freeRegs.get(r.eventId)?.set(r.userId, r);
        for (const l of links) this.links.set(l.entryId, l);
      }
    } finally {
      this.recoverAfterRestart();
      this.ready = true;
    }
  }

  private recoverAfterRestart() {
    // Boot after a start time with no live state (server restarted mid-event): refund paid entries, never leave money stuck.
    for (const t of this.events.values()) {
      if (this.hooks.now() >= t.def.startAt + 60_000 && t.phase === "scheduled") {
        const live = this.paidEntries(t.def.id).filter((e) => e.status === "paid" || e.status === "seated");
        const settled = this.paidEntries(t.def.id).some((e) => e.status === "settled");
        if (settled) { t.phase = "finished"; continue; }
        if (live.length) this.cancel(t, "The game server restarted during the event. Every entry is being refunded in full.");
        else { t.phase = "cancelled"; t.cancelReason = this.registrants(t).length ? "The event was interrupted by a server restart." : "Event window passed"; }
      }
    }
  }

  get(id: string) { return this.events.get(id); }

  private paidEntries(eventId: string) {
    if (!this.ledger) return [];
    const key = `mtt:${eventId}`;
    return [...this.ledger.entries.values()].filter((e) => e.tableKey === key);
  }

  /** Registered players: confirmed paid entries (paid tiers) or free registrations. */
  registrants(t: Tournament) {
    const out: { key: string; pid: string; name: string; userId?: string; wallet?: string; entryId?: string; regAt: number; status?: string; signature?: string }[] = [];
    if (t.def.paid) {
      for (const e of this.paidEntries(t.def.id)) {
        if (!["paid", "seated", "settled"].includes(e.status)) continue;
        const l = this.links.get(e.id);
        const key = l ? `u:${l.userId}` : `w:${e.wallet}`;
        out.push({ key, pid: pidFor(key), name: l?.name || short(e.wallet), userId: l?.userId, wallet: e.wallet, entryId: e.id, regAt: e.paidAt ?? e.createdAt, status: e.status, signature: e.signature });
      }
    } else {
      for (const r of this.freeRegs.get(t.def.id)!.values()) {
        const key = `u:${r.userId}`;
        out.push({ key, pid: pidFor(key), name: r.name, userId: r.userId, regAt: r.regAt });
      }
    }
    return out.sort((a, b) => a.regAt - b.regAt);
  }

  regOpen(t: Tournament) { return t.phase === "scheduled" && this.hooks.now() < t.def.startAt; }

  /** Is this user/wallet already in a different Launch Day event with the same start? (They all run at once.) */
  private otherEvent(eventId: string, userId?: string, wallet?: string) {
    for (const t of this.events.values()) {
      if (t.def.id === eventId) continue;
      if (t.def.startAt !== this.events.get(eventId)!.def.startAt) continue;
      if (t.phase === "finished" || t.phase === "cancelled") continue;
      if (t.def.paid) {
        for (const e of this.paidEntries(t.def.id)) {
          if (!["pending", "paid", "seated"].includes(e.status)) continue;
          if ((wallet && e.wallet === wallet) || (userId && this.links.get(e.id)?.userId === userId)) return t;
        }
      } else if (userId && this.freeRegs.get(t.def.id)!.has(userId)) return t;
    }
    return undefined;
  }

  /** Called before a paid intent is created for an mtt: table key. Throws to block the payment. */
  checkPaidIntent(tableKey: string, tier: string, wallet: string) {
    const id = tableKey.slice(4);
    const t = this.events.get(id);
    if (!t) throw new Error("Unknown tournament");
    if (!t.def.paid || t.def.tier !== tier) throw new Error("Wrong buy-in level for this tournament");
    if (!this.regOpen(t)) throw new Error("Registration is closed for this tournament");
    if (this.registrants(t).length >= t.def.maxPlayers) throw new Error("Tournament is full");
    const other = this.otherEvent(id, undefined, wallet);
    if (other) throw new Error(sameTimeMsg(other));
  }

  /** Free registration (signed-in users) or linking a confirmed paid entry to a profile. */
  async register(eventId: string, who: { userId: string; wallet?: string; wallets?: string[]; name: string }, entryId?: string) {
    const t = this.events.get(eventId);
    if (!t) throw new Error("Unknown tournament");
    const name = String(who.name || "Player").replace(/[^\p{L}\p{N} _.-]/gu, "").slice(0, 20) || "Player";
    if (t.def.paid) {
      if (!entryId) throw new Error("Pay the buy-in to register for this tournament");
      const e = this.ledger?.entries.get(entryId);
      if (!e || e.tableKey !== `mtt:${eventId}`) throw new Error("Entry not found for this tournament");
      if (!(who.wallets ?? (who.wallet ? [who.wallet] : [])).includes(e.wallet)) throw new Error("This entry was paid from a wallet that isn't on this login");
      if (!["paid", "seated", "settled"].includes(e.status)) throw new Error("Payment not confirmed yet");
      if (!this.links.has(e.id)) {
        // Only while registration is open (the pid can't change once seated).
        if (this.regOpen(t)) {
          const l: Link = { eventId, entryId: e.id, userId: who.userId, name };
          this.links.set(e.id, l);
          await this.store?.saveLink(l).catch((err) => this.hooks.log?.(`mtt link save failed ${(err as Error).message}`));
        }
      }
      return this.summary(eventId, who);
    }
    if (!this.regOpen(t)) throw new Error("Registration is closed for this tournament");
    const regs = this.freeRegs.get(eventId)!;
    if (!regs.has(who.userId)) {
      if (regs.size >= t.def.maxPlayers) throw new Error("Tournament is full");
      const other = this.otherEvent(eventId, who.userId, who.wallet);
      if (other) throw new Error(sameTimeMsg(other));
      const r: FreeReg = { eventId, userId: who.userId, name, regAt: this.hooks.now() };
      regs.set(who.userId, r);
      await this.store?.saveReg(r).catch((err) => this.hooks.log?.(`mtt reg save failed ${(err as Error).message}`));
    }
    return this.summary(eventId, who);
  }

  async unregister(eventId: string, userId: string) {
    const t = this.events.get(eventId);
    if (!t || t.def.paid || !this.regOpen(t)) return false;
    const ok = this.freeRegs.get(eventId)!.delete(userId);
    if (ok) await this.store?.deleteReg(eventId, userId).catch(() => {});
    return ok;
  }

  /** pids a signed-in socket can act as. */
  pidsFor(who: { userId?: string; wallet?: string; wallets?: string[] }) {
    const ws = [...new Set([...(who.wallets ?? []), ...(who.wallet ? [who.wallet] : [])])];
    return [who.userId ? pidFor(`u:${who.userId}`) : "", ...ws.map((w) => pidFor(`w:${w}`))].filter(Boolean);
  }

  tick() {
    if (!this.ready) return;
    const now = this.hooks.now();
    for (const t of this.events.values()) {
      try { this.tickOne(t, now); } catch (e) { this.hooks.log?.(`mtt tick ${t.def.id}: ${(e as Error).message}`); }
    }
  }

  private tickOne(t: Tournament, now: number) {
    if (t.phase === "scheduled" && now >= t.def.startAt) return this.begin(t, now);
    if (t.phase === "break" && t.nextAt && now >= t.nextAt) return this.startRound(t, now);
    if (t.phase === "round") {
      const r = t.round;
      for (const m of r.tables) {
        const before = m.phase;
        if (m.tick(now)) this.pushTable(t, m);
        if (before !== "finished" && m.phase === "finished") this.tableDone(t, r, m);
      }
      if (r.tables.every((m) => m.phase === "finished")) this.endRound(t, now);
    }
  }

  private begin(t: Tournament, now: number) {
    const regs = this.registrants(t);
    if (regs.length < t.def.minPlayers) {
      return this.cancel(t, `Fewer than ${t.def.minPlayers} players registered. ${t.def.paid ? "Every entry is refunded in full." : ""}`.trim());
    }
    for (const r of regs) t.parts.set(r.pid, { pid: r.pid, name: r.name, userId: r.userId, wallet: r.wallet, entryId: r.entryId, regAt: r.regAt });
    if (t.def.paid && this.ledger) this.ledger.markSeated(regs.map((r) => r.entryId!).filter(Boolean), `mtt:${t.def.id}`);
    this.hooks.log?.(`mtt ${t.def.id}: starting with ${regs.length}`);
    this.startRound(t, now);
  }

  private cancel(t: Tournament, reason: string) {
    t.phase = "cancelled";
    t.cancelReason = reason;
    if (t.def.paid && this.ledger) this.ledger.cancelTournament(t.def.id);
    this.hooks.log?.(`mtt ${t.def.id}: cancelled (${reason})`);
    this.broadcast(t);
  }

  private startRound(t: Tournament, now: number) {
    const alive = t.alive().sort(() => Math.random() - 0.5);
    const n = alive.length;
    const final = n <= MTT_RULES.finalTableMax;
    // Server-side unpredictable seed: all tables in the round get the same questions in the same order.
    const seed = randomInt(2 ** 31);
    const wanted = t.def.deckId ?? MTT_RULES.deckId;
    const deck = getDeck(isPlayableDeck(wanted) ? wanted : defaultDeckId()) ?? DECKS[0];
    const avoid = this.hooks.avoid?.(alive.map((p) => p.pid));
    const sizes = tableSizes(n);
    const round: Round = { n: t.rounds.length + 1, final, seed, tables: [], startedAt: now, field: n };
    let i = 0;
    sizes.forEach((size, ti) => {
      const m = new Match({
        id: `${t.def.id}-r${round.n}-t${ti + 1}-${t.seq++}`,
        format: size === 2 ? "headsup" : "sng", speed: MTT_RULES.speed, deck, seed, rankBy: "skill", maxPlayers: size, avoid,
      });
      for (const p of alive.slice(i, i + size)) { m.addPlayer({ id: p.pid, name: p.name, avatar: "🚀" }); this.seated.set(p.pid, t.def.id); }
      i += size;
      m.start(now);
      for (const p of m.players) if (!this.hooks.online(p.id)) m.setConnected(p.id, false);
      round.tables.push(m);
    });
    t.rounds.push(round);
    const first = round.tables[0];
    if (first) this.hooks.onRoundQuestions?.(alive.map((p) => p.pid), first.questions.slice(0, first.regulationTotal).map((q) => q.cardId));
    t.phase = "round";
    t.nextAt = undefined;
    for (const m of round.tables) this.pushTable(t, m);
    this.broadcast(t);
  }

  private tableDone(t: Tournament, r: Round, m: Match) {
    const users = new Map<string, string>();
    for (const p of m.players) { const u = t.parts.get(p.id)?.userId; if (u) users.set(p.id, u); }
    try { this.hooks.onTable?.({ eventId: t.def.id, tier: t.def.tier, round: r.n, final: r.final, match: m, users }); } catch { /* never break the tick */ }
  }

  private endRound(t: Tournament, now: number) {
    const r = t.round;
    const rows = r.tables.flatMap((m) => m.players.map((p) => ({ pid: p.id, correct: p.correct, timeMs: p.timeMs })));
    for (const x of rows) { const p = t.parts.get(x.pid)!; p.last = { correct: x.correct, timeMs: x.timeMs }; }
    if (r.n === 1) {
      // Participation points: only for players who actually answered in round 1 (same key as the old sign-up award, so nobody is paid twice).
      const played = new Set(r.tables.flatMap((m) => m.players.filter((p) => (p.answeredQs ?? 0) > 0).map((p) => p.id)));
      t.played = played;
      for (const p of t.parts.values()) if (played.has(p.pid)) void this.awardTo(p, `mtt:reg:${t.def.id}`, REG_POINTS[t.def.tier] ?? 250, "mtt:played");
    }
    if (r.final) {
      const groups = r.tables[0].rankGroups();
      return this.finish(t, groups, now);
    }
    const order = rows.sort((a, b) => b.correct - a.correct || a.timeMs - b.timeMs || t.parts.get(a.pid)!.regAt - t.parts.get(b.pid)!.regAt);
    const keep = advanceCount(order.length);
    for (const x of order.slice(keep)) t.parts.get(x.pid)!.outRound = r.n;
    for (const x of order) {
      const p = t.parts.get(x.pid)!;
      if (p.outRound === undefined) {
        void this.awardTo(p, `mtt:round:${t.def.id}:${r.n}`, ROUND_POINTS, "mtt:round");
        if (keep <= MTT_RULES.finalTableMax) void this.awardTo(p, `mtt:ft:${t.def.id}`, FINAL_TABLE_POINTS, "mtt:final-table");
      } else this.seated.delete(p.pid);
    }
    const nextFinal = keep <= MTT_RULES.finalTableMax;
    t.phase = "break";
    t.nextAt = now + (nextFinal ? MTT_RULES.finalBreakMs : MTT_RULES.breakMs);
    this.broadcast(t);
    for (const x of order) this.hooks.emit(x.pid, "mtt:you", this.youFor(t, x.pid));
  }

  private awardTo(p: Participant, key: string, base: number, reason: string) {
    if (!p.userId || !this.hooks.award) return;
    return this.hooks.award(p.userId, key, base, reason).catch(() => {});
  }

  /** Overall standings: final-table groups, then everyone else by the round they went out in (later = better), then score. */
  standings(t: Tournament, finalGroups: string[][]): string[][] {
    const groups = [...finalGroups];
    const out = [...t.parts.values()].filter((p) => p.outRound !== undefined && !finalGroups.flat().includes(p.pid));
    out.sort((a, b) => b.outRound! - a.outRound! || (b.last?.correct ?? 0) - (a.last?.correct ?? 0) || (a.last?.timeMs ?? 0) - (b.last?.timeMs ?? 0));
    for (const p of out) {
      const g = groups[groups.length - 1];
      const q = g && t.parts.get(g[0]);
      if (q && q.outRound === p.outRound && q.last?.correct === p.last?.correct && q.last?.timeMs === p.last?.timeMs) g.push(p.pid);
      else groups.push([p.pid]);
    }
    return groups;
  }

  private finish(t: Tournament, finalGroups: string[][], now: number) {
    const groups = this.standings(t, finalGroups);
    let place = 0;
    for (const g of groups) { for (const pid of g) t.parts.get(pid)!.place = place + 1; place += g.length; }
    const field = t.parts.size;
    const paidPlaces = mttPlacesPaid(field);
    if (t.def.paid && this.ledger) {
      const pool = prizePool(field, t.def.entrySol, this.ledger.rakeBps);
      const split = splitByTable(pool.net, mttPayoutTable(field), groups);
      for (const s of split) t.parts.get(s.id)!.prizeSol = s.amount;
      this.ledger.settleTournament(t.def.id, split.map((s) => {
        const p = t.parts.get(s.id)!;
        return { wallet: p.wallet!, amount: s.amount, place: s.place, entryIds: p.entryId ? [p.entryId] : [] };
      }));
    } else {
      const small = isSmallField(t.def, field);
      const launchFree = isLaunchFreeroll(t.def) ? launchFreerollTable(field) : null;
      for (const p of t.parts.values()) {
        if (launchFree) {
          // Launch Day Freeroll: 350,000 pts split over the top places; only players who actually played can cash.
          const pts = t.played && !t.played.has(p.pid) ? 0 : (launchFree[p.place! - 1] ?? 0);
          if (pts) { p.prizePts = pts; void this.awardTo(p, `mtt:prize:${t.def.id}`, pts, "mtt:prize"); }
          continue;
        }
        // Small field: everyone who actually played places (idle sign-ups get nothing, so it can't be farmed).
        const pts = small ? (t.played?.has(p.pid) ? smallFieldPoints(p.place!) : 0) : freerollPoints(p.place!, paidPlaces);
        if (pts) { p.prizePts = pts; void this.awardTo(p, `mtt:prize:${t.def.id}`, pts, "mtt:prize"); }
      }
    }
    t.phase = "finished";
    t.finishedAt = now;
    for (const p of t.parts.values()) this.seated.delete(p.pid);
    this.hooks.log?.(`mtt ${t.def.id}: finished, winner ${t.parts.get(groups[0][0])?.name}`);
    this.broadcast(t);
    for (const p of t.parts.values()) this.hooks.emit(p.pid, "mtt:you", this.youFor(t, p.pid));
  }

  /** Answer from a socket that can act as any of `pids`. */
  answer(pids: string[], choice: number) {
    const now = this.hooks.now();
    for (const pid of pids) {
      const id = this.seated.get(pid);
      const t = id && this.events.get(id);
      if (!t || t.phase !== "round") continue;
      const m = t.round.tables.find((x) => x.players.some((p) => p.id === pid));
      if (!m) continue;
      const ok = m.answer(pid, choice, now);
      if (ok) { m.tick(now); this.pushTable(t, m); }
      return ok;
    }
    return false;
  }

  setOnline(pid: string, on: boolean) {
    const id = this.seated.get(pid);
    const t = id && this.events.get(id);
    if (!t || t.phase !== "round") return;
    const m = t.round.tables.find((x) => x.players.some((p) => p.id === pid));
    if (m) { m.setConnected(pid, on); this.pushTable(t, m); }
  }

  private pushTable(t: Tournament, m: Match) {
    const snap = this.tableSnap(t, m);
    for (const p of m.players) this.hooks.emit(p.id, "mtt:match", snap);
  }

  tableSnap(t: Tournament, m: Match): MatchSnapshot & { eventId: string; round: number; final: boolean; table: number; tables: number } {
    const r = t.round;
    return { ...m.snapshot(), eventId: t.def.id, round: r.n, final: r.final, table: r.tables.indexOf(m) + 1, tables: r.tables.length };
  }

  /** Personal status for a pid (registered? alive? seat? place?). */
  youFor(t: Tournament, pid: string) {
    const p = t.parts.get(pid);
    const reg = p ? true : this.registrants(t).some((r) => r.pid === pid);
    const m = t.phase === "round" ? t.round.tables.find((x) => x.players.some((q) => q.id === pid)) : undefined;
    return {
      eventId: t.def.id, pid, registered: reg, alive: p ? p.outRound === undefined && t.phase !== "finished" : reg,
      outRound: p?.outRound, place: p?.place, prizeSol: p?.prizeSol, prizePts: p?.prizePts,
      match: m ? this.tableSnap(t, m) : undefined,
    };
  }

  private broadcast(t: Tournament) { this.hooks.emit(`mtt:${t.def.id}`, "mtt:state", this.summary(t.def.id)); }

  private deckOf(t: Tournament) {
    const wanted = t.def.deckId ?? MTT_RULES.deckId;
    return getDeck(isPlayableDeck(wanted) ? wanted : defaultDeckId()) ?? DECKS[0];
  }

  /** Public view (no wallets, no user ids). */
  summary(eventId: string, who?: { userId?: string; wallet?: string; wallets?: string[] }) {
    const t = this.events.get(eventId)!;
    const regs = t.parts.size ? [...t.parts.values()] : this.registrants(t);
    const n = regs.length;
    const field = Math.max(n, t.def.minPlayers);
    const pool = t.def.paid ? prizePool(n, t.def.entrySol, this.ledger?.rakeBps ?? 1111) : null;
    const r = t.round;
    const pids = who ? this.pidsFor(who) : [];
    const mine = pids.map((pid) => this.youFor(t, pid)).find((y) => y.registered);
    const results = t.phase === "finished" && t.parts.size
      ? [...t.parts.values()].filter((p) => p.place).sort((a, b) => a.place! - b.place!).slice(0, 50).map((p) => ({ place: p.place, name: p.name, prizeSol: p.prizeSol, prizePts: p.prizePts }))
      : undefined;
    const leaders = t.phase === "round" || t.phase === "break"
      ? r.tables.flatMap((m) => m.players).sort((a, b) => b.correct - a.correct || a.timeMs - b.timeMs).slice(0, 20)
          .map((p) => ({ name: p.name, correct: p.correct, timeMs: p.timeMs, out: t.parts.get(p.id)?.outRound !== undefined }))
      : undefined;
    return {
      id: t.def.id, name: t.def.name, series: t.def.series, short: t.def.short, tier: t.def.tier, tierLabel: t.def.tierLabel,
      entrySol: t.def.entrySol, paid: t.def.paid, startAt: t.def.startAt, now: this.hooks.now(),
      deckId: this.deckOf(t).id, deckTitle: this.deckOf(t).title,
      phase: t.phase, regOpen: this.regOpen(t), registered: n, minPlayers: t.def.minPlayers, maxPlayers: t.def.maxPlayers,
      alive: t.parts.size ? t.alive().length : n,
      round: r?.n ?? 0, final: !!r?.final, tables: r?.tables.length ?? 0, nextAt: t.nextAt,
      plan: roundPlan(t.parts.size || n),
      pool: pool ? { gross: pool.gross, net: pool.net, rake: pool.rake } : null,
      placesPaid: isLaunchFreeroll(t.def) ? launchFreerollPlaces(field) : isSmallField(t.def, field) ? field : mttPlacesPaid(field), payoutTable: mttPayoutTable(field),
      paidPct: PAID_PCT,
      prizePoolPts: isLaunchFreeroll(t.def) ? LAUNCH_FREEROLL_POOL : undefined,
      freerollPrizes: t.def.paid ? undefined : isLaunchFreeroll(t.def) ? launchFreerollTable(field) : isSmallField(t.def, field)
        ? Array.from({ length: field }, (_, i) => smallFieldPoints(i + 1))
        : Array.from({ length: mttPlacesPaid(field) }, (_, i) => freerollPoints(i + 1, mttPlacesPaid(field))),
      /** Free events (not Launch Day): with SMALL_FIELD_MAX or fewer players, everyone places. */
      smallField: smallFieldEligible(t.def) ? { max: SMALL_FIELD_MAX, active: n <= SMALL_FIELD_MAX, points: SMALL_FIELD_POINTS } : undefined,
      regPoints: REG_POINTS[t.def.tier] ?? 250,
      players: (t.parts.size ? [...t.parts.values()] : regs).slice(0, 300).map((p) => p.name),
      roundPoints: ROUND_POINTS, finalTablePoints: FINAL_TABLE_POINTS,
      rules: { secondsPerQ: SPEEDS[MTT_RULES.speed].seconds, questionsPerRound: QUESTIONS_PER_GAME, tableMax: MTT_RULES.tableMax, breakMin: MTT_RULES.breakMs / 60_000, finalBreakMin: MTT_RULES.finalBreakMs / 60_000, advance: "Top third (min 6) of each round", finalTable: MTT_RULES.finalTableMax },
      cancelReason: t.cancelReason, leaders, results,
      you: mine ? { registered: true, alive: mine.alive, outRound: mine.outRound, place: mine.place, prizeSol: mine.prizeSol, prizePts: mine.prizePts } : who ? { registered: false } : undefined,
    };
  }

  list(who?: { userId?: string; wallet?: string; wallets?: string[] }) { return [...this.events.keys()].map((id) => this.summary(id, who)); }

  /** Admin: everything, including wallets and entry status. */
  adminView() {
    return [...this.events.values()].map((t) => ({
      ...this.summary(t.def.id),
      registrants: this.registrants(t).map((r) => ({ name: r.name, wallet: r.wallet ?? null, userId: r.userId ?? null, entryId: r.entryId ?? null, status: r.status ?? "registered", signature: r.signature ?? null, regAt: r.regAt,
        place: t.parts.get(r.pid)?.place ?? null, outRound: t.parts.get(r.pid)?.outRound ?? null, prizeSol: t.parts.get(r.pid)?.prizeSol ?? null })),
      pending: this.paidEntries(t.def.id).filter((e) => e.status === "pending").length,
      refunds: this.paidEntries(t.def.id).filter((e) => e.status === "refund_due" || e.status === "refunded").length,
    }));
  }
}

/** Minimal socket surface (Socket.IO compatible) so the same wiring runs in the server and in tests. */
export interface MttSocket {
  join(room: string): void;
  leave(room: string): void;
  on(ev: string, fn: (...a: any[]) => void): void;
}

/** Tournament socket wiring: presence, watch, answer. Call setWho() after the login is verified (hello). */
export function bindMttSocket(socket: MttSocket, mtt: MttDirector, presence: Map<string, number>) {
  let pids: string[] = [];
  const drop = () => {
    for (const pid of pids) {
      const n = (presence.get(pid) ?? 1) - 1;
      if (n <= 0) { presence.delete(pid); mtt.setOnline(pid, false); } else presence.set(pid, n);
      socket.leave(pid);
    }
    pids = [];
  };
  const setWho = (who: { userId?: string; wallet?: string; wallets?: string[] }) => {
    drop();
    pids = mtt.pidsFor(who);
    for (const pid of pids) {
      socket.join(pid);
      presence.set(pid, (presence.get(pid) ?? 0) + 1);
      mtt.setOnline(pid, true);
    }
  };
  socket.on("mtt:watch", (p: { eventId?: string }, ack?: (r: unknown) => void) => {
    const id = String(p?.eventId ?? "");
    const t = mtt.get(id);
    if (!t) return ack?.({ ok: false, error: "Unknown tournament" });
    socket.join(`mtt:${id}`);
    const you = pids.map((pid) => mtt.youFor(t, pid)).find((y) => y.registered) ?? null;
    ack?.({ ok: true, state: mtt.summary(id), you });
  });
  socket.on("mtt:answer", (choice: number, ack?: (r: unknown) => void) => {
    const ok = mtt.answer(pids, Number(choice));
    if (typeof ack === "function") ack({ ok });
  });
  socket.on("disconnect", drop);
  return { setWho, drop, pids: () => pids };
}
