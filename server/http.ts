/** HTTP routes: health, public paid config, entry intents/confirm, admin payout queue. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ENTRY_TIERS, payoutTable } from "../src/shared/config";
import { SNG_SIZES } from "../src/shared/match";
import { publicPaidConfig, type PaidConfig } from "./paid/config";
import type { PaidLedger } from "./paid/ledger";
import type { WalletVerifier, UserVerifier } from "./paid/auth";
import { checkBatchTransfers, fetchParsedTransaction } from "./paid/chain";
import { handleDesk, verifyActionProof } from "./paid/desk";
import type { GameBook } from "./paid/games";
import { emailConfig, lookupProfiles, resultEmails, summarize, treasuryBalance } from "./paid/admin";

export interface HttpDeps {
  /** Lobby activity for the website: open tables (seated counts), totals and recent winners. */
  live?: () => unknown;
  /** Seated/waiting status for verified user ids (friends playing now). */
  presence?: (userIds: string[]) => unknown;
  cfg: PaidConfig;
  ledger?: PaidLedger;
  verifyWallet?: WalletVerifier;
  stats: () => Record<string, number>;
  /** Returns true when a browser Origin may call this server. */
  originOk: (origin: string) => boolean;
  /** Region from a trusted edge/geo header, e.g. set by your proxy. */
  regionHeader?: string;
  lobbyInfo?: () => unknown[];
  /** Public deck list for the lobby (names, emoji, sizes; never questions or answers). */
  decks?: () => unknown;
  /** Extra /health fields (build, ledger durability, results DB). */
  health?: () => Promise<Record<string, unknown>>;
  /** Verifies any Dynamic login (admin gate). */
  verifyUser?: UserVerifier;
  /** Solana wallets allowed to use /admin (with the admin key). Defaults to the treasury. */
  adminWallets?: string[];
  /** Owner desk game book (games, audit, bans). */
  games?: GameBook;
  /** Test hook for on-chain batch verification. */
  fetchTx?: (signature: string) => Promise<Record<string, unknown> | null>;
  /** Claim (first use) or check ownership of a player id for a verified user. Returns false when another account owns it. */
  claimPlayerId?: (playerId: string, userId: string) => boolean;
  /** Scheduled tournaments (Blastoff Sunday: Launch Day). */
  mtt?: {
    list: (who?: { userId?: string; wallet?: string }) => unknown[];
    get: (id: string, who?: { userId?: string; wallet?: string }) => unknown;
    register: (eventId: string, who: { userId: string; wallet?: string }, entryId?: string, name?: string) => Promise<unknown>;
    unregister: (eventId: string, userId: string) => Promise<boolean>;
    checkPaidIntent: (tableKey: string, tier: string, wallet: string) => void;
    admin: () => unknown;
  };
  events?: {
    list: () => unknown[];
    get: (id: string) => unknown;
    register: (b: { eventId: string; playerId: string; handle: string; name: string }) => unknown;
    unregister: (eventId: string, playerId: string) => boolean;
  };
}

const MAX_BODY = 16_384;
export const BUILD = "sc-beta-11";

/** CORS_ORIGINS entries are exact origins or patterns where `*` matches letters, digits and dashes, or "*" for any. */
export function makeOriginMatcher(origins: string[]) {
  if (!origins.length || origins.includes("*")) return () => true;
  const res = origins.map(
    (o) => new RegExp("^" + o.replace(/[.+?^${}()|[\]\\/]/g, "\\$&").replace(/\*/g, "[a-z0-9-]*") + "$", "i"),
  );
  return (origin: string) => res.some((r) => r.test(origin));
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("Body too large");
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Fixed-window rate limit per client IP and bucket. */
const hits = new Map<string, { n: number; at: number }>();
export function rateLimited(ip: string, bucket: string, max: number, windowMs = 60_000, now = Date.now()) {
  const k = bucket + "|" + ip;
  const h = hits.get(k);
  if (!h || now - h.at > windowMs) { hits.set(k, { n: 1, at: now }); if (hits.size > 50_000) hits.clear(); return false; }
  h.n++;
  return h.n > max;
}
function clientIp(req: IncomingMessage) {
  const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return String(req.headers["x-real-ip"] ?? "") || xff[xff.length - 1] || req.socket.remoteAddress || "?";
}

/**
 * Optional server-side geo check. When GEO_SECRET is set (same value on Vercel and here), /api/eligibility on the site returns
 * geoToken = base64url(JSON {c, r, x: restricted, exp}) + "." + HMAC-SHA256, and paid intents require a valid, unexpired, unrestricted token.
 */
export function checkGeoToken(token: string, secret: string, now = Date.now()): { ok: true; region: string } | { ok: false; reason: string } {
  const [b, mac] = String(token || "").split(".");
  if (!b || !mac) return { ok: false, reason: "Location check missing. Reload the page." };
  const want = createHmac("sha256", secret).update(b).digest("base64url");
  if (want.length !== mac.length || !timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return { ok: false, reason: "Location check invalid" };
  let g: { c?: string; r?: string; x?: boolean; exp?: number };
  try { g = JSON.parse(Buffer.from(b, "base64url").toString("utf8")); } catch { return { ok: false, reason: "Location check invalid" }; }
  if (!g.exp || g.exp < now) return { ok: false, reason: "Location check expired. Reload the page." };
  if (g.x) return { ok: false, reason: "Paid tables aren't available in your region." };
  return { ok: true, region: String(g.r ?? "") };
}

/** Player id derived from the verified account (used when the browser sends none). */
export const accountPlayerId = (userId: string) => "u" + createHash("sha256").update(userId).digest("hex").slice(0, 20);

function adminOk(req: IncomingMessage, key: string) {
  const got = String(req.headers["x-admin-key"] ?? "");
  if (!key || got.length !== key.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(key));
}

export function makeHandler(d: HttpDeps) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const origin = String(req.headers.origin ?? "");
    const send = (code: number, data: unknown) => {
      res.writeHead(code, {
        "content-type": "application/json",
        "access-control-allow-origin": origin && d.originOk(origin) ? origin : "null",
        vary: "origin",
        "access-control-allow-headers": "content-type, authorization, x-admin-key, x-desk-msg, x-desk-sig",
        "access-control-allow-methods": "GET, POST, OPTIONS",
      });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname;
      if (req.method === "OPTIONS") return send(204, {});
      if (path === "/" || path === "/health") {
        const extra = d.health ? await d.health().catch(() => ({})) : {};
        return send(200, { ok: true, service: "huddle-game-server", build: BUILD, node: process.version, ...d.stats(), ...extra });
      }

      if (path === "/live" && req.method === "GET") {
        return send(200, d.live ? d.live() : { queues: d.lobbyInfo?.() ?? [], stats: d.stats(), winners: [] });
      }
      if (path === "/presence" && req.method === "GET") {
        const ids = String(url.searchParams.get("u") ?? "").split(",").map((s) => s.trim().slice(0, 80)).filter(Boolean).slice(0, 200);
        return send(200, { presence: d.presence ? d.presence(ids) : {} });
      }

      if (path === "/decks" && req.method === "GET") {
        return send(200, d.decks ? d.decks() : { default: "bomb-pops", decks: [] });
      }

      if (path === "/queues" && req.method === "GET") {
        return send(200, { queues: d.lobbyInfo?.() ?? [], stats: d.stats() });
      }

      if (path === "/events" && req.method === "GET") {
        return send(200, { events: d.events?.list() ?? [] });
      }

      const evGet = path.match(/^\/events\/([\w-]+)$/);
      if (evGet && req.method === "GET") {
        const snap = d.events?.get(evGet[1]);
        if (!snap) return send(404, { error: "not found" });
        return send(200, snap);
      }

      if ((path === "/events/register" || path === "/events/unregister") && req.method === "POST") {
        if (!d.events) return send(503, { error: "events unavailable" });
        // Signed-in players only, and only for their own player id (bound to the verified Dynamic account).
        const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        const who = token && d.verifyUser ? await d.verifyUser(token).catch(() => null) : null;
        if (!who) return send(401, { error: "Log in to register" });
        const b = await body(req);
        const asked = String(b.playerId ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
        const playerId = asked.length >= 2 ? asked : accountPlayerId(who.userId);
        if (d.claimPlayerId && !d.claimPlayerId(playerId, who.userId)) return send(403, { error: "That player id belongs to another account" });
        if (path === "/events/unregister") return send(200, { ok: d.events.unregister(String(b.eventId ?? ""), playerId) });
        const r = d.events.register({
          eventId: String(b.eventId ?? ""),
          playerId,
          handle: String(b.handle ?? ""),
          name: String(b.name ?? ""),
        }) as { ok?: boolean };
        return send(r && r.ok ? 200 : 400, r);
      }

      if (path === "/mtt" || path.startsWith("/mtt/")) {
        if (!d.mtt) return send(503, { error: "tournaments unavailable" });
        const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        const who = token && d.verifyUser ? await d.verifyUser(token).catch(() => null) : null;
        if (req.method === "GET" && path === "/mtt") return send(200, { events: d.mtt.list(who ?? undefined), now: Date.now() });
        if (req.method === "POST" && (path === "/mtt/register" || path === "/mtt/unregister")) {
          if (!who) return send(401, { error: "Log in to register" });
          const b = await body(req);
          const eventId = String(b.eventId ?? "");
          if (path === "/mtt/unregister") return send(200, { ok: await d.mtt.unregister(eventId, who.userId) });
          return send(200, await d.mtt.register(eventId, who, b.entryId ? String(b.entryId) : undefined, b.name ? String(b.name) : undefined));
        }
        const g = path.match(/^\/mtt\/([\w-]+)$/);
        if (req.method === "GET" && g) {
          const snap = d.mtt.get(g[1], who ?? undefined);
          return snap ? send(200, snap) : send(404, { error: "not found" });
        }
        return send(404, { error: "not found" });
      }

      if (path === "/paid/config") {
        const due = d.ledger ? d.ledger.queue().filter((p) => p.status === "due").length : 0;
        const w = url.searchParams.get("wallet");
        return send(200, {
          // Friends allowlist: count only (never the addresses). open = any signed-in wallet can buy in.
          allowlist: { open: d.cfg.allowlist.length === 0, count: d.cfg.allowlist.length, ...(w ? { walletAllowed: d.cfg.allowlist.length === 0 || d.cfg.allowlist.includes(w) } : {}) },
          ...publicPaidConfig(d.cfg),
          tiers: ENTRY_TIERS,
          payoutTables: Object.fromEntries([2, ...SNG_SIZES].map((n) => [n, payoutTable(n)])),
          payoutsDue: due,
          ledgerDurable: !!(process.env.DATABASE_URL || "").trim(),
          clusterNote: d.cfg.cluster === "mainnet-beta" ? "mainnet" : "devnet-or-test",
        });
      }

      if ((path.startsWith("/admin/") || path.startsWith("/paid/intents")) && rateLimited(clientIp(req), path.startsWith("/admin/") ? "admin" : "paid", path.startsWith("/admin/") ? 60 : 30)) {
        return send(429, { error: "Too many requests. Wait a minute and try again." });
      }

      if (path.startsWith("/admin/")) {
        // Two factors: the server admin key AND a Dynamic login whose Solana wallet is an admin wallet.
        if (!adminOk(req, d.cfg.adminKey)) return send(401, { error: "unauthorized" });
        const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        if (!token || !d.verifyUser) return send(401, { error: "Sign in with the owner wallet" });
        const who = await d.verifyUser(token).catch(() => null);
        const allowed = (d.adminWallets ?? []).filter(Boolean);
        if (!who?.wallet || !allowed.includes(who.wallet)) return send(403, { error: "This wallet is not an admin wallet" });
        if (!d.ledger) return send(503, { error: "paid entry disabled" });
        const adminWallet: string = who.wallet;
        const fetchTx = d.fetchTx ?? ((s: string) => fetchParsedTransaction(d.cfg.rpcUrls ?? d.cfg.rpcUrl, s));
        const proofOf = (b: unknown) => verifyActionProof(adminWallet, String(req.method), path, JSON.stringify(b ?? {}), String(req.headers["x-desk-msg"] ?? ""), String(req.headers["x-desk-sig"] ?? ""));
        if (d.games && /^\/admin\/(desk|games\/|players|points|audit)/.test(path)) {
          const b = req.method === "POST" ? await body(req) : {};
          const r = await handleDesk(String(req.method), path, url, b, { cfg: d.cfg, ledger: d.ledger, games: d.games, who: { wallet: who.wallet, userId: who.userId }, fetchTx, proof: req.method === "POST" ? proofOf(b) : undefined });
          if (r) return send(r.code, r.data);
        }
        if (req.method === "GET" && path === "/admin/payouts") {
          return send(200, { payouts: d.ledger.queue(), wallet: who.wallet, cluster: d.cfg.cluster, durability: d.ledger.durability });
        }
        if (req.method === "GET" && path === "/admin/ledger") {
          const entries = [...d.ledger.entries.values()].sort((a, b) => b.createdAt - a.createdAt);
          const payouts = d.ledger.queue().reverse();
          const [prof, bal, feeBal] = await Promise.all([lookupProfiles([...entries, ...payouts].map((x) => x.wallet)), treasuryBalance(d.cfg), treasuryBalance(d.cfg, fetch, d.cfg.feeWallet)]);
          const name = (w: string) => prof.get(w)?.username ?? null;
          return send(200, {
            cluster: d.cfg.cluster, treasury: d.cfg.treasury, rakeBps: d.cfg.rakeBps, wallet: who.wallet, durability: d.ledger.durability,
            treasuryLamports: bal.lamports, treasuryError: bal.error ?? null,
            feeWallet: d.cfg.feeWallet, feeLamports: feeBal.lamports, feeError: feeBal.error ?? null, legacyTreasuries: d.cfg.legacyTreasuries, summary: summarize(entries, payouts), email: emailConfig(),
            entries: entries.map((e) => ({ ...e, username: name(e.wallet) })),
            payouts: payouts.map((p) => ({ ...p, username: name(p.wallet) })),
          });
        }
        if (req.method === "POST" && path === "/admin/email/results") {
          const b = await body(req);
          const ids = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 200) : undefined;
          return send(200, await resultEmails(d.ledger, d.cfg, ids, b.send === true));
        }
        const rf = path.match(/^\/admin\/entries\/([\w-]+)\/refund$/);
        if (req.method === "POST" && rf) {
          const p = d.ledger.queueRefund(rf[1]);
          d.games?.log({ admin: who.wallet, action: "queue_refund", target: rf[1], detail: { proof: proofOf({}), payout: p.id, lamports: p.amount, wallet: p.wallet } });
          await d.ledger.flush();
          return send(200, { payout: p });
        }
        if (req.method === "GET" && path === "/admin/mtt") return send(200, { events: d.mtt ? d.mtt.admin() : [] });
        if (req.method === "GET" && path === "/admin/export") return send(200, d.ledger.snapshot());
        if (req.method === "POST" && path === "/admin/payouts/batch") {
          const b = await body(req);
          const ids = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 40) : [];
          const sig = String(b.signature ?? "");
          if (!ids.length) return send(400, { error: "No payouts selected" });
          if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) return send(400, { error: "Invalid signature" });
          if (d.ledger.queue().some((p) => p.signature === sig && !ids.includes(p.id))) return send(400, { error: "Signature already used for other payouts" });
          const items = ids.map((i) => d.ledger!.payouts.get(i));
          if (items.some((p) => !p)) return send(404, { error: "Unknown payout" });
          if (items.some((p) => p!.currency !== "SOL")) return send(400, { error: "Batch signing supports SOL payouts only" });
          const due = items.filter((p) => p!.status === "due");
          const tx = await (d.fetchTx ?? ((s: string) => fetchParsedTransaction(d.cfg.rpcUrls ?? d.cfg.rpcUrl, s)))(sig);
          const r = checkBatchTransfers(tx, who.wallet, due.map((p) => ({ to: p!.wallet, lamports: BigInt(p!.amount) })));
          if (!r.ok) return send(r.retryable ? 409 : 400, { error: r.reason, retryable: !!r.retryable });
          const done = d.ledger.markBatchPaid(due.map((p) => p!.id), sig);
          d.games?.log({ admin: who.wallet, action: "batch_pay", target: sig, detail: { proof: proofOf(b), payouts: done.map((p) => ({ id: p.id, wallet: p.wallet, lamports: p.amount, kind: p.kind, matchId: p.matchId ?? null })) } });
          await d.ledger.flush();
          return send(200, { paid: done.map((p) => p.id), signature: sig });
        }
        const m = path.match(/^\/admin\/payouts\/([\w-]+)\/paid$/);
        if (req.method === "POST" && m) {
          const b = await body(req);
          const sig = String(b.signature ?? "");
          const po = d.ledger.payouts.get(m[1]);
          if (!po) return send(404, { error: "Unknown payout" });
          // SOL payouts are only marked paid once the transaction is confirmed on-chain and really pays this wallet.
          if (po.status === "due" && po.currency === "SOL") {
            if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) return send(400, { error: "Invalid signature" });
            if (d.ledger.queue().some((p) => p.signature === sig && p.id !== po.id && p.wallet === po.wallet && p.amount === po.amount)) return send(400, { error: "Signature already used for an identical payout" });
            const tx = await (d.fetchTx ?? ((s: string) => fetchParsedTransaction(d.cfg.rpcUrls ?? d.cfg.rpcUrl, s)))(sig);
            const r = checkBatchTransfers(tx, who.wallet, [{ to: po.wallet, lamports: BigInt(po.amount) }]);
            if (!r.ok) return send(r.retryable ? 409 : 400, { error: r.reason, retryable: !!r.retryable });
          }
          const payout = d.ledger.markPaid(m[1], sig);
          d.games?.log({ admin: who.wallet, action: "mark_paid", target: m[1], detail: { signature: sig, proof: proofOf(b) } });
          await d.ledger.flush();
          return send(200, { payout });
        }
        return send(404, { error: "not found" });
      }

      // Dry run of a paid entry: runs every buy-in check for a table without creating an intent or touching the ledger.
      // GET /paid/check?tableKey=headsup:regular:bomb-pops:2:mini&tier=mini&size=2[&wallet=<address>]
      if (path === "/paid/check" && req.method === "GET") {
        if (!d.cfg.enabled || !d.ledger) return send(200, { ok: false, reason: "Paid entry is not available yet." });
        const q = url.searchParams;
        const probe = q.get("wallet") || d.cfg.treasury;
        try {
          if (String(q.get("tableKey") ?? "").startsWith("mtt:")) { if (!d.mtt) throw new Error("tournaments unavailable"); d.mtt.checkPaidIntent(String(q.get("tableKey")), String(q.get("tier")), probe); }
          const tier = d.ledger.checkIntent({ wallet: probe, tableKey: String(q.get("tableKey") ?? ""), size: Number(q.get("size")), tier: String(q.get("tier") ?? ""), currency: "SOL", ageConfirmed: true });
          return send(200, { ok: true, tier: tier.id, entrySol: tier.entrySol, split: d.cfg.rakeBps > 0, rakeBps: d.cfg.rakeBps, walletChecked: !!q.get("wallet") });
        } catch (e) {
          return send(200, { ok: false, reason: (e as Error).message });
        }
      }

      if (path.startsWith("/paid/")) {
        if (!d.cfg.enabled || !d.ledger || !d.verifyWallet) return send(403, { error: "Paid entry is not available yet." });
        const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        const b = req.method === "POST" ? await body(req) : {};
        const m0 = path.match(/^\/paid\/intents\/([\w-]+)\/confirm$/);
        // Multi-wallet logins: use the wallet the browser is paying from when it is one of the login's verified wallets.
        const preferred = m0 ? d.ledger.entries.get(m0[1])?.wallet : (typeof b.wallet === "string" ? b.wallet : undefined);
        const wallet = await d.verifyWallet(token, preferred);
        // Only pass region when REGION_HEADER is configured; omit otherwise (UI geo-gates display).
        const region = d.regionHeader ? String(req.headers[d.regionHeader] ?? "") : undefined;
        if (req.method === "POST" && path === "/paid/intents") {
          const geoSecret = (process.env.GEO_SECRET ?? "").trim();
          if (geoSecret) {
            const g = checkGeoToken(String(b.geoToken ?? ""), geoSecret);
            if (!g.ok) return send(403, { error: g.reason });
          }
          if (String(b.tableKey ?? "").startsWith("mtt:")) {
            if (!d.mtt) return send(503, { error: "tournaments unavailable" });
            d.mtt.checkPaidIntent(String(b.tableKey), String(b.tier), wallet);
          }
          const r = d.ledger.createIntent({
            wallet, tableKey: String(b.tableKey), size: Number(b.size), tier: String(b.tier),
            currency: b.currency === "SOL" ? "SOL" : "USDC", ageConfirmed: b.ageConfirmed === true, region,
          });
          return send(200, r);
        }
        const m = path.match(/^\/paid\/intents\/([\w-]+)\/confirm$/);
        if (req.method === "POST" && m) {
          const e = d.ledger.entries.get(m[1]);
          if (!e || e.wallet !== wallet) return send(404, { error: "not found" });
          return send(200, { entry: await d.ledger.confirm(m[1], b.signature ? String(b.signature) : undefined) });
        }
        return send(404, { error: "not found" });
      }
      return send(404, { error: "not found" });
    } catch (e) {
      return send(400, { error: (e as Error).message });
    }
  };
}
