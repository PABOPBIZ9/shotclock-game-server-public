/** Smoke tests: batch payout verification, admin gate, ledger hydrate, server results/points (needs DATABASE_URL to a TEST branch). */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { neon } from "@neondatabase/serverless";
import { checkBatchTransfers, checkParsedTransaction } from "../paid/chain";
import { WALLETS, isSolanaPubkey, walletsAreValid } from "../../src/shared/wallets";
import { makeHandler, checkGeoToken, rateLimited } from "../http";
import { createHmac } from "node:crypto";
import { loadPaidConfig } from "../paid/config";
import { Lobby } from "../game";
import { PaidLedger } from "../paid/ledger";
import { recordMatch, ensureSc3Schema } from "../sc3";

const A = "Own1111111111111111111111111111111111111111", B = "Win2222222222222222222222222222222222222222", C = "Ref3333333333333333333333333333333333333333";
const tx = (ixs: unknown[], signer = A, err: unknown = null) => ({ meta: { err }, transaction: { message: { accountKeys: [{ pubkey: signer, signer: true }, { pubkey: B, signer: false }], instructions: ixs } } });
const ix = (src: string, dst: string, l: number) => ({ program: "system", parsed: { type: "transfer", info: { source: src, destination: dst, lamports: l } } });

// A. batch check
assert.equal(checkBatchTransfers(tx([ix(A, B, 5), ix(A, C, 7)]), A, [{ to: B, lamports: 5n }, { to: C, lamports: 7n }]).ok, true);
assert.equal(checkBatchTransfers(tx([ix(A, B, 5)]), A, [{ to: B, lamports: 5n }, { to: B, lamports: 5n }]).ok, false, "each ix used once");
assert.equal(checkBatchTransfers(tx([ix(A, B, 4)]), A, [{ to: B, lamports: 5n }]).ok, false, "amount");
assert.equal(checkBatchTransfers(tx([ix(A, B, 5)], C), A, [{ to: B, lamports: 5n }]).ok, false, "signer");
assert.equal(checkBatchTransfers(tx([ix(A, B, 5)], A, { x: 1 }), A, [{ to: B, lamports: 5n }]).ok, false, "failed tx");
assert.equal(checkBatchTransfers(null, A, []).ok, false);
console.log("A batch verify ok");
// A2. split entry verification (one tx, two transfers) + legacy single transfer
{
  const BUY = WALLETS.buyins.solana, FEE = WALLETS.fees.solana, OLD = WALLETS.legacySolanaTreasuries[0], REF = "Ref4444444444444444444444444444444444444444";
  const total = 35_000_000n, fee = (total * 1111n) / 10_000n, buyin = total - fee;
  const ptx = (ixs: unknown[], err: unknown = null) => ({ meta: { err, preBalances: [0, 0, 0, 0], postBalances: [0, 0, 0, 0] }, transaction: { message: { accountKeys: [{ pubkey: A, signer: true }, { pubkey: BUY }, { pubkey: FEE }, { pubkey: REF }], instructions: ixs } } });
  const exp = { signature: "s", reference: REF, recipient: BUY, currency: "SOL" as const, amount: total, fee: { recipient: FEE, lamports: fee } };
  const good = [ix(A, BUY, Number(buyin)), ix(A, FEE, Number(fee))];
  assert.equal(checkParsedTransaction(ptx(good), exp).ok, true, "split ok");
  assert.equal(checkParsedTransaction(ptx([ix(A, BUY, Number(total))]), exp).ok, false, "single transfer rejected for split entry");
  assert.equal(checkParsedTransaction(ptx([ix(A, BUY, Number(buyin)), ix(A, FEE, Number(fee) - 1)]), exp).ok, false, "fee short by 1");
  assert.equal(checkParsedTransaction(ptx([ix(A, BUY, Number(buyin) - 1), ix(A, FEE, Number(fee))]), exp).ok, false, "buy-in short by 1");
  assert.equal(checkParsedTransaction(ptx([ix(A, BUY, Number(buyin)), ix(A, C, Number(fee))]), exp).ok, false, "fee to wrong wallet");
  assert.equal(checkParsedTransaction(ptx([ix(A, C, Number(buyin)), ix(A, FEE, Number(fee))]), exp).ok, false, "buy-in to wrong wallet");
  assert.equal(checkParsedTransaction(ptx([ix(B, BUY, Number(buyin)), ix(B, FEE, Number(fee))]), exp).ok, false, "transfers not from payer");
  assert.equal(checkParsedTransaction(ptx(good, { x: 1 }), exp).ok, false, "failed tx");
  assert.equal(checkParsedTransaction(ptx(good), { ...exp, reference: "Nope5555555555555555555555555555555555555555" }).ok, false, "reference missing");
  const ltx = { meta: { err: null, preBalances: [9e9, 0, 0], postBalances: [9e9 - 35_000_000, 35_000_000, 0] }, transaction: { message: { accountKeys: [{ pubkey: A }, { pubkey: OLD }, { pubkey: REF }], instructions: [] } } };
  assert.equal(checkParsedTransaction(ltx, { signature: "s", reference: REF, recipient: OLD, currency: "SOL", amount: total }).ok, true, "legacy single transfer");
  assert.equal(walletsAreValid().ok, true, "wallet registry valid");
  assert.equal(isSolanaPubkey("not-a-key"), false); assert.equal(isSolanaPubkey(WALLETS.buyins.evm), false);
  assert.equal(fee, 3_888_500n); assert.equal(buyin + fee, total);
}
console.log("A2 split + legacy verify ok");
// A3. intent hardening: table key must match tier + size; one entry = one seat; geo token; rate limit
{
  const pc = loadPaidConfig({ PAID_ENTRY_ENABLED: "true", MAINNET_ACK: "true", SOLANA_CLUSTER: "mainnet-beta", ADMIN_KEY: "k".repeat(30), DYNAMIC_ENVIRONMENT_ID: "e", MAX_TIER: "whale", PAID_CURRENCIES: "SOL" } as never);
  assert.equal(pc.enabled, true, String(pc.disabledReason));
  const W = WALLETS.fees.solana;
  const L2 = new PaidLedger(pc, { verify: async () => ({ ok: false, reason: "x" }), findSignature: async () => null } as never);
  const base = { wallet: W, currency: "SOL" as const, ageConfirmed: true };
  assert.throws(() => L2.createIntent({ ...base, tier: "mini", size: 2, tableKey: "headsup:regular:bomb-pops:2:whale" }), /match the buy-in/);
  assert.throws(() => L2.createIntent({ ...base, tier: "mini", size: 6, tableKey: "headsup:regular:bomb-pops:6:mini" }), /size/);
  assert.throws(() => L2.createIntent({ ...base, tier: "mini", size: 2, tableKey: "sng:turbo:bomb-pops:6:mini" }), /size mismatch/);
  assert.throws(() => L2.createIntent({ ...base, tier: "mini", size: 2, tableKey: "headsup:regular:other:2:mini" }), /match/);
  const ok = L2.createIntent({ ...base, tier: "mini", size: 2, tableKey: "headsup:regular:bomb-pops:2:mini" });
  assert.equal(ok.entry.amount, "13500000"); assert.equal(ok.entry.feeAmount, "1499850");
  // double-claim: same paid entry under two player ids
  ok.entry.status = "paid";
  const lob = new Lobby({ now: () => 1, emitMatch: () => {}, emitQueue: () => {}, onFinished: () => {} } as never, L2, true);
  const rq = { format: "headsup", speed: "regular", deckId: "bomb-pops", size: 2, tier: "mini" } as never;
  lob.join({ id: "p1", name: "a", avatar: "x", wallet: W, entryId: ok.entry.id }, rq);
  assert.throws(() => lob.join({ id: "p2", name: "b", avatar: "x", wallet: W, entryId: ok.entry.id }, rq), /already seated/);
  // geo token
  const sec = "s".repeat(32), mk = (o: object) => { const b = Buffer.from(JSON.stringify(o)).toString("base64url"); return b + "." + createHmac("sha256", sec).update(b).digest("base64url"); };
  assert.equal(checkGeoToken(mk({ c: "US", r: "AZ", x: false, exp: Date.now() + 6e5 }), sec).ok, true);
  assert.equal(checkGeoToken(mk({ c: "US", r: "TN", x: true, exp: Date.now() + 6e5 }), sec).ok, false);
  assert.equal(checkGeoToken(mk({ c: "US", r: "AZ", x: false, exp: Date.now() - 1 }), sec).ok, false);
  assert.equal(checkGeoToken(mk({ c: "US", r: "AZ", x: false, exp: Date.now() + 6e5 }).replace(/.$/, "A"), sec).ok, false);
  assert.equal(checkGeoToken("", sec).ok, false);
  let limited = false; for (let i = 0; i < 31; i++) limited = rateLimited("1.2.3.4", "t", 30, 60_000, 5);
  assert.equal(limited, true); assert.equal(rateLimited("1.2.3.4", "t", 30, 60_000, 70_000), false);
}
console.log("A3 intent hardening ok");



async function main() {
  // B. admin gate + batch endpoint against a stub ledger
  const cfg = { enabled: true, cluster: "devnet", rpcUrl: "x", treasury: A, usdcMint: "", solUsdRate: 0, rakeBps: 1111, adminKey: "k".repeat(32), dynamicEnvironmentId: "e", allowlist: [], blockedRegions: [], maxEntriesPerDay: 10, maxDailyUsd: 50, maxTier: "whale", fillTimeoutMs: 1e6, currencies: ["SOL"] } as never;
  const chain = { verify: async () => ({ ok: false, reason: "x" }), findSignature: async () => null } as never;
  const led = new PaidLedger(cfg, chain);
  led.payouts.set("pay_1", { id: "pay_1", kind: "prize", wallet: B, currency: "SOL", amount: "5", usd: 0, entryIds: [], status: "due", createdAt: 1 });
  led.payouts.set("pay_2", { id: "pay_2", kind: "refund", wallet: C, currency: "SOL", amount: "7", usd: 0, entryIds: [], status: "due", createdAt: 2 });
  const sig = "5".repeat(88);
  const h = makeHandler({ cfg, ledger: led, stats: () => ({}), originOk: () => true, adminWallets: [A],
    verifyUser: async (t) => { if (t === "owner") return { userId: "u1", wallet: A }; if (t === "other") return { userId: "u2", wallet: C }; throw new Error("bad"); },
    fetchTx: async () => tx([ix(A, B, 5), ix(A, C, 7)]) as never });
  const srv = createServer(h); await new Promise<void>((r) => srv.listen(0, r));
  const port = (srv.address() as { port: number }).port;
  const call = (p: string, o: { key?: string; tok?: string; body?: unknown } = {}) => fetch(`http://127.0.0.1:${port}${p}`, { method: o.body ? "POST" : "GET",
    headers: { ...(o.key ? { "x-admin-key": o.key } : {}), ...(o.tok ? { authorization: `Bearer ${o.tok}` } : {}), "content-type": "application/json" }, body: o.body ? JSON.stringify(o.body) : undefined });
  assert.equal((await call("/admin/payouts")).status, 401);
  assert.equal((await call("/admin/payouts", { key: "k".repeat(32) })).status, 401, "key alone not enough");
  assert.equal((await call("/admin/payouts", { key: "k".repeat(32), tok: "other" })).status, 403, "non-admin wallet");
  assert.equal((await call("/admin/payouts", { key: "x".repeat(32), tok: "owner" })).status, 401, "wallet alone not enough");
  const ok = await call("/admin/payouts", { key: "k".repeat(32), tok: "owner" }); assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { payouts: unknown[] }).payouts.length, 2);
  const bad = await call("/admin/payouts/batch", { key: "k".repeat(32), tok: "owner", body: { ids: ["pay_1"], signature: "short" } }); assert.equal(bad.status, 400);
  const paid = await call("/admin/payouts/batch", { key: "k".repeat(32), tok: "owner", body: { ids: ["pay_1", "pay_2"], signature: sig } });
  assert.equal(paid.status, 200, await paid.clone().text());
  assert.equal(led.payouts.get("pay_1")!.status, "paid"); assert.equal(led.payouts.get("pay_2")!.signature, sig);
  // admin ledger view, refund queueing, single mark-paid verification, email stub
  led.entries.set("ent_w", { id: "ent_w", wallet: B, tableKey: "t", size: 2, tier: "micro", currency: "SOL", usd: 0.035, amount: "35000000", reference: "r", recipient: A, status: "paid", createdAt: 1, paidAt: 1 });
  led.entries.set("ent_s", { id: "ent_s", wallet: B, tableKey: "t", size: 2, tier: "micro", currency: "SOL", usd: 0.035, amount: "35000000", reference: "r2", recipient: A, status: "settled", createdAt: 1, paidAt: 1 });
  const K = "k".repeat(32);
  const lg = await (await call("/admin/ledger", { key: K, tok: "owner" })).json() as { entries: { id: string }[]; summary: { SOL: { collected: string } }; email: { configured: boolean } };
  assert.equal(lg.entries.length, 2); assert.equal(lg.summary.SOL.collected, "70000000"); assert.equal(lg.email.configured, false);
  assert.equal((await call("/admin/ledger", { key: K, tok: "other" })).status, 403);
  const rf = await call("/admin/entries/ent_w/refund", { key: K, tok: "owner", body: {} }); assert.equal(rf.status, 200, await rf.clone().text());
  assert.equal(led.entries.get("ent_w")!.status, "refund_due");
  const rf2 = await (await call("/admin/entries/ent_w/refund", { key: K, tok: "owner", body: {} })).json() as { payout: { id: string } };
  assert.equal([...led.payouts.values()].filter((p) => p.kind === "refund" && p.entryIds.includes("ent_w")).length, 1, "refund idempotent");
  assert.equal((await call("/admin/entries/ent_s/refund", { key: K, tok: "owner", body: {} })).status, 400, "settled can't refund");
  const em = await (await call("/admin/email/results", { key: K, tok: "owner", body: { send: true } })).json() as { configured: boolean; sent: number; needs: string[] };
  assert.equal(em.configured, false); assert.equal(em.sent, 0); assert.ok(em.needs.length > 0);
  led.payouts.set("pay_3", { id: "pay_3", kind: "prize", wallet: B, currency: "SOL", amount: "9", usd: 0, entryIds: [], status: "due", createdAt: 3 });
  assert.equal((await call(`/admin/payouts/pay_3/paid`, { key: K, tok: "owner", body: { signature: sig } })).status, 400, "mark-paid verifies on-chain (tx lacks this transfer)");
  assert.equal((await call(`/admin/payouts/${rf2.payout.id}/paid`, { key: K, tok: "owner", body: { signature: sig } })).status, 400, "refund amount mismatch rejected");
  const health = await (await call("/health")).json() as { build: string }; assert.equal(health.build, "sc-beta-11");
  srv.close();
  console.log("B admin gate + batch ok");

  if (!process.env.DATABASE_URL) { console.log("C/D skipped (no DATABASE_URL)"); return; }
  const q = neon(process.env.DATABASE_URL);
  // C. ledger hydrate from Neon + write-through
  const led2 = new PaidLedger(cfg, chain);
  await led2.hydrateFromNeon();
  assert.equal(led2.durability.store, "neon"); assert.ok(led2.durability.entries >= 4, JSON.stringify(led2.durability));
  led2.payouts.set("pay_test", { id: "pay_test", kind: "refund", wallet: B, currency: "SOL", amount: "1", usd: 0, entryIds: [], status: "due", createdAt: Date.now() });
  led2.markBatchPaid(["pay_test"], sig); await led2.flush();
  const [pt] = await q`SELECT status, signature FROM paid_payouts WHERE id='pay_test'` as { status: string; signature: string }[];
  assert.equal(pt.status, "paid");
  console.log("C ledger hydrate + write-through ok", led2.durability);

  // D. server results -> points, quests, referral
  await ensureSc3Schema();
  const U1 = "test-user-1-" + Date.now(), U2 = "test-user-2-" + Date.now();
  await q`INSERT INTO sc3_profiles (user_id, username) VALUES (${U1}, ${"t1" + Date.now().toString(36).slice(-6)}), (${U2}, ${"t2" + Date.now().toString(36).slice(-6)})`;
  await q`INSERT INTO sc3_referrals (referee_id, referrer_id, code) VALUES (${U2}, ${U1}, 'TESTCODE')`;
  const m = { matchId: "mt-" + Date.now(), deckId: "bomb-pops", format: "headsup", tier: "free", winBonus: 250,
    players: [{ userId: U1, place: 1, field: 2, score: 900, correct: 7, best: 4 }, { userId: U2, place: 2, field: 2, score: 400, correct: 3, best: 2 }, { userId: "no-profile", place: 3, field: 3, score: 0, correct: 0, best: 0 }] };
  assert.equal((await recordMatch(m)).recorded, 2);
  assert.equal((await recordMatch(m)).recorded, 0, "idempotent");
  const bal = async (u: string) => Number(((await q`SELECT balance FROM sc3_points WHERE user_id=${u}`) as { balance: string }[])[0]?.balance);
  // U1: welcome 10000 + game (54+63+250) + play1 180 + win1 369 + referral 3456 + invite1 540
  assert.equal(await bal(U1), 10000 + 367 + 180 + 369 + 3456 + 540);
  // U2: welcome 10000 + game (54+27) + play1 180 + referral 3456
  assert.equal(await bal(U2), 10000 + 81 + 180 + 3456);
  const qs = await q`SELECT quest FROM sc3_quest_claims WHERE user_id=${U1} ORDER BY quest` as { quest: string }[];
  assert.deepEqual(qs.map((r) => r.quest), ["invite1", "play1", "win1"]);
  console.log("D results/points/quests/referral ok");
}
main().then(() => console.log("ALL OK")).catch((e) => { console.error(e); process.exit(1); });
