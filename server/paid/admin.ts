/**
 * Owner admin helpers: joined ledger view (usernames), treasury balance, fee summary, result e-mails.
 * Read-mostly. The server holds NO wallet keys: payouts are signed in the owner's own wallet and only verified here.
 */
import { neon } from "@neondatabase/serverless";
import type { Entry, Payout, PaidLedger } from "./ledger";
import type { PaidConfig } from "./config";

export type Profile = { username: string; email?: string };

const sqlOrNull = () => {
  const url = (process.env.DATABASE_URL || "").trim();
  return url ? neon(url) : null;
};

/** wallet -> username (shared sc3_profiles) plus the optional e-mail players add in the Boost sheet (sc3_profile_ext.email). */
export async function lookupProfiles(wallets: string[]): Promise<Map<string, Profile>> {
  const out = new Map<string, Profile>();
  const q = sqlOrNull();
  const list = [...new Set(wallets.filter(Boolean))];
  if (!q || !list.length) return out;
  try {
    const rows = (await q`SELECT wallet, username FROM sc3_profiles WHERE wallet = ANY(${list})`) as { wallet: string; username: string }[];
    for (const r of rows) out.set(r.wallet, { username: r.username });
  } catch { /* profiles table unavailable: show wallets only */ }
  try {
    const rows = (await q`SELECT p.wallet, x.email FROM sc3_profiles p JOIN sc3_profile_ext x ON x.user_id = p.user_id WHERE p.wallet = ANY(${list}) AND x.email IS NOT NULL AND x.email <> ''`) as { wallet: string; email: string }[];
    for (const r of rows) { const p = out.get(r.wallet); if (p) p.email = r.email; }
  } catch { /* sc3_profile_ext not created yet */ }
  return out;
}

export async function treasuryBalance(cfg: PaidConfig, fetchImpl: typeof fetch = fetch, address: string = cfg.treasury): Promise<{ lamports: string | null; error?: string }> {
  // Use the failover list when the config has one, else the single RPC URL.
  const urls = cfg.rpcUrls ?? [cfg.rpcUrl];
  let error = "no RPC";
  for (const url of urls) {
    try {
      const r = await fetchImpl(url, { method: "POST", signal: AbortSignal.timeout(8000), headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [address, { commitment: "confirmed" }] }) });
      const j = (await r.json()) as { result?: { value: number }; error?: { message: string } };
      if (j.error) throw new Error(j.error.message);
      if (!j.result) throw new Error(`rpc ${r.status} without result`);
      return { lamports: String(j.result.value) };
    } catch (e) { error = (e as Error).message.slice(0, 160); }
  }
  return { lamports: null, error };
}

type Totals = { collected: string; inPlay: string; prizesDue: string; prizesPaid: string; refundsDue: string; refundsPaid: string; fees: string; feesToFeeWallet: string; entries: number };

/** Per-currency money summary in base units (lamports for SOL, micro-USDC for USDC), as strings. */
export function summarize(entries: Entry[], payouts: Payout[]): Record<string, Totals> {
  const out: Record<string, Totals> = {};
  for (const cur of ["SOL", "USDC"] as const) {
    const es = entries.filter((e) => e.currency === cur);
    const ps = payouts.filter((p) => p.currency === cur && p.status !== "void");
    const sum = (xs: { amount: string }[]) => xs.reduce((n, x) => n + BigInt(x.amount), 0n);
    const confirmed = es.filter((e) => ["paid", "seated", "settled", "refund_due", "refunded"].includes(e.status));
    const settled = es.filter((e) => e.status === "settled");
    const prizes = ps.filter((p) => p.kind === "prize");
    const refunds = ps.filter((p) => p.kind === "refund");
    // Fees earned = what settled tables took in minus what they owe winners (the 11.11% rake).
    const fees = sum(settled) - sum(prizes);
    out[cur] = {
      collected: sum(confirmed).toString(),
      inPlay: sum(es.filter((e) => e.status === "paid" || e.status === "seated")).toString(),
      prizesDue: sum(prizes.filter((p) => p.status === "due")).toString(),
      prizesPaid: sum(prizes.filter((p) => p.status === "paid")).toString(),
      refundsDue: sum(refunds.filter((p) => p.status === "due")).toString(),
      refundsPaid: sum(refunds.filter((p) => p.status === "paid")).toString(),
      fees: (fees < 0n ? 0n : fees).toString(),
      // Fee-wallet inflows: the exact fee transferred to the fee wallet by every verified split entry (kept even if the entry is later refunded).
      feesToFeeWallet: confirmed.reduce((n, e) => n + BigInt(e.feeAmount ?? "0"), 0n).toString(),
      entries: confirmed.length,
    };
  }
  return out;
}

export function emailConfig() {
  const key = (process.env.RESEND_API_KEY || "").trim();
  const from = (process.env.EMAIL_FROM || "").trim();
  return { configured: !!(key && from), provider: key ? "resend" : null, from: from || null };
}

const solStr = (l: string) => (Number(BigInt(l)) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 6 });

/**
 * Draft (and, only when an e-mail provider is configured AND `send` is true, send) result e-mails for PAID payouts.
 * Recipients are the optional emails players saved on their profile (sc3_profile_ext.email).
 */
export async function resultEmails(
  ledger: PaidLedger, cfg: PaidConfig, ids: string[] | undefined, send: boolean,
  profiles: (w: string[]) => Promise<Map<string, Profile>> = lookupProfiles, fetchImpl: typeof fetch = fetch,
) {
  const cfgE = emailConfig();
  const paid = ledger.queue().filter((p) => p.status === "paid" && p.signature && (!ids?.length || ids.includes(p.id)));
  const prof = await profiles(paid.map((p) => p.wallet));
  const explorer = (s: string) => `https://solscan.io/tx/${s}${cfg.cluster === "mainnet-beta" ? "" : "?cluster=devnet"}`;
  const drafts: { payoutId: string; to: string; subject: string; text: string }[] = [];
  let noEmail = 0;
  for (const p of paid) {
    const to = prof.get(p.wallet)?.email;
    if (!to) { noEmail++; continue; }
    const amt = p.currency === "SOL" ? `${solStr(p.amount)} SOL` : `${(Number(p.amount) / 1e6).toFixed(2)} USDC`;
    const what = p.kind === "refund" ? "refund" : `prize${p.place ? ` (place #${p.place})` : ""}`;
    drafts.push({
      payoutId: p.id, to, subject: `Your SHOTCLOCK ${what}: ${amt}`,
      text: `Hi ${prof.get(p.wallet)?.username ?? "there"},\n\nYour SHOTCLOCK ${what} of ${amt} was sent to ${p.wallet}.\nView it on Solscan: ${explorer(p.signature!)}\n\nThanks for playing,\nSHOTCLOCK`,
    });
  }
  const needs = [
    ...(cfgE.configured ? [] : ["Set RESEND_API_KEY and EMAIL_FROM on the game server (Railway) to turn sending on."]),
    ...(drafts.length || !paid.length ? [] : ["None of these winners has added an email yet (it is optional in the profile Boost sheet), so there is nobody to send to."]),
  ];
  const result = { configured: cfgE.configured, provider: cfgE.provider, candidates: paid.length, noEmail, drafts, sent: 0, failed: 0, needs };
  if (!send || !cfgE.configured || !drafts.length) return result;
  for (const d of drafts) {
    try {
      const r = await fetchImpl("https://api.resend.com/emails", { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.RESEND_API_KEY}` },
        body: JSON.stringify({ from: cfgE.from, to: [d.to], subject: d.subject, text: d.text }) });
      if (r.ok) result.sent++; else result.failed++;
    } catch { result.failed++; }
  }
  return result;
}
