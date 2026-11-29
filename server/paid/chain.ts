/**
 * Read-only on-chain verification. Uses public JSON-RPC only — no keys.
 */
export interface PaymentExpectation {
  signature: string;
  reference: string;
  recipient: string; // treasury wallet (owner)
  currency: "USDC" | "SOL";
  /** Base units: lamports for SOL, 6-decimal micro-units for USDC. */
  amount: bigint;
  mint?: string;
  /** SOL split entries: exact fee transfer expected in the same transaction (recipient gets amount - fee). */
  fee?: { recipient: string; lamports: bigint };
}

export type VerifyResult =
  | { ok: true; payer: string; amount: bigint }
  | { ok: false; reason: string; retryable?: boolean };

export interface ChainVerifier {
  verify(exp: PaymentExpectation): Promise<VerifyResult>;
  /** Find a finalized signature that includes the reference key (Solana Pay style). */
  findSignature(reference: string): Promise<string | null>;
}

type Json = Record<string, unknown>;

/**
 * JSON-RPC with failover. The public api.mainnet-beta.solana.com answers 403 to many hosts and browsers, so callers
 * pass an ordered list; the first endpoint that returns a JSON-RPC result (including a null result) wins.
 */
export async function rpcWithFailover(urls: string | string[], method: string, params: unknown[], fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
  if (!list.length) throw new Error("no RPC endpoint configured");
  let last: Error = new Error("RPC unavailable");
  for (const url of list) {
    try {
      const r = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(12_000),
      });
      const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
      if (j.error) throw new Error(String(j.error.message ?? "rpc error"));
      if (j.result === undefined) throw new Error(`rpc ${r.status} without result`);
      return j.result;
    } catch (e) {
      last = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw last;
}

export class RpcChainVerifier implements ChainVerifier {
  constructor(private rpcUrl: string | string[], private fetchImpl: typeof fetch = fetch) {}

  private rpc(method: string, params: unknown[]) {
    return rpcWithFailover(this.rpcUrl, method, params, this.fetchImpl);
  }

  async findSignature(reference: string) {
    const res = (await this.rpc("getSignaturesForAddress", [reference, { commitment: "finalized", limit: 5 }])) as { signature: string; err: unknown }[];
    const hit = res?.find((x) => !x.err);
    return hit?.signature ?? null;
  }

  async verify(exp: PaymentExpectation): Promise<VerifyResult> {
    const tx = (await this.rpc("getTransaction", [
      exp.signature,
      { commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0 },
    ])) as Json | null;
    return checkParsedTransaction(tx, exp);
  }
}

/** Pure check of a jsonParsed, finalized transaction against expectations (unit-tested). */
export function checkParsedTransaction(tx: Json | null, exp: PaymentExpectation): VerifyResult {
  if (!tx) return { ok: false, reason: "not found or not finalized yet", retryable: true };
  const meta = tx.meta as Json | undefined;
  if (!meta || meta.err) return { ok: false, reason: "transaction failed" };
  const msg = (tx.transaction as Json)?.message as Json;
  const keys = ((msg?.accountKeys as (Json | string)[]) ?? []).map((k) => (typeof k === "string" ? k : String(k.pubkey)));
  if (!keys.includes(exp.reference)) return { ok: false, reason: "reference key not in transaction" };
  const payer = keys[0];

  if (exp.currency === "SOL" && exp.fee) {
    // Split entry: one transaction, two System Program transfers from the payer, each for the exact lamports.
    const ixs = ((msg?.instructions as Json[]) ?? []).filter((i) => i.program === "system" && (i.parsed as Json)?.type === "transfer");
    const xfers = ixs.map((i) => (i.parsed as Json).info as Json).map((i) => ({ src: String(i.source), dst: String(i.destination), lamports: BigInt(String(i.lamports)) }));
    const toBuyin = exp.amount - exp.fee.lamports;
    if (toBuyin <= 0n) return { ok: false, reason: "invalid split" };
    const has = (dst: string, l: bigint) => xfers.some((x) => x.src === payer && x.dst === dst && x.lamports === l);
    if (!has(exp.recipient, toBuyin)) return { ok: false, reason: `buy-in transfer of ${toBuyin} lamports to the buy-in wallet missing` };
    if (!has(exp.fee.recipient, exp.fee.lamports)) return { ok: false, reason: `fee transfer of ${exp.fee.lamports} lamports to the fee wallet missing` };
    return { ok: true, payer, amount: exp.amount };
  }

  if (exp.currency === "SOL") {
    const idx = keys.indexOf(exp.recipient);
    if (idx < 0) return { ok: false, reason: "recipient not in transaction" };
    const pre = BigInt((meta.preBalances as number[])[idx] ?? 0);
    const post = BigInt((meta.postBalances as number[])[idx] ?? 0);
    const delta = post - pre;
    if (delta < exp.amount) return { ok: false, reason: `amount too low (${delta} < ${exp.amount})` };
    return { ok: true, payer, amount: delta };
  }

  const find = (arr: unknown) =>
    ((arr as Json[]) ?? []).find((b) => b.mint === exp.mint && b.owner === exp.recipient) as Json | undefined;
  const preB = find(meta.preTokenBalances);
  const postB = find(meta.postTokenBalances);
  if (!postB) return { ok: false, reason: "no token balance for recipient + mint" };
  const amt = (b?: Json) => BigInt(((b?.uiTokenAmount as Json)?.amount as string) ?? "0");
  const delta = amt(postB) - amt(preB);
  if (delta < exp.amount) return { ok: false, reason: `amount too low (${delta} < ${exp.amount})` };
  return { ok: true, payer, amount: delta };
}

export interface BatchTransfer { to: string; lamports: bigint }

/** Fetch a finalized transaction (jsonParsed) — used to verify owner-signed batch payouts. */
export async function fetchParsedTransaction(rpcUrl: string | string[], signature: string, fetchImpl: typeof fetch = fetch): Promise<Json | null> {
  const r = await rpcWithFailover(rpcUrl, "getTransaction", [signature, { commitment: "confirmed", encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }], fetchImpl);
  return (r as Json | null) ?? null;
}

/**
 * Pure check: the transaction succeeded, was signed by `from`, and contains one System Program
 * transfer from `from` for every expected (to, lamports) pair (each instruction used once).
 */
export function checkBatchTransfers(tx: Json | null, from: string, expected: BatchTransfer[]): { ok: true } | { ok: false; reason: string; retryable?: boolean } {
  if (!tx) return { ok: false, reason: "not found or not confirmed yet", retryable: true };
  const meta = tx.meta as Json | undefined;
  if (!meta || meta.err) return { ok: false, reason: "transaction failed" };
  const msg = (tx.transaction as Json)?.message as Json;
  const keys = ((msg?.accountKeys as (Json | string)[]) ?? []).map((k) => (typeof k === "string" ? { pubkey: k, signer: false } : { pubkey: String(k.pubkey), signer: !!k.signer }));
  if (!keys.some((k) => k.pubkey === from && k.signer)) return { ok: false, reason: "not signed by the payout wallet" };
  const ixs = ((msg?.instructions as Json[]) ?? []).filter((i) => i.program === "system" && (i.parsed as Json)?.type === "transfer");
  const pool = ixs.map((i) => (i.parsed as Json).info as Json).map((i) => ({ src: String(i.source), dst: String(i.destination), lamports: BigInt(String(i.lamports)) }));
  for (const e of expected) {
    const at = pool.findIndex((p) => p.src === from && p.dst === e.to && p.lamports === e.lamports);
    if (at < 0) return { ok: false, reason: `missing transfer of ${e.lamports} lamports to ${e.to}` };
    pool.splice(at, 1);
  }
  return { ok: true };
}
