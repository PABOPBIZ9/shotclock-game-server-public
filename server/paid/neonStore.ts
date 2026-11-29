/**
 * Neon persistence for paid entries/payouts/signatures.
 * Used when DATABASE_URL is set. Server never holds wallet keys.
 */
import { neon } from "@neondatabase/serverless";
import type { Entry, Payout } from "./ledger";

export function neonPaidReady() {
  const url = (process.env.DATABASE_URL || "").trim();
  return url ? ({ ready: true as const, url }) : ({ ready: false as const, reason: "DATABASE_URL missing" });
}

function sql() {
  const st = neonPaidReady();
  if (!st.ready) throw new Error(st.reason);
  return neon(st.url);
}

let schemaReady: Promise<void> | null = null;
export function ensurePaidSchema() {
  if (!schemaReady) schemaReady = createPaidSchema().catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}
async function createPaidSchema() {
  const q = sql();
  await q`CREATE TABLE IF NOT EXISTS paid_entries (
    id TEXT PRIMARY KEY, wallet TEXT NOT NULL, table_key TEXT NOT NULL, size INT NOT NULL,
    tier TEXT NOT NULL, currency TEXT NOT NULL, usd DOUBLE PRECISION NOT NULL, amount TEXT NOT NULL,
    reference TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL, mint TEXT, status TEXT NOT NULL,
    signature TEXT UNIQUE, created_at TIMESTAMPTZ NOT NULL, paid_at TIMESTAMPTZ, match_id TEXT
  )`;
  await q`ALTER TABLE paid_entries ADD COLUMN IF NOT EXISTS fee_recipient TEXT`;
  await q`ALTER TABLE paid_entries ADD COLUMN IF NOT EXISTS fee_amount TEXT`;
  await q`CREATE TABLE IF NOT EXISTS paid_payouts (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, wallet TEXT NOT NULL, currency TEXT NOT NULL,
    amount TEXT NOT NULL, usd DOUBLE PRECISION NOT NULL, place INT, match_id TEXT,
    entry_ids TEXT[] NOT NULL, status TEXT NOT NULL, signature TEXT, created_at TIMESTAMPTZ NOT NULL
  )`;
  await q`CREATE TABLE IF NOT EXISTS paid_used_signatures (
    signature TEXT PRIMARY KEY, entry_id TEXT NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
}

export async function loadPaidState(): Promise<{ entries: Entry[]; payouts: Payout[]; signatures: string[] }> {
  await ensurePaidSchema();
  const q = sql();
  const entries = await q`SELECT * FROM paid_entries`;
  const payouts = await q`SELECT * FROM paid_payouts`;
  const sigs = await q`SELECT signature FROM paid_used_signatures`;
  return {
    entries: entries.map(rowToEntry),
    payouts: payouts.map(rowToPayout),
    signatures: sigs.map((r) => String(r.signature)),
  };
}

function rowToEntry(r: Record<string, unknown>): Entry {
  return {
    id: String(r.id), wallet: String(r.wallet), tableKey: String(r.table_key), size: Number(r.size),
    tier: String(r.tier), currency: r.currency === "SOL" ? "SOL" : "USDC", usd: Number(r.usd),
    amount: String(r.amount), reference: String(r.reference), recipient: String(r.recipient),
    feeRecipient: r.fee_recipient ? String(r.fee_recipient) : undefined, feeAmount: r.fee_amount ? String(r.fee_amount) : undefined,
    mint: r.mint ? String(r.mint) : undefined, status: String(r.status) as Entry["status"],
    signature: r.signature ? String(r.signature) : undefined,
    createdAt: new Date(String(r.created_at)).getTime(),
    paidAt: r.paid_at ? new Date(String(r.paid_at)).getTime() : undefined,
    matchId: r.match_id ? String(r.match_id) : undefined,
  };
}

function rowToPayout(r: Record<string, unknown>): Payout {
  return {
    id: String(r.id), kind: r.kind === "refund" ? "refund" : "prize", wallet: String(r.wallet),
    currency: r.currency === "SOL" ? "SOL" : "USDC", amount: String(r.amount), usd: Number(r.usd),
    place: r.place != null ? Number(r.place) : undefined, matchId: r.match_id ? String(r.match_id) : undefined,
    entryIds: (r.entry_ids as string[]) || [], status: r.status === "paid" ? "paid" : r.status === "void" ? "void" : "due",
    signature: r.signature ? String(r.signature) : undefined, createdAt: new Date(String(r.created_at)).getTime(),
  };
}

export async function upsertEntry(e: Entry) {
  const q = sql();
  await q`
    INSERT INTO paid_entries (
      id, wallet, table_key, size, tier, currency, usd, amount, reference, recipient, mint,
      status, signature, created_at, paid_at, match_id, fee_recipient, fee_amount
    ) VALUES (
      ${e.id}, ${e.wallet}, ${e.tableKey}, ${e.size}, ${e.tier}, ${e.currency}, ${e.usd}, ${e.amount},
      ${e.reference}, ${e.recipient}, ${e.mint ?? null}, ${e.status}, ${e.signature ?? null},
      ${new Date(e.createdAt).toISOString()}, ${e.paidAt ? new Date(e.paidAt).toISOString() : null}, ${e.matchId ?? null}, ${e.feeRecipient ?? null}, ${e.feeAmount ?? null}
    )
    ON CONFLICT (id) DO UPDATE SET
      status = EXCLUDED.status, signature = EXCLUDED.signature, paid_at = EXCLUDED.paid_at, match_id = EXCLUDED.match_id
  `;
}

export async function upsertPayout(p: Payout) {
  const q = sql();
  await q`
    INSERT INTO paid_payouts (
      id, kind, wallet, currency, amount, usd, place, match_id, entry_ids, status, signature, created_at
    ) VALUES (
      ${p.id}, ${p.kind}, ${p.wallet}, ${p.currency}, ${p.amount}, ${p.usd}, ${p.place ?? null},
      ${p.matchId ?? null}, ${p.entryIds}, ${p.status}, ${p.signature ?? null}, ${new Date(p.createdAt).toISOString()}
    )
    ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, signature = EXCLUDED.signature
  `;
}

export async function recordSignature(signature: string, entryId: string) {
  const q = sql();
  await q`
    INSERT INTO paid_used_signatures (signature, entry_id) VALUES (${signature}, ${entryId})
    ON CONFLICT (signature) DO NOTHING
  `;
}
