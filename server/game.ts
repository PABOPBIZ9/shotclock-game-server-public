/** Matchmaking + match orchestration, transport-agnostic (tested without sockets). */
import { DECKS, defaultDeckId, getDeck, isPlayableDeck } from "../src/shared/decks";
import { randomInt } from "node:crypto";
import { ENTRY_TIERS } from "../src/shared/config";
import { FORMATS, Match, SNG_SIZES, type Format, type MatchSnapshot, type Speed, SPEEDS } from "../src/shared/match";
import type { PaidLedger } from "./paid/ledger";

export interface Seat {
  id: string;
  name: string;
  avatar: string;
  /** Verified wallet (paid tables only). */
  wallet?: string;
  /** Paid entry id (paid tables only). */
  entryId?: string;
}

export interface QueueRequest {
  format: Format;
  speed: Speed;
  deckId: string;
  size?: number;
  tier?: string;
}

export interface Hooks {
  emitMatch(playerIds: string[], snap: MatchSnapshot): void;
  emitQueue(playerId: string, info: QueueInfo | null): void;
  /** A waiting room or a match is over: its chat history can be dropped (after a short delay so results stay readable). */
  roomClosed?(room: string): void;
  now(): number;
  /** Called once when a match finishes (server-authoritative results). */
  onFinished?(m: Match, info: { tier: string; paid: boolean }): void;
  /** Question seed for a new match (provably-fair commit). Defaults to Math.random. */
  seed?(matchId: string): number;
  /** Recently-seen scores for these players (higher = seen more recently), so the new match draws fresh questions first. */
  avoid?(playerIds: string[]): ReadonlyMap<string, number>;
  /** A match has started: remember which questions its players were just asked. */
  onStarted?(m: Match, playerIds: string[]): void;
}

/** What a waiting player is told: who is seated at this table right now (public name + avatar only). */
export interface QueueInfo { key: string; count: number; need: number; seats: { name: string; avatar: string }[]; sid: string }

interface Queue {
  key: string;
  /** Waiting-room session id: new every time the table empties or starts, so chat never carries over between games. */
  sid: string;
  req: Required<QueueRequest>;
  seats: Seat[];
  startAt?: number;
}

const TOURNEY_GRACE_MS = 30_000;

export class Lobby {
  queues = new Map<string, Queue>();
  matches = new Map<string, Match>();
  playerMatch = new Map<string, string>();
  paidMatches = new Map<string, boolean>();
  matchTier = new Map<string, string>();
  private n = 0;
  /** Which table (key + request) each running match was launched from, so the lobby can show games in play. */
  private matchTable = new Map<string, { key: string; req: Required<QueueRequest> }>();
  /** playerId -> open sockets. A connected waiting player is never dropped from a queue. */
  private online = new Map<string, number>();
  /** Set once the transport reports connections (setOnline). Without it (unit tests) every queued player counts as present. */
  private tracking = false;
  /** playerId -> verified wallet (paid seats). */
  readonly wallets = new Map<string, string>();
  /** Last activity for queue seats (reconnect grace). */
  private lastSeen = new Map<string, number>();
  constructor(private hooks: Hooks, private ledger?: PaidLedger, private paidEnabled = false) {}

  /** Present = has an open connection. A seat held for a refresh grace never starts a game on its own: the other players would wait on a ghost. */
  private present(playerId: string) { return !this.tracking || this.online.has(playerId); }

  setOnline(playerId: string, on: boolean) {
    this.tracking = true;
    const n = (this.online.get(playerId) ?? 0) + (on ? 1 : -1);
    if (n > 0) this.online.set(playerId, n); else this.online.delete(playerId);
    this.lastSeen.set(playerId, this.hooks.now());
  }

  /** Chat room for a waiting player (null when not queued) and for a player in a match. */
  chatRoomFor(playerId: string): string | null {
    const mid = this.playerMatch.get(playerId);
    if (mid) return `t:${mid}`;
    for (const q of this.queues.values()) if (q.seats.some((s) => s.id === playerId)) return `q:${q.key}#${q.sid}`;
    return null;
  }

  private dropQueue(q: Queue) {
    if (this.queues.get(q.key) === q) this.queues.delete(q.key);
    this.hooks.roomClosed?.(`q:${q.key}#${q.sid}`);
  }

  validate(req: QueueRequest): Required<QueueRequest> {
    if (!(req.format in FORMATS)) throw new Error("Unknown format");
    if (!(req.speed in SPEEDS)) throw new Error("Unknown speed");
    // No deck named: the default (Mixed). Only decks the lobby offers can be played.
    if (!req.deckId) req = { ...req, deckId: defaultDeckId() };
    if (!getDeck(req.deckId) || !isPlayableDeck(req.deckId)) throw new Error("Unknown deck");
    const def = FORMATS[req.format];
    const n = Number(req.size);
    let size: number;
    if (req.format === "headsup") size = 2;
    else if (req.format === "sng") {
      if (!(SNG_SIZES as readonly number[]).includes(n)) throw new Error("Unsupported table size");
      size = n;
    } else size = def.max;
    const tier = ENTRY_TIERS.find((t) => t.id === (req.tier ?? "free"));
    if (!tier) throw new Error("Unknown tier");
    if (tier.paid && !(this.paidEnabled && this.ledger)) throw new Error("Paid entry is coming soon. Free play only for now.");
    if (tier.paid && req.format === "tournament") throw new Error("Paid tournaments use scheduled registration (not yet available)");
    return { format: req.format, speed: req.speed, deckId: req.deckId, size, tier: tier.id };
  }

  join(seat: Seat, raw: QueueRequest) {
    if (!seat?.id) throw new Error("Stable player id required");
    if (this.playerMatch.has(seat.id)) throw new Error("Already in a match");
    const req = this.validate(raw);
    const key = Lobby.key(req);
    if (req.tier !== "free") {
      const e = seat.entryId ? this.ledger!.entries.get(seat.entryId) : undefined;
      if (!e || e.status !== "paid" || e.tableKey !== key || e.tier !== req.tier || !seat.wallet || e.wallet !== seat.wallet) {
        throw new Error("A confirmed paid entry for this table is required");
      }
      // One paid entry buys one seat: refuse the same entry under a second player id (double-claim).
      for (const oq of this.queues.values()) if (oq.seats.some((s) => s.entryId === seat.entryId && s.id !== seat.id)) throw new Error("This entry is already seated");
      this.wallets.set(seat.id, seat.wallet);
    }
    let q = this.queues.get(key);
    // Idempotent: same player already waiting on this exact table.
    if (q?.seats.some((s) => s.id === seat.id)) {
      this.lastSeen.set(seat.id, this.hooks.now());
      this.broadcastQueue(q);
      return key;
    }
    this.leaveQueue(seat.id);
    if (!q) {
      q = { key, sid: `${(++this.n).toString(36)}${randomInt(1e9).toString(36)}`, req, seats: [] };
      this.queues.set(key, q);
    }
    // Atomic capacity for fill-to-start SNG / HU (never over-seat).
    if (req.format !== "tournament" && q.seats.length >= q.req.size) {
      // Seats held for a refresh give way to a player who is here now.
      for (const g of q.seats.filter((s) => !this.present(s.id))) { q.seats.splice(q.seats.indexOf(g), 1); this.hooks.emitQueue(g.id, null); if (q.seats.length < q.req.size) break; }
    }
    if (req.format !== "tournament" && q.seats.length >= q.req.size) {
      throw new Error("Table is full");
    }
    q.seats.push(seat);
    this.lastSeen.set(seat.id, this.hooks.now());
    this.afterJoin(q);
    return key;
  }

  /** Rebind after refresh: restore match or queue without double-seating. */
  resume(playerId: string): { match?: MatchSnapshot; queue?: QueueInfo } | null {
    this.lastSeen.set(playerId, this.hooks.now());
    const mid = this.playerMatch.get(playerId);
    const m = mid ? this.matches.get(mid) : undefined;
    if (m) {
      m.setConnected(playerId, true);
      this.push(m);
      return { match: m.snapshot() };
    }
    for (const q of this.queues.values()) {
      if (q.seats.some((s) => s.id === playerId)) {
        this.afterJoin(q); // a returning player may be the one that completes the table
        const mid2 = this.playerMatch.get(playerId), m2 = mid2 ? this.matches.get(mid2) : undefined;
        if (m2) return { match: m2.snapshot() };
        return { queue: this.queueInfo(q) };
      }
    }
    return null;
  }

  static key(req: Required<QueueRequest>) {
    return `${req.format}:${req.speed}:${req.deckId}:${req.size}:${req.tier}`;
  }

  private afterJoin(q: Queue) {
    const def = FORMATS[q.req.format];
    if (q.req.format === "tournament") {
      if (q.seats.length >= def.min && !q.startAt) q.startAt = this.hooks.now() + TOURNEY_GRACE_MS;
      if (q.seats.length >= def.max) this.launch(q);
    } else if (q.seats.filter((s) => this.present(s.id)).length >= q.req.size) {
      this.launch(q);
    }
    this.broadcastQueue(q);
  }

  private queueInfo(q: Queue): QueueInfo {
    const need = q.req.format === "tournament" ? FORMATS.tournament.min : q.req.size;
    const here = q.seats.filter((s) => this.present(s.id)); // a seat held for a refresh is not shown as a player
    return { key: q.key, sid: q.sid, count: here.length, need, seats: here.map((s) => ({ name: s.name, avatar: s.avatar })) };
  }

  private broadcastQueue(q: Queue) {
    const info = this.queueInfo(q);
    for (const s of q.seats) this.hooks.emitQueue(s.id, info);
  }

  leaveQueue(playerId: string) {
    for (const q of this.queues.values()) {
      const i = q.seats.findIndex((s) => s.id === playerId);
      if (i >= 0) {
        q.seats.splice(i, 1);
        this.hooks.emitQueue(playerId, null);
        if (q.req.format === "tournament" && q.seats.length < FORMATS.tournament.min) q.startAt = undefined;
        if (q.seats.length === 0) this.dropQueue(q);
        else this.broadcastQueue(q);
      }
    }
  }

  private launch(q: Queue) {
    const deck = getDeck(q.req.deckId) ?? DECKS[0];
    const id = `m${++this.n}-${randomInt(1e9).toString(36)}`;
    const paid = q.req.tier !== "free";
    const cap = q.req.format === "tournament" ? FORMATS.tournament.max : q.req.size;
    // Only players who are actually connected are seated; a seat held for a refresh stays in the queue.
    const pool = q.seats.filter((s) => this.present(s.id));
    if (pool.length < (q.req.format === "tournament" ? FORMATS.tournament.min : q.req.size)) return;
    const avoid = this.hooks.avoid?.(pool.slice(0, cap).map((s) => s.id));
    // Paid tables: pure skill ranking (correct, then total time; ties share prizes).
    // Unpredictable server-side seed; every player at the table gets the same questions in the same order.
    const m = new Match({
      id, format: q.req.format, speed: q.req.speed, deck, seed: this.hooks.seed?.(id) ?? randomInt(2 ** 31),
      rankBy: paid ? "skill" : "points", maxPlayers: cap, avoid,
    });
    const seats = pool.slice(0, m.maxPlayers);
    q.seats = q.seats.filter((s) => !seats.includes(s));
    if (paid) this.ledger!.markSeated(seats.map((s) => s.entryId!).filter(Boolean), id);
    this.paidMatches.set(id, paid);
    this.matchTier.set(id, q.req.tier);
    // random seating
    seats.sort(() => Math.random() - 0.5).forEach((s) => m.addPlayer(s));
    m.start(this.hooks.now());
    this.hooks.onStarted?.(m, seats.map((s) => s.id));
    this.matches.set(id, m);
    this.matchTable.set(id, { key: q.key, req: q.req });
    seats.forEach((s) => {
      this.playerMatch.set(s.id, id);
      this.hooks.emitQueue(s.id, null);
    });
    if (q.seats.length === 0) this.dropQueue(q);
    this.push(m);
  }

  answer(playerId: string, choice: number) {
    const id = this.playerMatch.get(playerId);
    const m = id && this.matches.get(id);
    if (!m) return false;
    const ok = m.answer(playerId, choice, this.hooks.now());
    if (ok) {
      m.tick(this.hooks.now());
      this.push(m);
    }
    return ok;
  }

  disconnect(playerId: string) {
    // Keep queue seat briefly so a refresh can resume; match marks disconnected.
    this.lastSeen.set(playerId, this.hooks.now());
    const id = this.playerMatch.get(playerId);
    const m = id && this.matches.get(id);
    if (m) {
      m.setConnected(playerId, false);
      this.push(m);
    }
  }

  /** Leave a running match: player forfeits remaining questions. */
  forfeit(playerId: string) {
    const id = this.playerMatch.get(playerId);
    const m = id && this.matches.get(id);
    if (!m) return;
    const p = m.players.find((x) => x.id === playerId);
    if (p && !p.eliminated) {
      p.eliminated = true;
      p.eliminatedAt = m.qIndex;
    }
    this.playerMatch.delete(playerId);
    m.tick(this.hooks.now());
    this.push(m);
  }

  tick() {
    const now = this.hooks.now();
    // Drop orphan queue seats 45s after the player's last connection closed (no fake bots fill them).
    const GRACE = 45_000;
    for (const q of [...this.queues.values()]) {
      const before = q.seats.length;
      q.seats = q.seats.filter((s) => {
        // A player with a live connection keeps their seat for as long as they wait; only a vanished one is dropped.
        if (this.online.has(s.id)) { this.lastSeen.set(s.id, now); return true; }
        const seen = this.lastSeen.get(s.id) ?? now;
        if (now - seen > GRACE && !this.playerMatch.has(s.id)) {
          this.hooks.emitQueue(s.id, null);
          this.lastSeen.delete(s.id);
          return false;
        }
        return true;
      });
      if (q.seats.length !== before) {
        if (q.req.format === "tournament" && q.seats.length < FORMATS.tournament.min) q.startAt = undefined;
        if (q.seats.length === 0) this.dropQueue(q);
        else this.broadcastQueue(q);
      }
    }
    if (this.ledger && this.paidEnabled) {
      const refunds = this.ledger.refundUnfilled();
      if (refunds.length) {
        const ids = new Set(refunds.flatMap((r) => r.entryIds));
        for (const q of this.queues.values()) q.seats = q.seats.filter((s) => !s.entryId || !ids.has(s.entryId));
      }
    }
    for (const q of [...this.queues.values()]) if (q.startAt && now >= q.startAt) this.launch(q);
    for (const m of [...this.matches.values()]) {
      if (m.tick(now)) this.push(m);
      if (m.phase === "finished") {
        if (this.paidMatches.get(m.id) && this.ledger) {
          this.ledger.settle(m.id, m.rankGroups(), (pid) => this.wallets.get(pid));
        }
        try { this.hooks.onFinished?.(m, { tier: this.matchTier.get(m.id) ?? "free", paid: !!this.paidMatches.get(m.id) }); } catch { /* never break the tick */ }
        this.matchTier.delete(m.id);
        this.paidMatches.delete(m.id);
        m.players.forEach((p) => this.playerMatch.get(p.id) === m.id && this.playerMatch.delete(p.id));
        this.matches.delete(m.id);
        this.matchTable.delete(m.id);
        this.hooks.roomClosed?.(`t:${m.id}`);
      }
    }
  }

  private push(m: Match) {
    this.hooks.emitMatch(m.players.map((p) => p.id), m.snapshot());
  }

  lobbyInfo() {
    // One row per table that has someone waiting or a game running. seats: public display names/avatars only (no player ids or
    // wallets). playing/matches: players and games in play on this table, so a full table never reads as an empty 0/2.
    type Row = QueueRequest & { key: string; deckTitle?: string; count: number; seats: { name: string; avatar: string }[]; playing: number; matches: number };
    const rows = new Map<string, Row>();
    const row = (key: string, req: Required<QueueRequest>): Row => {
      let r = rows.get(key);
      if (!r) { r = { ...req, key, deckTitle: getDeck(req.deckId)?.title, count: 0, seats: [], playing: 0, matches: 0 }; rows.set(key, r); }
      return r;
    };
    for (const q of this.queues.values()) { const r = row(q.key, q.req); const here = q.seats.filter((s) => this.present(s.id)); r.count = here.length; r.seats = here.map((s) => ({ name: s.name, avatar: s.avatar })); }
    for (const [id, t] of this.matchTable) { const m = this.matches.get(id); if (!m || m.phase === "finished") continue; const r = row(t.key, t.req); r.matches++; r.playing += m.players.length; }
    return [...rows.values()];
  }

  stats() {
    let playing = 0;
    for (const m of this.matches.values()) playing += m.players.length;
    let waiting = 0;
    for (const q of this.queues.values()) waiting += q.seats.length;
    return { playing, waiting, matches: this.matches.size };
  }
}
