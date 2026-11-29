/**
 * Owner desk API (v2): ticket-queue of games, game detail, close & award, custom splits, players, bans, points, audit.
 * Mounted under /admin/* AFTER the two-factor admin gate in http.ts. Keyless: payouts are signed in the owner's wallet and verified on-chain here.
 */
import { neon } from "@neondatabase/serverless";
import type { PaidLedger, Payout, Entry } from "./ledger";
import type { PaidConfig } from "./config";
import type { GameBook, Game } from "./games";
import { checkBatchTransfers } from "./chain";
import { emailConfig, lookupProfiles, summarize, treasuryBalance } from "./admin";
import { isSolanaPubkey, base58Decode } from "../../src/shared/wallets";
import { createHash, createPublicKey, verify as edVerify } from "node:crypto";

export type Bucket = "ongoing" | "awaiting" | "refund" | "recent" | "past";
export interface DeskCtx {
  cfg: PaidConfig; ledger: PaidLedger; games: GameBook; who: { wallet: string; userId?: string };
  fetchTx: (sig: string) => Promise<Record<string, unknown> | null>;
  now?: () => number;
  /** Wallet-signed proof of this request (see verifyActionProof); recorded in the audit log. */
  proof?: { signed: boolean; sig?: string; reason?: string };
  /** Test hook: profile/points lookups (default: Neon). */
  profiles?: typeof lookupProfiles;
}
type Res = { code: number; data: unknown } | null;
const RECENT_MS = 48 * 3600_000;
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const sqlOrNull = () => { const u = (process.env.DATABASE_URL || "").trim(); return u ? neon(u) : null; };

export function gameMoney(ledger: PaidLedger, g: Game) {
  const pool = ledger.poolOf(g.id);
  const payouts = [...ledger.payouts.values()].filter((p) => p.matchId === g.id || p.entryIds.some((i) => pool.entries.some((e) => e.id === i)));
  const entries = [...ledger.entries.values()].filter((e) => e.matchId === g.id);
  const prizesDue = payouts.filter((p) => p.kind === "prize" && p.status === "due");
  const refundsDue = payouts.filter((p) => p.kind === "refund" && p.status === "due");
  const paidOut = payouts.filter((p) => p.status === "paid").reduce((n, p) => n + BigInt(p.amount), 0n);
  return { pool, payouts, entries, prizesDue, refundsDue, paidOut };
}

export function bucketOf(ledger: PaidLedger, g: Game, now: number): Bucket {
  if (g.status === "ongoing") return "ongoing";
  const m = gameMoney(ledger, g);
  if (m.refundsDue.length) return "refund";
  if (m.prizesDue.length) return "awaiting";
  const t = g.finishedAt ?? g.createdAt;
  return now - t < RECENT_MS ? "recent" : "past";
}

function summaryRow(ledger: PaidLedger, g: Game, now: number) {
  const m = gameMoney(ledger, g);
  return {
    id: g.id, key: g.key, format: g.format, speed: g.speed, size: g.size, tier: g.tier, paid: g.paid, status: g.status, bucket: bucketOf(ledger, g, now),
    createdAt: g.createdAt, finishedAt: g.finishedAt ?? null, closedAt: g.closedAt ?? null, closedBy: g.closedBy ?? null,
    players: g.players.map((p) => ({ id: p.id, name: p.name, wallet: p.wallet ?? null, place: p.place ?? null, score: p.score ?? null })),
    questions: g.questions.length, answers: g.answers.length, fair: !!g.fair,
    currency: m.pool.currency, gross: m.pool.gross.toString(), fees: m.pool.fees.toString(), net: m.pool.net.toString(),
    due: m.prizesDue.concat(m.refundsDue).reduce((n, p) => n + BigInt(p.amount), 0n).toString(), dueCount: m.prizesDue.length + m.refundsDue.length,
    paidOut: m.paidOut.toString(),
  };
}

const lam = (v: unknown) => { const s = String(v ?? ""); if (!/^\d{1,19}$/.test(s)) throw new Error("Amounts must be whole lamports"); return BigInt(s); };

export async function handleDesk(method: string, path: string, url: URL, b: Record<string, unknown>, c: DeskCtx): Promise<Res> {
  const now = (c.now ?? Date.now)();
  const { ledger, games, cfg, who } = c;
  const profiles = c.profiles ?? lookupProfiles;
  const audit = (action: string, target: string, detail?: Record<string, unknown>) => games.log({ admin: who.wallet, action, target, detail: { ...detail, proof: c.proof ?? { signed: false } } });

  if (method === "GET" && path === "/admin/desk") {
    const entries = [...ledger.entries.values()].sort((a, b2) => b2.createdAt - a.createdAt);
    const payouts = ledger.queue().reverse();
    const list = [...games.games.values()].sort((a, b2) => b2.createdAt - a.createdAt);
    const wallets = [...entries.map((e) => e.wallet), ...payouts.map((p) => p.wallet), ...list.flatMap((g) => g.players.map((p) => p.wallet ?? ""))];
    const [prof, bal, feeBal, ...legacy] = await Promise.all([profiles(wallets), treasuryBalance(cfg), treasuryBalance(cfg, fetch, cfg.feeWallet), ...cfg.legacyTreasuries.map((w) => treasuryBalance(cfg, fetch, w))]);
    const name = (w?: string | null) => (w ? prof.get(w)?.username ?? null : null);
    // Refunds for tables that never started (no game record) are tickets of their own.
    const tickets = payouts.filter((p) => p.kind === "refund" && p.status === "due" && !p.entryIds.some((i) => ledger.entries.get(i)?.matchId))
      .map((p) => ({ id: p.id, payout: { ...p, username: name(p.wallet) }, entry: p.entryIds.map((i) => ledger.entries.get(i)).filter(Boolean)[0] ?? null }));
    return { code: 200, data: {
      build: "desk-2", cluster: cfg.cluster, rakeBps: cfg.rakeBps, wallet: who.wallet, durability: { ledger: ledger.durability, games: games.durability },
      wallets: { buyins: { address: cfg.treasury, lamports: bal.lamports, error: bal.error ?? null }, fees: { address: cfg.feeWallet, lamports: feeBal.lamports, error: feeBal.error ?? null },
        legacy: cfg.legacyTreasuries.map((a, i) => ({ address: a, lamports: legacy[i]?.lamports ?? null })) },
      summary: summarize(entries, payouts), email: emailConfig(),
      games: list.map((g) => ({ ...summaryRow(ledger, g, now), players: summaryRow(ledger, g, now).players.map((p) => ({ ...p, username: name(p.wallet) })) })),
      refundTickets: tickets,
      entries: entries.map((e) => ({ ...e, username: name(e.wallet) })),
      payouts: payouts.map((p) => ({ ...p, username: name(p.wallet) })),
      bans: [...games.bans.values()],
      audit: games.audit.slice(-300).reverse(),
    } };
  }

  const gm = path.match(/^\/admin\/games\/([\w-]+)(?:\/(award|split|close|note))?$/);
  if (gm) {
    const g = games.games.get(gm[1]);
    if (!g) return { code: 404, data: { error: "Unknown game" } };
    const act = gm[2];
    if (method === "GET" && !act) {
      const m = gameMoney(ledger, g);
      const prof = await profiles(g.players.map((p) => p.wallet ?? "").concat(m.payouts.map((p) => p.wallet)));
      const points = await pointsFor(g.players.map((p) => p.userId).filter(Boolean) as string[]);
      return { code: 200, data: {
        game: games.view(g), summary: summaryRow(ledger, g, now),
        players: g.players.map((p) => ({ ...p, username: (p.wallet && prof.get(p.wallet)?.username) || null, points: p.userId ? points.get(p.userId) ?? null : null,
          banned: games.isBanned(p.wallet, p.userId), history: playerHistory(games, ledger, p.wallet, p.userId).slice(0, 10) })),
        entries: m.entries, payouts: m.payouts.map((p) => ({ ...p, username: prof.get(p.wallet)?.username ?? null })),
        audit: games.audit.filter((a) => a.target === g.id || m.payouts.some((p) => p.id === a.target)).slice(-200),
      } };
    }
    if (method !== "POST") return { code: 405, data: { error: "method" } };
    if (act === "note") {
      const note = String(b.note ?? "").slice(0, 500);
      if (!note) return { code: 400, data: { error: "Empty note" } };
      games.event(g.id, { kind: "note", by: who.wallet, note }); audit("note", g.id, { note });
      await games.flush(); return { code: 200, data: { ok: true } };
    }
    if (act === "close") {
      const m = gameMoney(ledger, g);
      if (g.status === "ongoing") return { code: 400, data: { error: "Game is still running" } };
      if ((m.prizesDue.length || m.refundsDue.length) && b.force !== true) return { code: 409, data: { error: "Payouts are still due. Award them first, or close anyway with force." } };
      games.close(g.id, who.wallet, String(b.note ?? "").slice(0, 300) || undefined); audit("close", g.id, { force: b.force === true });
      await games.flush(); return { code: 200, data: { ok: true } };
    }
    if (act === "split") {
      if (g.status === "ongoing") return { code: 400, data: { error: "Game is still running" } };
      const raw = Array.isArray(b.payouts) ? b.payouts : [];
      const items = raw.map((x) => { const o = x as Record<string, unknown>; return { wallet: String(o.wallet ?? "").trim(), lamports: lam(o.lamports), place: o.place ? Number(o.place) : undefined }; });
      if (items.some((i) => !isSolanaPubkey(i.wallet))) return { code: 400, data: { error: "Invalid wallet in split" } };
      const out = ledger.customSplit(g.id, items, String(b.note ?? ""));
      await ledger.flush();
      games.event(g.id, { kind: "custom_split", by: who.wallet, note: String(b.note ?? "") || undefined, detail: { payouts: out.map((p) => ({ id: p.id, wallet: p.wallet, lamports: p.amount })) } });
      audit("custom_split", g.id, { payouts: out.map((p) => ({ wallet: p.wallet, lamports: p.amount })), note: b.note ?? null });
      await games.flush(); return { code: 200, data: { payouts: out } };
    }
    if (act === "award") {
      // One click: the browser built ONE transaction paying every due prize (and refund) of this game from the signed-in admin wallet.
      const sig = String(b.signature ?? "");
      if (!SIG.test(sig)) return { code: 400, data: { error: "Invalid signature" } };
      const m = gameMoney(ledger, g);
      const due = [...m.prizesDue, ...m.refundsDue];
      if (!due.length) return { code: 400, data: { error: "Nothing due for this game. Use Close." } };
      if (due.some((p) => p.currency !== "SOL")) return { code: 400, data: { error: "SOL payouts only" } };
      if (ledger.queue().some((p) => p.signature === sig && !due.includes(p))) return { code: 400, data: { error: "Signature already used for other payouts" } };
      const tx = await c.fetchTx(sig);
      const r = checkBatchTransfers(tx, who.wallet, due.map((p) => ({ to: p.wallet, lamports: BigInt(p.amount) })));
      if (!r.ok) return { code: r.retryable ? 409 : 400, data: { error: r.reason, retryable: !!r.retryable } };
      ledger.markBatchPaid(due.map((p) => p.id), sig);
      await ledger.flush();
      games.event(g.id, { kind: "awarded", by: who.wallet, detail: { signature: sig, payouts: due.map((p) => p.id) } });
      if (!g.closedAt) games.close(g.id, who.wallet, "awarded");
      audit("award", g.id, { signature: sig, payouts: due.map((p) => ({ id: p.id, wallet: p.wallet, lamports: p.amount, kind: p.kind })) });
      await games.flush();
      return { code: 200, data: { paid: due.map((p) => p.id), signature: sig } };
    }
  }

  if (method === "GET" && path === "/admin/players") {
    const q = String(url.searchParams.get("q") ?? "").trim().toLowerCase().replace(/^@/, "");
    return { code: 200, data: { players: await playersDirectory(games, ledger, q, profiles) } };
  }
  if (method === "GET" && path === "/admin/players/detail") {
    const wallet = String(url.searchParams.get("wallet") ?? "") || undefined;
    const userId = String(url.searchParams.get("userId") ?? "") || undefined;
    if (!wallet && !userId) return { code: 400, data: { error: "wallet or userId" } };
    const db = sqlOrNull();
    let profile: Record<string, unknown> | null = null, log: unknown[] = [];
    if (db) {
      try {
        const rows = (await (wallet ? db`SELECT p.user_id, p.username, p.wallet, p.bio, p.created_at, x.email, x.country, x.region, pt.balance FROM sc3_profiles p LEFT JOIN sc3_profile_ext x ON x.user_id = p.user_id LEFT JOIN sc3_points pt ON pt.user_id = p.user_id WHERE p.wallet = ${wallet} LIMIT 1`
          : db`SELECT p.user_id, p.username, p.wallet, p.bio, p.created_at, x.email, x.country, x.region, pt.balance FROM sc3_profiles p LEFT JOIN sc3_profile_ext x ON x.user_id = p.user_id LEFT JOIN sc3_points pt ON pt.user_id = p.user_id WHERE p.user_id = ${userId} LIMIT 1`)) as Record<string, unknown>[];
        profile = rows[0] ?? null;
        const uid = (profile?.user_id as string) || userId;
        if (uid) log = (await db`SELECT delta, reason, at FROM sc3_points_log WHERE user_id = ${uid} ORDER BY at DESC LIMIT 100`) as unknown[];
      } catch { /* optional tables */ }
    }
    const w = wallet ?? (profile?.wallet as string | undefined);
    const u = userId ?? (profile?.user_id as string | undefined);
    return { code: 200, data: { profile, pointsLog: log, banned: games.isBanned(w, u), bans: [w, u].filter(Boolean).map((s) => games.bans.get(s!)).filter(Boolean),
      entries: [...ledger.entries.values()].filter((e) => e.wallet === w), payouts: [...ledger.payouts.values()].filter((p) => p.wallet === w), games: playerHistory(games, ledger, w, u) } };
  }
  if (method === "POST" && path === "/admin/players/ban") {
    const subject = String(b.subject ?? "").trim();
    const kind = b.kind === "user" ? "user" : "wallet";
    if (kind === "wallet" && !isSolanaPubkey(subject)) return { code: 400, data: { error: "Invalid wallet" } };
    if ([cfg.treasury, cfg.feeWallet, ...cfg.legacyTreasuries].includes(subject)) return { code: 400, data: { error: "Can't ban a house wallet" } };
    games.setBan(subject, kind, b.banned !== false, who.wallet, String(b.reason ?? ""));
    audit(b.banned !== false ? "ban" : "unban", subject, { kind, reason: b.reason ?? null });
    await games.flush(); return { code: 200, data: { ok: true, banned: games.isBanned(subject) } };
  }
  if (method === "GET" && path === "/admin/points") {
    const db = sqlOrNull();
    if (!db) return { code: 200, data: { rows: [], note: "No database" } };
    try {
      const rows = await db`SELECT p.username, p.wallet, pt.user_id, pt.balance, pt.updated_at, (SELECT count(*) FROM sc3_results r WHERE r.user_id = pt.user_id) AS games, (SELECT count(*) FROM sc3_results r WHERE r.user_id = pt.user_id AND r.won) AS wins
        FROM sc3_points pt LEFT JOIN sc3_profiles p ON p.user_id = pt.user_id ORDER BY pt.balance DESC LIMIT 10000`;
      return { code: 200, data: { rows } };
    } catch (e) { return { code: 200, data: { rows: [], note: (e as Error).message } }; }
  }
  if (method === "GET" && path === "/admin/audit") return { code: 200, data: { audit: games.audit.slice().reverse() } };
  return null;
}

function playerHistory(games: GameBook, ledger: PaidLedger, wallet?: string, userId?: string) {
  return [...games.games.values()].filter((g) => g.players.some((p) => (wallet && p.wallet === wallet) || (userId && p.userId === userId)))
    .sort((a, b) => b.createdAt - a.createdAt).slice(0, 200).map((g) => {
      const p = g.players.find((x) => (wallet && x.wallet === wallet) || (userId && x.userId === userId))!;
      const won = [...ledger.payouts.values()].filter((x) => x.matchId === g.id && x.kind === "prize" && x.status !== "void" && x.wallet === wallet).reduce((n, x) => n + BigInt(x.amount), 0n);
      return { id: g.id, at: g.createdAt, tier: g.tier, format: g.format, size: g.size, status: g.status, place: p.place ?? null, score: p.score ?? null, correct: p.correct ?? null, won: won.toString() };
    });
}

async function pointsFor(userIds: string[]) {
  const out = new Map<string, number>();
  const db = sqlOrNull();
  if (!db || !userIds.length) return out;
  try { for (const r of (await db`SELECT user_id, balance FROM sc3_points WHERE user_id = ANY(${userIds})`) as { user_id: string; balance: string }[]) out.set(r.user_id, Number(r.balance)); } catch { /* */ }
  return out;
}

async function playersDirectory(games: GameBook, ledger: PaidLedger, q: string, profiles: typeof lookupProfiles) {
  type P = { wallet: string | null; userId: string | null; username: string | null; email?: string | null; points?: number | null; games: number; entries: number; spent: bigint; won: bigint; lastSeen: number; banned: boolean; flags: string[] };
  const by = new Map<string, P>();
  const get = (wallet?: string, userId?: string) => {
    const k = wallet || `u:${userId}`;
    let p = by.get(k);
    if (!p) { p = { wallet: wallet ?? null, userId: userId ?? null, username: null, games: 0, entries: 0, spent: 0n, won: 0n, lastSeen: 0, banned: false, flags: [] }; by.set(k, p); }
    if (userId && !p.userId) p.userId = userId;
    return p;
  };
  for (const g of games.games.values()) for (const pl of g.players) if (pl.wallet || pl.userId) { const p = get(pl.wallet, pl.userId); p.games++; p.lastSeen = Math.max(p.lastSeen, g.createdAt); }
  for (const e of ledger.entries.values()) if (!["pending", "expired"].includes(e.status)) { const p = get(e.wallet); p.entries++; p.spent += BigInt(e.amount); p.lastSeen = Math.max(p.lastSeen, e.createdAt); }
  for (const x of ledger.payouts.values()) if (x.kind === "prize" && x.status !== "void") get(x.wallet).won += BigInt(x.amount);
  // Add profile-only players (registered, never played) from Neon.
  const db = sqlOrNull();
  if (db) {
    try {
      const rows = (await (q ? db`SELECT p.user_id, p.username, p.wallet, x.email, pt.balance FROM sc3_profiles p LEFT JOIN sc3_profile_ext x ON x.user_id = p.user_id LEFT JOIN sc3_points pt ON pt.user_id = p.user_id WHERE p.username ILIKE ${"%" + q + "%"} OR p.wallet = ${q} OR x.email ILIKE ${"%" + q + "%"} LIMIT 500`
        : db`SELECT p.user_id, p.username, p.wallet, x.email, pt.balance FROM sc3_profiles p LEFT JOIN sc3_profile_ext x ON x.user_id = p.user_id LEFT JOIN sc3_points pt ON pt.user_id = p.user_id ORDER BY pt.balance DESC NULLS LAST LIMIT 1000`)) as { user_id: string; username: string; wallet: string | null; email: string | null; balance: string | null }[];
      for (const r of rows) {
        const existing = (r.wallet && by.get(r.wallet)) || by.get(`u:${r.user_id}`);
        const p = existing ?? get(r.wallet ?? undefined, r.user_id);
        Object.assign(p, { userId: r.user_id, username: r.username, email: r.email, points: r.balance != null ? Number(r.balance) : null });
      }
    } catch { /* optional tables */ }
  }
  const missing = [...by.values()].filter((p) => p.wallet && !p.username).map((p) => p.wallet!);
  if (missing.length) { const prof = await profiles(missing); for (const p of by.values()) if (p.wallet && !p.username) p.username = prof.get(p.wallet)?.username ?? null; }
  const list = [...by.values()].map((p) => {
    p.banned = games.isBanned(p.wallet ?? undefined, p.userId ?? undefined);
    if (p.banned) p.flags.push("banned");
    if (p.entries >= 20) p.flags.push("high volume");
    if (p.won > p.spent * 3n && p.spent > 0n) p.flags.push("big winner");
    if (!p.username) p.flags.push("no profile");
    return p;
  }).filter((p) => !q || [p.username ?? "", p.wallet ?? "", p.userId ?? "", p.email ?? ""].some((v) => v.toLowerCase().includes(q)));
  return list.sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 1000).map((p) => ({ ...p, spent: p.spent.toString(), won: p.won.toString() }));
}

export type { Entry, Payout };

/**
 * Optional wallet-signed proof for an admin action (audit). The browser signs
 *   "SHOTCLOCK desk\naction:<METHOD> <path>\nbody:<sha256 hex of the JSON body>\nts:<ms>"
 * with the admin wallet (signMessage) and sends it as x-desk-msg (base64) + x-desk-sig (base58/base64/hex).
 * Returns { signed: true, sig } only when the ed25519 signature checks out for the logged-in wallet and is fresh.
 */
export function verifyActionProof(wallet: string, method: string, path: string, rawBody: string, msgB64: string, sig: string, now = Date.now()): { signed: boolean; sig?: string; reason?: string } {
  if (!msgB64 || !sig) return { signed: false, reason: "no proof" };
  try {
    const msg = Buffer.from(msgB64, "base64").toString("utf8");
    const m = msg.match(/^SHOTCLOCK desk\naction:(\S+) (\S+)\nbody:([0-9a-f]{64})\nts:(\d{10,16})$/);
    if (!m) return { signed: false, reason: "bad message" };
    if (m[1] !== method || m[2] !== path) return { signed: false, reason: "action mismatch" };
    if (m[3] !== createHash("sha256").update(rawBody).digest("hex")) return { signed: false, reason: "body mismatch" };
    if (Math.abs(now - Number(m[4])) > 5 * 60_000) return { signed: false, reason: "stale" };
    const pk = base58Decode(wallet);
    if (!pk || pk.length !== 32) return { signed: false, reason: "wallet" };
    const cands = [base58Decode(sig), /^[0-9a-f]{128}$/i.test(sig) ? Buffer.from(sig, "hex") : null, (() => { try { return Buffer.from(sig, "base64"); } catch { return null; } })()];
    const s = cands.find((c) => c && c.length === 64);
    if (!s) return { signed: false, reason: "signature format" };
    const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pk)]), format: "der", type: "spki" });
    return edVerify(null, Buffer.from(msg, "utf8"), key, Buffer.from(s)) ? { signed: true, sig } : { signed: false, reason: "bad signature" };
  } catch (e) { return { signed: false, reason: (e as Error).message }; }
}
