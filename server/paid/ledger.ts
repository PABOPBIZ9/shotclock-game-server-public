/**
 * Paid-entry ledger: entry intents, exactly-once crediting, refunds for
 * unfilled tables, settlement into a MANUAL admin payout queue.
 * Nothing here sends funds. The owner pays winners from their own wallet
 * and records the signature via the admin API.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { ENTRY_TIERS, paidEntryEligibility, payoutTable, prizePool, splitPrizes, solToLamports, tierById } from "../../src/shared/config";
import { SNG_SIZES } from "../../src/shared/match";
import { isPlayableDeck } from "../../src/shared/decks";
import type { ChainVerifier } from "./chain";
import { isAddress, type PaidConfig } from "./config";

export type EntryStatus = "pending" | "paid" | "seated" | "settled" | "refund_due" | "refunded" | "expired";

export interface Entry {
  id: string;
  wallet: string;
  tableKey: string;
  size: number;
  tier: string;
  currency: "USDC" | "SOL";
  usd: number;
  amount: string; // base units as string (bigint)
  reference: string;
  recipient: string;
  /** Split entries (SOL): the fee wallet and exact fee lamports paid in the same transaction. Absent on legacy single-transfer entries. */
  feeRecipient?: string;
  feeAmount?: string;
  mint?: string;
  status: EntryStatus;
  signature?: string;
  createdAt: number;
  paidAt?: number;
  matchId?: string;
}

export interface Payout {
  id: string;
  kind: "prize" | "refund";
  wallet: string;
  currency: "USDC" | "SOL";
  amount: string; // base units
  usd: number;
  place?: number;
  matchId?: string;
  entryIds: string[];
  /** void = replaced by an owner custom split (never paid). */
  status: "due" | "paid" | "void";
  signature?: string;
  createdAt: number;
  note?: string;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(buf: Uint8Array) {
  let n = BigInt("0x" + Buffer.from(buf).toString("hex"));
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of buf) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
/** Random 32-byte public key used only as a Solana Pay reference (no private key exists for it). */
export const newReference = () => base58(randomBytes(32));
const id = (p: string) => `${p}_${randomBytes(8).toString("hex")}`;
const DAY = 86_400_000;

export class PaidLedger {
  entries = new Map<string, Entry>();
  payouts = new Map<string, Payout>();
  usedSignatures = new Set<string>();

  constructor(private cfg: PaidConfig, private chain: ChainVerifier, private now: () => number = Date.now, private file?: string) {
    if (file && existsSync(file)) {
      const j = JSON.parse(readFileSync(file, "utf8"));
      (j.entries ?? []).forEach((e: Entry) => this.entries.set(e.id, e));
      (j.payouts ?? []).forEach((p: Payout) => this.payouts.set(p.id, p));
      for (const e of this.entries.values()) if (e.signature) this.usedSignatures.add(e.signature);
    }
  }

  /** Neon write-through state (exposed on /health, never secret). */
  durability: { store: "neon" | "file" | "memory"; hydrated: boolean; entries: number; payouts: number; lastError?: string } = { store: "memory", hydrated: false, entries: 0, payouts: 0 };
  private writes: Promise<void> = Promise.resolve();

  /** Load the durable ledger from Neon (DATABASE_URL). Merges with anything already loaded from LEDGER_FILE, then writes the merge back. */
  async hydrateFromNeon() {
    if (this.file) this.durability.store = "file";
    let mod: typeof import("./neonStore");
    try { mod = await import("./neonStore"); } catch (e) { this.durability.lastError = "neon module unavailable"; return; }
    if (!mod.neonPaidReady().ready) return;
    const state = await mod.loadPaidState();
    for (const e of state.entries) if (!this.entries.has(e.id)) this.entries.set(e.id, e);
    for (const p of state.payouts) if (!this.payouts.has(p.id)) this.payouts.set(p.id, p);
    for (const s of state.signatures) this.usedSignatures.add(s);
    for (const e of this.entries.values()) if (e.signature) this.usedSignatures.add(e.signature);
    this.durability = { store: "neon", hydrated: true, entries: this.entries.size, payouts: this.payouts.size };
    this.save();
    await this.flush();
  }

  /** Wait for all queued Neon writes. */
  flush() { return this.writes; }

  /** Full export (admin only): every entry, payout and used signature. */
  snapshot() {
    return { entries: [...this.entries.values()], payouts: [...this.payouts.values()], signatures: [...this.usedSignatures] };
  }

  private save() {
    if (this.file) {
      try { writeFileSync(this.file, JSON.stringify({ entries: [...this.entries.values()], payouts: [...this.payouts.values()] })); } catch { /* disk optional */ }
    }
    // Write-through to Neon, serialized so a later state never lands before an earlier one.
    this.writes = this.writes.then(() => this.persistNeon()).catch((e) => { this.durability.lastError = (e as Error).message; console.warn("ledger neon write failed", (e as Error).message); });
  }

  private async persistNeon() {
    const mod = await import("./neonStore").catch(() => null);
    if (!mod || !mod.neonPaidReady().ready) return;
    await mod.ensurePaidSchema();
    for (const e of this.entries.values()) await mod.upsertEntry(e);
    for (const p of this.payouts.values()) await mod.upsertPayout(p);
    for (const e of this.entries.values()) if (e.signature) await mod.recordSignature(e.signature, e.id);
    this.durability.entries = this.entries.size;
    this.durability.payouts = this.payouts.size;
    delete this.durability.lastError;
  }

  /** Human units → base units. SOL uses fixed nominal buy-ins (never FX). */
  private toBase(currency: "USDC" | "SOL", human: number): bigint {
    if (currency === "USDC") return BigInt(Math.round(human * 1e6));
    return solToLamports(human);
  }

  /** Every check createIntent runs, without creating anything. Throws the same errors. Used by createIntent and the public dry-run (/paid/check). */
  checkIntent(input: { wallet: string; tableKey: string; size: number; tier: string; currency: "USDC" | "SOL"; ageConfirmed: boolean; region?: string }) {
    if (!this.cfg.enabled) throw new Error("Paid entry is disabled");
    if (!isAddress(input.wallet)) throw new Error("Invalid wallet");
    if (this.isBlocked?.(input.wallet)) throw new Error("This wallet cannot enter paid tables. Contact support.");
    const tier = tierById(input.tier);
    if (!tier || !tier.paid) throw new Error("Unknown paid tier");
    // The seat this entry buys is fixed by the table key: it must name the SAME tier (price) and a real table size.
    // Without this a Mini payment could claim a seat at a Whale table.
    // Scheduled tournaments use "mtt:<eventId>" (the tournament's tier is checked by Mtt.checkPaidIntent before this).
    if (!/^mtt:[\w-]{1,64}$/.test(String(input.tableKey))) {
      const tk = /^(headsup|sng):(regular|turbo):([a-z0-9-]{2,40}):(\d{1,3}):([a-z]+)$/.exec(String(input.tableKey));
      // The deck is part of the table key (bomb-pops, mixed, crypto-solana, ...) and must be one the lobby actually offers.
      if (!tk || tk[5] !== tier.id || !isPlayableDeck(tk[3])) throw new Error("Table does not match the buy-in level");
      const size = Number(tk[4]);
      if (tk[1] === "headsup" ? size !== 2 : !(SNG_SIZES as readonly number[]).includes(size)) throw new Error("Unsupported table size");
      if (Number(input.size) !== size) throw new Error("Table size mismatch");
    }
    const maxIdx = ENTRY_TIERS.findIndex((t) => t.id === this.cfg.maxTier);
    if (ENTRY_TIERS.indexOf(tier) > maxIdx) throw new Error("Buy-in level not available");
    if (!this.cfg.currencies.includes(input.currency)) throw new Error("Currency not available");
    const elig = paidEntryEligibility({
      tier, enabled: true, ageConfirmed: input.ageConfirmed, region: input.region,
      blocked: this.cfg.blockedRegions, allowlist: this.cfg.allowlist, wallet: input.wallet,
    });
    if (!elig.ok) throw new Error(`Not eligible: ${elig.reason}`);
    // per-user caps (rolling 24h, counting paid/seated/pending)
    const since = this.now() - DAY;
    const mine = [...this.entries.values()].filter((e) => e.wallet === input.wallet && e.createdAt >= since && !["expired", "refunded", "refund_due"].includes(e.status));
    if (mine.length >= this.cfg.maxEntriesPerDay) throw new Error("Daily entry limit reached");
    if (mine.reduce((s, e) => s + e.usd, 0) + tier.entry > this.cfg.maxDailyUsd) throw new Error("Daily spend limit reached");
    if (mine.some((e) => e.tableKey === input.tableKey && (e.status === "paid" || e.status === "pending"))) throw new Error("Already entered this table");
    return tier;
  }

  createIntent(input: { wallet: string; tableKey: string; size: number; tier: string; currency: "USDC" | "SOL"; ageConfirmed: boolean; region?: string }) {
    const tier = this.checkIntent(input);
    const stakeHuman = input.currency === "SOL" ? tier.entrySol : (tier.entryUsdc || tier.entry);
    const e: Entry = {
      id: id("ent"), wallet: input.wallet, tableKey: input.tableKey, size: input.size, tier: tier.id,
      // usd field = stake human units (SOL when currency=SOL; USDC dollars when USDC)
      currency: input.currency, usd: stakeHuman, amount: this.toBase(input.currency, stakeHuman).toString(),
      reference: newReference(), recipient: this.cfg.treasury,
      mint: input.currency === "USDC" ? this.cfg.usdcMint : undefined,
      status: "pending", createdAt: this.now(),
    };
    if (e.currency === "SOL" && this.cfg.rakeBps > 0 && this.cfg.feeWallet) {
      const fee = (BigInt(e.amount) * BigInt(this.cfg.rakeBps)) / 10_000n;
      if (fee > 0n) { e.feeRecipient = this.cfg.feeWallet; e.feeAmount = fee.toString(); }
    }
    this.entries.set(e.id, e);
    this.save();
    return { entry: e, payUrl: e.feeRecipient ? undefined : solanaPayUrl(e), payoutTable: payoutTable(e.size), rakeBps: this.cfg.rakeBps };
  }

  /** Verify on-chain and credit exactly once. Idempotent. */
  async confirm(entryId: string, signature?: string): Promise<Entry> {
    const e = this.entries.get(entryId);
    if (!e) throw new Error("Unknown entry");
    if (e.status !== "pending") return e; // already credited / closed: idempotent
    const sig = signature ?? (await this.chain.findSignature(e.reference));
    if (!sig) throw new Error("Payment not found yet");
    if (this.usedSignatures.has(sig)) throw new Error("Signature already used");
    const r = await this.chain.verify({
      signature: sig, reference: e.reference, recipient: e.recipient, currency: e.currency, amount: BigInt(e.amount), mint: e.mint,
      fee: e.feeRecipient && e.feeAmount ? { recipient: e.feeRecipient, lamports: BigInt(e.feeAmount) } : undefined,
    });
    if (!r.ok) throw new Error(`Payment not valid: ${r.reason}`);
    if (r.payer !== e.wallet) throw new Error("Payment must come from the entrant wallet");
    // re-check after await (another confirm may have raced)
    if (e.status !== "pending" || this.usedSignatures.has(sig)) return e;
    this.usedSignatures.add(sig);
    e.status = "paid";
    e.signature = sig;
    e.paidAt = this.now();
    this.save();
    return e;
  }

  paidFor(tableKey: string) {
    return [...this.entries.values()].filter((x) => x.tableKey === tableKey && x.status === "paid").sort((a, b) => (a.paidAt ?? 0) - (b.paidAt ?? 0));
  }

  markSeated(entryIds: string[], matchId: string) {
    for (const i of entryIds) {
      const e = this.entries.get(i);
      if (e && e.status === "paid") { e.status = "seated"; e.matchId = matchId; }
    }
    this.save();
  }

  /** Tables that didn't fill in time: queue full refunds (no rake). Expire unpaid intents. */
  refundUnfilled() {
    const now = this.now();
    const out: Payout[] = [];
    for (const e of this.entries.values()) {
      if (e.status === "pending" && now - e.createdAt > this.cfg.fillTimeoutMs) e.status = "expired";
      // Scheduled tournament entries wait for their start time; they are refunded only if the event is cancelled (cancelTournament).
      if (e.tableKey.startsWith("mtt:")) continue;
      if (e.status === "paid" && now - (e.paidAt ?? e.createdAt) > this.cfg.fillTimeoutMs) {
        e.status = "refund_due";
        const p: Payout = { id: id("pay"), kind: "refund", wallet: e.wallet, currency: e.currency, amount: e.amount, usd: e.usd, entryIds: [e.id], status: "due", createdAt: now };
        this.payouts.set(p.id, p);
        out.push(p);
      }
    }
    if (out.length) this.save();
    return out;
  }

  /**
   * Owner action: queue a full refund for an entry that is paid but stuck (unfilled table), or seated for >30 min (crashed match).
   * Idempotent: returns the existing refund if one is already queued. Settled entries cannot be refunded.
   */
  queueRefund(entryId: string) {
    const e = this.entries.get(entryId);
    if (!e) throw new Error("Unknown entry");
    const existing = [...this.payouts.values()].find((p) => p.kind === "refund" && p.entryIds.includes(entryId));
    if (existing) return existing;
    const stuckSeat = e.status === "seated" && this.now() - (e.paidAt ?? e.createdAt) > 30 * 60_000;
    if (e.status !== "paid" && !stuckSeat) throw new Error(`Entry is ${e.status}: only paid (waiting) or long-stuck seated entries can be refunded`);
    e.status = "refund_due";
    const p: Payout = { id: id("pay"), kind: "refund", wallet: e.wallet, currency: e.currency, amount: e.amount, usd: e.usd, entryIds: [e.id], status: "due", createdAt: this.now() };
    this.payouts.set(p.id, p);
    this.save();
    return p;
  }

  /** Optional ban check (owner desk). Banned wallets cannot create paid entries. */
  isBlocked?: (wallet: string) => boolean;

  /** Net prize pool of a match in base units: entries minus the fee each entry paid (fee wallet) or the rake for legacy entries. */
  poolOf(matchId: string) {
    const es = [...this.entries.values()].filter((e) => e.matchId === matchId && ["seated", "settled"].includes(e.status));
    let gross = 0n, fees = 0n;
    for (const e of es) { gross += BigInt(e.amount); fees += e.feeAmount ? BigInt(e.feeAmount) : (BigInt(e.amount) * BigInt(this.cfg.rakeBps)) / 10_000n; }
    return { entries: es, gross, fees, net: gross - fees, currency: es[0]?.currency ?? "SOL" };
  }

  /**
   * Owner custom split for a finished (or aborted) paid match: voids the due standard prizes and queues the given ones.
   * Total may not exceed the net pool. Paid prizes are never touched.
   */
  customSplit(matchId: string, items: { wallet: string; lamports: bigint; place?: number }[], note = "") {
    const pool = this.poolOf(matchId);
    if (!pool.entries.length) throw new Error("No paid entries in this game");
    if (pool.currency !== "SOL") throw new Error("Custom splits support SOL games only");
    const prizes = [...this.payouts.values()].filter((p) => p.kind === "prize" && p.matchId === matchId);
    const paid = prizes.filter((p) => p.status === "paid").reduce((n, p) => n + BigInt(p.amount), 0n);
    const total = items.reduce((n, i) => n + i.lamports, 0n);
    if (!items.length || items.length > 40) throw new Error("1 to 40 winners");
    if (items.some((i) => !isAddress(i.wallet) || i.lamports <= 0n)) throw new Error("Each winner needs a valid wallet and an amount above 0");
    if (total + paid > pool.net) throw new Error(`Split ${total} exceeds what is left of the net pool (${pool.net - paid} lamports)`);
    for (const p of prizes) if (p.status === "due") { p.status = "void"; p.note = "replaced by custom split"; }
    const out: Payout[] = items.map((i) => ({ id: id("pay"), kind: "prize", wallet: i.wallet, currency: "SOL", amount: i.lamports.toString(), usd: Number(i.lamports) / 1e9, place: i.place, matchId,
      entryIds: pool.entries.filter((e) => e.wallet === i.wallet).map((e) => e.id), status: "due", createdAt: this.now(), note: note.slice(0, 200) || "custom split" }));
    out.forEach((p) => this.payouts.set(p.id, p));
    pool.entries.forEach((e) => (e.status = "settled"));
    this.save();
    return out;
  }

  /** Called when a paid match finishes. rankGroups = ties grouped (skill ranking). */
  settle(matchId: string, rankGroups: string[][], walletOf: (playerId: string) => string | undefined) {
    const seated = [...this.entries.values()].filter((e) => e.matchId === matchId && e.status === "seated");
    if (!seated.length) return [];
    const currency = seated[0].currency;
    const usd = seated[0].usd;
    const size = seated[0].size;
    const pool = prizePool(seated.length, usd, this.cfg.rakeBps);
    const { payouts } = splitPrizes(pool.net, size, rankGroups);
    const out: Payout[] = [];
    for (const p of payouts) {
      const wallet = walletOf(p.playerId);
      if (!wallet) continue;
      const base = this.toBase(currency, p.amount);
      const po: Payout = { id: id("pay"), kind: "prize", wallet, currency, amount: base.toString(), usd: p.amount, place: p.place, matchId, entryIds: seated.filter((e) => e.wallet === wallet).map((e) => e.id), status: "due", createdAt: this.now() };
      this.payouts.set(po.id, po);
      out.push(po);
    }
    seated.forEach((e) => (e.status = "settled"));
    this.save();
    return out;
  }

  markPaid(payoutId: string, signature: string) {
    const p = this.payouts.get(payoutId);
    if (!p) throw new Error("Unknown payout");
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) throw new Error("Invalid signature");
    if (p.status === "paid") return p;
    if (p.status === "void") throw new Error("This payout was replaced by a custom split");
    p.status = "paid";
    p.signature = signature;
    if (p.kind === "refund") p.entryIds.forEach((i) => { const e = this.entries.get(i); if (e) e.status = "refunded"; });
    this.save();
    return p;
  }

  /** Mark several due payouts paid with ONE on-chain signature (already verified by the caller). */
  markBatchPaid(payoutIds: string[], signature: string) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) throw new Error("Invalid signature");
    const ps = payoutIds.map((i) => { const p = this.payouts.get(i); if (!p) throw new Error(`Unknown payout ${i}`); return p; });
    for (const p of ps) {
      if (p.status === "paid") continue;
      p.status = "paid";
      p.signature = signature;
      if (p.kind === "refund") p.entryIds.forEach((i) => { const e = this.entries.get(i); if (e) e.status = "refunded"; });
    }
    this.save();
    return ps;
  }

  /** Rake in basis points (read-only). */
  get rakeBps() { return this.cfg.rakeBps; }

  /** Tournament cancelled (too few players, or interrupted): full refund for every confirmed entry. Idempotent. */
  cancelTournament(eventId: string) {
    const key = `mtt:${eventId}`;
    const out: Payout[] = [];
    for (const e of this.entries.values()) {
      if (e.tableKey !== key || (e.status !== "paid" && e.status !== "seated")) continue;
      if ([...this.payouts.values()].some((p) => p.kind === "refund" && p.entryIds.includes(e.id))) continue;
      e.status = "refund_due";
      const p: Payout = { id: id("pay"), kind: "refund", wallet: e.wallet, currency: e.currency, amount: e.amount, usd: e.usd, entryIds: [e.id], matchId: key, status: "due", createdAt: this.now() };
      this.payouts.set(p.id, p);
      out.push(p);
    }
    if (out.length) this.save();
    return out;
  }

  /** Tournament finished: queue prize payouts (human units) and settle every seated entry. Idempotent per event. */
  settleTournament(eventId: string, prizes: { wallet: string; amount: number; place: number; entryIds: string[] }[]) {
    const key = `mtt:${eventId}`;
    const existing = [...this.payouts.values()].filter((p) => p.kind === "prize" && p.matchId === key);
    if (existing.length) return existing;
    const seated = [...this.entries.values()].filter((e) => e.tableKey === key && e.status === "seated");
    const currency = seated[0]?.currency ?? "SOL";
    const out: Payout[] = [];
    for (const pr of prizes) {
      if (!pr.wallet || !(pr.amount > 0)) continue;
      const base = this.toBase(currency, pr.amount);
      const po: Payout = { id: id("pay"), kind: "prize", wallet: pr.wallet, currency, amount: base.toString(), usd: pr.amount, place: pr.place, matchId: key, entryIds: pr.entryIds, status: "due", createdAt: this.now() };
      this.payouts.set(po.id, po);
      out.push(po);
    }
    seated.forEach((e) => (e.status = "settled"));
    this.save();
    return out;
  }

  queue() {
    return [...this.payouts.values()].sort((a, b) => a.createdAt - b.createdAt);
  }
}

export function solanaPayUrl(e: Entry) {
  const amount = e.currency === "USDC" ? (Number(e.amount) / 1e6).toString() : (Number(e.amount) / 1e9).toString();
  const q = new URLSearchParams({ amount, reference: e.reference, label: "SHOTCLOCK entry", memo: e.id });
  if (e.mint) q.set("spl-token", e.mint);
  return `solana:${e.recipient}?${q}`;
}
