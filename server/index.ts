import "./webcrypto";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { Server } from "socket.io";
import { Lobby } from "./game";
import { AVATARS } from "../src/shared/match";
import { loadPaidConfig } from "./paid/config";
import { PaidLedger } from "./paid/ledger";
import { RpcChainVerifier } from "./paid/chain";
import { dynamicWalletVerifier, dynamicUserVerifier } from "./paid/auth";
import { ENTRY_TIERS } from "../src/shared/config";
import { earnAward, ensureSc3Schema, mttNeonStore, recordMatch, sc3Enabled, sc3Probe, usernameFor } from "./sc3";
import { MttDirector, bindMttSocket, launchDayDefs } from "./mtt";
import { rollSeries, seriesDefs } from "./series";
import { makeHandler, makeOriginMatcher } from "./http";
import { GameBook } from "./paid/games";
import { allBombPopsSnapshots, eventSnapshot, registerEvent, unregisterEvent } from "./events";
import { Social, presenceFor } from "./social";
import { neon } from "@neondatabase/serverless";
import { getDeck, playableDeckIds, isPlayableDeck, defaultDeckId } from "../src/shared/decks";
import { bankStatus, loadQuestionBank, publicDecks } from "./qbank";
import { SeenStore } from "./seen";

const PORT = Number(process.env.PORT) || 4000;
// Default: only the SHOTCLOCK sites (and Vercel previews / local dev). Set CORS_ORIGINS to override ("*" = any).
const DEFAULT_ORIGINS = "https://shotclock.fun,https://www.shotclock.fun,https://shotclock.buzz,https://www.shotclock.buzz,https://shotclock.rip,https://www.shotclock.rip,https://shotclock-fun-v0-03*.vercel.app,http://localhost:*";
const ORIGINS = (process.env.CORS_ORIGINS || DEFAULT_ORIGINS).split(",").map((s) => s.trim()).filter(Boolean);
const originOk = makeOriginMatcher(ORIGINS);

// Question bank (encrypted in this public repo; QBANK_KEY unlocks it). Must load before any table or tournament starts.
loadQuestionBank();
console.log(bankStatus().loaded ? `Question bank: ${bankStatus().total} questions in ${Object.keys(bankStatus().decks).length} decks (${bankStatus().source})` : `Question bank not loaded (${bankStatus().error}); Bomb Pops card deck only`);
/** Recently seen questions per player (fresh questions first). */
const seen = new SeenStore();
const cfg = loadPaidConfig();
const ledger = cfg.enabled ? new PaidLedger(cfg, new RpcChainVerifier(cfg.rpcUrls), Date.now, process.env.LEDGER_FILE) : undefined;
const verifyWallet = cfg.enabled ? dynamicWalletVerifier(cfg.dynamicEnvironmentId) : undefined;
console.log(cfg.enabled ? `Paid entry ENABLED on ${cfg.cluster}` : `Paid entry disabled (${cfg.disabledReason})`);
const envId = cfg.dynamicEnvironmentId || process.env.DYNAMIC_ENVIRONMENT_ID || "";
const verifyUser = envId ? dynamicUserVerifier(envId) : undefined;
// Default admin wallets: the buy-in wallet signs payouts; legacy treasuries stay allowed so refunds of entries paid to the old wallet can still be signed.
const adminWallets = (process.env.ADMIN_WALLETS || [cfg.treasury, ...cfg.legacyTreasuries].join(",")).split(",").map((s) => s.trim()).filter(Boolean);
/** playerId -> verified Dynamic user id (set on hello with a valid login token). */
const users = new Map<string, string>();
/** playerId -> the verified Dynamic user that first claimed it. Stops anyone from taking over another player's seat/match by sending their id. */
const owners = new Map<string, string>();
/** Owner desk: game records, audit log, bans. */
const games = new GameBook();
if (ledger) ledger.isBlocked = (w) => games.isBanned(w);
let probe: { at: number; v: Record<string, unknown> } = { at: 0, v: {} };

/** Usernames for chat and the winners ticker (cached; null = no profile yet, so no chat). */
const nameCache = new Map<string, { v: string | null; at: number }>();
const sqlSocial = (process.env.DATABASE_URL || "").trim() ? neon(String(process.env.DATABASE_URL).trim()) : null;
async function usernameOf(userId: string): Promise<string | null> {
  const c = nameCache.get(userId);
  if (c && Date.now() - c.at < 10 * 60_000) return c.v;
  if (!sqlSocial) return null;
  try {
    const r = (await sqlSocial`SELECT username FROM sc3_profiles WHERE user_id = ${userId}`) as { username: string }[];
    const v = r[0]?.username ?? null; nameCache.set(userId, { v, at: Date.now() }); return v;
  } catch { return c?.v ?? null; }
}
const social = new Social({
  now: () => Date.now(),
  emit: (room, ev, data) => io.to(`chat:${room}`).emit(ev, data),
  nameFor: usernameOf,
  report: async ({ room, msg, reporterId }) => {
    if (!sqlSocial) return;
    await sqlSocial`CREATE TABLE IF NOT EXISTS sc3_chat_reports (id bigserial PRIMARY KEY, room text NOT NULL, msg_id text NOT NULL, author_id text NOT NULL, author_name text, body text NOT NULL, reporter_id text NOT NULL, at timestamptz NOT NULL DEFAULT now())`;
    await sqlSocial`INSERT INTO sc3_chat_reports (room, msg_id, author_id, author_name, body, reporter_id) VALUES (${room}, ${msg.id}, ${msg.userId}, ${msg.name}, ${msg.text}, ${reporterId})`;
  },
});

const lobby: Lobby = new Lobby(
  {
    now: () => Date.now(),
    emitMatch: (ids, snap) => {
      ids.forEach((id) => io.to(id).emit("match", snap));
      try {
        const paid = !!lobby.paidMatches.get(snap.id);
        const walletOf = (pid: string) => lobby.wallets.get(pid);
        games.observe(snap as never, { tier: lobby.matchTier.get(snap.id) ?? "free", paid, walletOf, userOf: (pid) => users.get(pid),
          entryOf: (pid) => { const w = walletOf(pid); return w && ledger ? [...ledger.entries.values()].find((e) => e.matchId === snap.id && e.wallet === w)?.id : undefined; } });
      } catch (e) { console.warn("gamebook observe", (e as Error).message); }
    },
    seed: (matchId) => games.seedFor(matchId),
    avoid: (ids) => seen.avoidFor(ids),
    onStarted: (m, ids) => seen.record(ids, m.questions.slice(0, m.regulationTotal).map((q) => q.cardId)),
    emitQueue: (id, info) => io.to(id).emit("queue", info),
    // A finished match or emptied waiting room: forget its chat soon (results stay readable for a few minutes). Chat never outlives its game.
    roomClosed: (room) => { setTimeout(() => social.dropRoom(room), room.startsWith("q:") ? 30_000 : 300_000).unref?.(); },
    onFinished: (m, info) => {
      try { games.finish(m, { payouts: ledger ? [...ledger.payouts.values()].filter((p) => p.matchId === m.id).length : 0 }); } catch (e) { console.warn("gamebook finish", (e as Error).message); }
      // Server-authoritative results: placings come from the match engine, never from the browser.
      const groups = m.rankGroups();
      const place = new Map<string, number>();
      let n = 0;
      for (const g of groups) { g.forEach((id) => place.set(id, n + 1)); n += g.length; }
      const players = m.players.filter((p) => !p.bot && users.has(p.id)).map((p) => ({
        userId: users.get(p.id)!, place: place.get(p.id) ?? m.players.length, field: m.players.length,
        score: Math.round(p.score), correct: p.correct, best: p.best ?? 0,
      }));
      // Winners ticker (signed-in players with a username only; guests never shown).
      const top = groups[0] ?? [];
      if (m.players.length > 1) for (const id of top) {
        const uid = users.get(id);
        if (uid) void usernameOf(uid).then((name) => name && social.addWinner({ name, tier: info.tier, format: m.format, size: m.players.length, at: Date.now() }));
      }
      social.dropRoom(`t:${m.id}`);
      if (!players.length) return;
      const winBonus = ENTRY_TIERS.find((t) => t.id === info.tier)?.pointsReward ?? 270;
      recordMatch({ matchId: m.id + "-" + Date.now().toString(36), deckId: m.deck.id, format: m.format, tier: info.tier, winBonus, players })
        .then((r) => console.log(`results ${m.id}: ${r.recorded} recorded`))
        .catch((e) => console.warn("results write failed", (e as Error).message));
    },
  },
  ledger,
  cfg.enabled,
);

/** pid -> number of connected sockets (tournament presence). */
const presence = new Map<string, number>();
const mtt = new MttDirector(
  [...launchDayDefs(), ...seriesDefs(Date.now())],
  {
    now: () => Date.now(),
    emit: (room, ev, data) => io.to(room).emit(ev, data),
    online: (pid) => (presence.get(pid) ?? 0) > 0,
    award: (userId, key, base, reason) => earnAward(userId, key, base, reason),
    onTable: ({ eventId, tier, round, match, users: u }) => {
      const groups = match.rankGroups();
      const place = new Map<string, number>();
      let n = 0;
      for (const g of groups) { g.forEach((id) => place.set(id, n + 1)); n += g.length; }
      const players = match.players.filter((p) => u.has(p.id)).map((p) => ({
        userId: u.get(p.id)!, place: place.get(p.id) ?? match.players.length, field: match.players.length,
        score: Math.round(p.score), correct: p.correct, best: p.best ?? 0,
      }));
      if (!players.length) return;
      recordMatch({ matchId: `${eventId}-r${round}-${match.id}`, deckId: match.deck.id, format: "tournament", tier, winBonus: 0, players })
        .catch((e) => console.warn("mtt results write failed", (e as Error).message));
    },
    log: (m) => console.log(m),
    avoid: (ids) => seen.avoidFor(ids),
    onRoundQuestions: (ids, qids) => seen.record(ids, qids),
  },
  ledger,
  sc3Enabled() ? mttNeonStore : undefined,
);

const http = createServer(
  makeHandler({
    cfg,
    ledger,
    verifyWallet,
    stats: () => lobby.stats(),
    originOk,
    regionHeader: process.env.REGION_HEADER,
    lobbyInfo: () => lobby.lobbyInfo(),
    decks: () => ({ default: defaultDeckId(), decks: publicDecks(playableDeckIds(), getDeck) }),
    verifyUser,
    adminWallets,
    games,
    health: async () => {
      if (Date.now() - probe.at > 60_000) probe = { at: Date.now(), v: await sc3Probe() };
      const qb = bankStatus();
      return { ledger: ledger ? ledger.durability : { store: "off" }, results: probe.v, questionBank: { loaded: qb.loaded, source: qb.source, decks: qb.decks, total: qb.total, defaultDeck: defaultDeckId(), error: qb.error }, seenQuestions: seen.durability };
    },
    claimPlayerId: (playerId, userId) => {
      const o = owners.get(playerId);
      if (o && o !== userId) return false;
      owners.set(playerId, userId);
      return true;
    },
    mtt: {
      list: (who) => mtt.list(who),
      get: (id, who) => (mtt.get(id) ? mtt.summary(id, who) : null),
      register: async (eventId, who, entryId, name) => mtt.register(eventId, { ...who, name: (await usernameFor(who.userId)) || name || "Player" }, entryId),
      unregister: (eventId, userId) => mtt.unregister(eventId, userId),
      checkPaidIntent: (k, tier, wallet) => mtt.checkPaidIntent(k, tier, wallet),
      admin: () => mtt.adminView(),
    },
    live: () => ({ queues: lobby.lobbyInfo(), stats: lobby.stats(), winners: social.winners.slice(0, 20), now: Date.now() }),
    presence: (ids: string[]) => presenceFor(ids, users, lobby as never),
    events: {
      list: () => allBombPopsSnapshots(),
      get: (id) => eventSnapshot(id),
      register: (b) => registerEvent(b),
      unregister: (eventId, playerId) => unregisterEvent(eventId, playerId),
    },
  }),
);
const io = new Server(http, {
  cors: { origin: (origin, cb) => cb(null, !origin || originOk(origin)) },
});

export const REQUIRE_LOGIN_MSG = "Log in or create an account to take a seat";
const clean = (s: unknown, max: number) =>
  String(s ?? "").replace(/[^\p{L}\p{N} _.-]/gu, "").trim().slice(0, max);
const cleanId = (s: unknown) => String(s ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);

io.on("connection", (socket) => {
  let seat: { id: string; name: string; avatar: string; wallet?: string; signedIn?: boolean } | null = null;
  /** The player id this socket keeps online (a waiting player with a live socket is never dropped from the queue). */
  let onlineAs: string | null = null;
  /** Tournament presence/watch/answer; identities come only from the verified login. */
  const mttSock = bindMttSocket(socket, mtt, presence);

  socket.on("hello", async (p: { name?: string; avatar?: string; walletToken?: string; authToken?: string; playerId?: string; wallet?: string }, ack?: (r: unknown) => void) => {
    const name = clean(p?.name, 18) || `Guest${Math.floor(Math.random() * 9000 + 1000)}`;
    const avatar = AVATARS.includes(String(p?.avatar)) ? String(p?.avatar) : AVATARS[0];
    let wallet: string | undefined;
    if (p?.walletToken && verifyWallet) {
      try { wallet = await verifyWallet(p.walletToken, typeof p.wallet === "string" ? p.wallet : undefined); } catch { /* free play still works */ }
    }
    const requested = cleanId(p?.playerId);
    // Prefer client auth id; fall back to socket id only for anonymous guests.
    let playerId = requested.length >= 2 ? requested : socket.id;
    let signedIn = false;
    const tok = p?.authToken || p?.walletToken;
    let mttWho: { userId?: string; wallet?: string; wallets?: string[] } = {};
    const u = tok && verifyUser ? await verifyUser(tok).catch(() => null) : null;
    if (u) {
      // A verified user keeps their id unless another verified user already owns it; then they get an id derived from their own account.
      const o = owners.get(playerId);
      if (o && o !== u.userId) playerId = "u" + createHash("sha256").update(u.userId).digest("hex").slice(0, 20);
      owners.set(playerId, u.userId);
      users.set(playerId, u.userId);
      signedIn = true;
      mttWho = { userId: u.userId, wallet: u.wallet ?? wallet, wallets: [...(u.wallets ?? []), ...(wallet ? [wallet] : [])] };
    } else {
      // Guests can never use an id owned by a signed-in player.
      if (owners.has(playerId)) playerId = socket.id;
      users.delete(playerId);
    }
    mttSock.setWho(mttWho);
    seat = { id: playerId, name, avatar, wallet, signedIn };
    if (onlineAs !== playerId) { if (onlineAs) lobby.setOnline(onlineAs, false); lobby.setOnline(playerId, true); onlineAs = playerId; }
    socket.join(playerId);
    const resumed = lobby.resume(playerId);
    ack?.({ ok: true, id: playerId, name, wallet: !!wallet, signedIn, resumed: !!resumed });
    if (resumed?.match) socket.emit("match", resumed.match);
    if (resumed?.queue) socket.emit("queue", resumed.queue);
    socket.emit("lobby", { queues: lobby.lobbyInfo(), stats: lobby.stats(), events: allBombPopsSnapshots() });
  });

  socket.on("queue", (req: Record<string, unknown>, ack?: (r: unknown) => void) => {
    try {
      if (!seat) throw new Error("Say hello first");
      // Tables are for members: every seat (free or paid) needs a verified Dynamic login.
      if (!seat.signedIn) throw new Error(REQUIRE_LOGIN_MSG);
      if (games.isBanned(seat.wallet, users.get(seat.id))) throw new Error("This account can't join tables. Contact support.");
      // Paid seats require verified ledger entry when enabled. No deck named: Mixed.
      const deckId = String(req?.deckId || "") || defaultDeckId();
      const tier = String(req?.tier || "free");
      if (!isPlayableDeck(deckId)) throw new Error("Unknown deck");
      if (tier !== "free" && !(cfg.enabled && ledger)) {
        throw new Error("Paid entry is not available yet. Free freeroll / practice only for now.");
      }
      const key = lobby.join(
        { ...seat, entryId: req?.entryId ? String(req.entryId) : undefined },
        { ...req, deckId, tier } as never,
      );
      ack?.({ ok: true, key });
    } catch (e) {
      ack?.({ ok: false, error: (e as Error).message });
    }
  });

  socket.on("leaveQueue", () => seat && lobby.leaveQueue(seat.id));
  socket.on("forfeit", () => seat && lobby.forfeit(seat.id));
  socket.on("answer", (choice: number, ack?: (r: unknown) => void) => {
    const ok = seat ? lobby.answer(seat.id, Number(choice)) : false;
    if (typeof ack === "function") ack({ ok });
  });
  socket.on("disconnect", () => { if (onlineAs) lobby.setOnline(onlineAs, false); if (seat) lobby.disconnect(seat.id); });

  // Table chat: the room is always derived from where this player is seated or waiting, never from the client.
  // Rooms are per game: `t:<matchId>` while playing, `q:<tableKey>#<waiting-room id>` while waiting. A new game is a new room.
  const chatRoom = () => (seat ? lobby.chatRoomFor(seat.id) : null);
  let joined: string | null = null;
  socket.on("chat:join", (_: unknown, ack?: (r: unknown) => void) => {
    const room = chatRoom();
    if (joined && joined !== room) socket.leave(`chat:${joined}`);
    joined = room;
    if (room) socket.join(`chat:${room}`);
    if (typeof ack === "function") ack({ ok: !!room, room, history: room ? social.recent(room) : [], canPost: !!(seat && users.get(seat.id)) });
  });
  socket.on("chat:send", async (text: unknown, ack?: (r: unknown) => void) => {
    const room = chatRoom();
    const r = room ? await social.post(room, seat ? users.get(seat.id) : undefined, text) : { ok: false, error: "Take a seat to chat" };
    if (typeof ack === "function") ack(r);
  });
  socket.on("chat:report", async (p: { id?: string }, ack?: (r: unknown) => void) => {
    const room = chatRoom();
    const r = room ? await social.report(room, String(p?.id ?? ""), seat ? users.get(seat.id) : undefined) : { ok: false, error: "Not at a table" };
    if (typeof ack === "function") ack(r);
  });
  socket.on("presence", (p: { ids?: unknown }, ack?: (r: unknown) => void) => {
    const ids = Array.isArray(p?.ids) ? p.ids.map((x) => String(x).slice(0, 80)) : [];
    if (typeof ack === "function") ack({ ok: true, presence: presenceFor(ids, users, lobby as never) });
  });
});

setInterval(() => lobby.tick(), 250);
setInterval(() => mtt.tick(), 250);
setInterval(() => { if (mtt.ready) rollSeries(mtt, Date.now()); }, 60_000);
setInterval(() => { for (const t of mtt.events.values()) if (t.phase === "round" || t.phase === "break" || Date.now() > t.def.startAt - 3_600_000) io.to(`mtt:${t.def.id}`).emit("mtt:state", mtt.summary(t.def.id)); }, 3000);
setInterval(() => io.emit("lobby", { queues: lobby.lobbyInfo(), stats: lobby.stats(), events: allBombPopsSnapshots() }), 3000);

async function boot() {
  if (ledger) {
    try {
      await Promise.race([ledger.hydrateFromNeon(), new Promise((_, rej) => setTimeout(() => rej(new Error("hydrate timeout")), 20_000))]);
      console.log(`Paid ledger: ${ledger.durability.store}, ${ledger.durability.entries} entries, ${ledger.durability.payouts} payouts`);
    } catch (e) { ledger.durability.lastError = (e as Error).message; console.warn("Paid ledger Neon hydrate failed", (e as Error).message); }
  }
  try { await games.hydrate(); } catch (e) { games.durability.lastError = (e as Error).message; console.warn("gamebook hydrate", (e as Error).message); }
  games.markAbortedExcept(new Set(lobby.matches.keys()));
  await Promise.race([seen.hydrate(), new Promise((_, rej) => setTimeout(() => rej(new Error("seen hydrate timeout")), 15_000))]).catch((e) => console.warn("seen-questions hydrate failed", (e as Error).message));
  if (sc3Enabled()) await ensureSc3Schema().catch((e) => console.warn("results schema", (e as Error).message));
  await Promise.race([mtt.hydrate(), new Promise((_, rej) => setTimeout(() => rej(new Error("mtt hydrate timeout")), 20_000))])
    .catch((e) => { console.warn("Tournament registrations hydrate failed", (e as Error).message); mtt.ready = true; });
  console.log(`Tournaments: ${[...mtt.events.values()].map((t) => `${t.def.id} ${mtt.registrants(t).length}`).join(", ")}`);
  http.listen(PORT, "0.0.0.0", () => console.log(`SHOTCLOCK game server on :${PORT}`));
}
void boot();
