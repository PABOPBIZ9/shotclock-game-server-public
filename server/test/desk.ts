/** Desk v2: game book from a real lobby match, provably-fair reveal, desk endpoints (award, split, close, ban). No network, no DB. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Lobby } from "../game";
import { PaidLedger } from "../paid/ledger";
import { GameBook, verifyFair } from "../paid/games";
import { makeHandler } from "../http";
import { verifyActionProof } from "../paid/desk";
import { base58 } from "../paid/ledger";
import { generateKeyPairSync, sign as edSign, createHash } from "node:crypto";

delete process.env.DATABASE_URL;
const OWN = "BrahgFKMrocmehEkBKxwyquswo1buho5cS6HEoN4G6ga", FEE = "BCmqf849VMD7PX8ije9fMg5vAkihvuuQ7m5ftJbs7G1c";
const A = "GPD6pCWkCTKcvwVB2h6LUjtdEVx1fsBgiQQvLjb22s6F", B = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const cfg = { enabled: true, cluster: "mainnet-beta", rpcUrl: "x", rpcUrls: ["x"], treasury: OWN, feeWallet: FEE, legacyTreasuries: ["5pCvMAKJFBkLEwqUhmgDeTkpFnBGd7te3EgMs6jZ9nM4"], usdcMint: "", solUsdRate: 0, rakeBps: 1111,
  adminKey: "k".repeat(32), dynamicEnvironmentId: "e", allowlist: [], blockedRegions: [], maxEntriesPerDay: 10, maxDailyUsd: 50, maxTier: "whale", fillTimeoutMs: 1e9, currencies: ["SOL"] } as never;
let t = Date.now() - 3_600_000;
const now = () => t;
const led = new PaidLedger(cfg, { verify: async () => ({ ok: false, reason: "x" }), findSignature: async () => null } as never, now);
const games = new GameBook(now, "");
led.isBlocked = (w) => games.isBanned(w);
const KEY = "headsup:regular:bomb-pops:2:micro";
for (const [id, w] of [["ent_a", A], ["ent_b", B]] as const)
  led.entries.set(id, { id, wallet: w, tableKey: KEY, size: 2, tier: "micro", currency: "SOL", usd: 0.035, amount: "35000000", feeRecipient: FEE, feeAmount: "3888500", reference: id, recipient: OWN, status: "paid", createdAt: t, paidAt: t, signature: id.padEnd(88, "5") });
const users = new Map([["pa", "user-a"]]);
const lobby: Lobby = new Lobby({
  now, emitQueue: () => {},
  emitMatch: (_ids, snap) => games.observe(snap as never, { tier: lobby.matchTier.get(snap.id) ?? "free", paid: !!lobby.paidMatches.get(snap.id), walletOf: (p) => lobby.wallets.get(p), userOf: (p) => users.get(p),
    entryOf: (p) => [...led.entries.values()].find((e) => e.matchId === snap.id && e.wallet === lobby.wallets.get(p))?.id }),
  seed: (id) => games.seedFor(id),
  onFinished: (m) => games.finish(m),
}, led, true);
lobby.join({ id: "pa", name: "Alice", avatar: "🚀", wallet: A, entryId: "ent_a" }, { format: "headsup", speed: "regular", deckId: "bomb-pops", tier: "micro" });
lobby.join({ id: "pb", name: "Bob", avatar: "🚀", wallet: B, entryId: "ent_b" }, { format: "headsup", speed: "regular", deckId: "bomb-pops", tier: "micro" });
assert.equal(lobby.matches.size, 1);
const mid = [...lobby.matches.keys()][0];
const m = lobby.matches.get(mid)!;
for (let i = 0; i < 400 && lobby.matches.size; i++) {
  if (m.phase === "question") { const q = m.questions[m.qIndex]; t += 1200; lobby.answer("pa", q.answerIndex); t += 800; lobby.answer("pb", (q.answerIndex + 1) % 4); }
  t += 1000; lobby.tick();
}
assert.equal(lobby.matches.size, 0, "match finished");
const g = games.games.get(mid)!;
assert.equal(g.status, "finished"); assert.ok(g.questions.length >= 3, `questions ${g.questions.length}`);
assert.ok(g.answers.length >= g.questions.length * 2 - 1, "answers recorded");
assert.ok(g.answers.filter((a) => a.p === "pa").every((a) => a.ok === true), "alice all correct");
assert.ok(g.answers.filter((a) => a.p === "pb").every((a) => a.ok === false), "bob all wrong");
assert.equal(g.players.find((p) => p.id === "pa")!.place, 1); assert.equal(g.players.find((p) => p.id === "pa")!.userId, "user-a"); assert.equal(g.players.find((p) => p.id === "pb")!.entryId, "ent_b");
assert.ok(g.fair?.serverSeed && verifyFair(g.fair), "fair seed revealed + verifiable");
const prizes = [...led.payouts.values()].filter((p) => p.matchId === mid);
assert.equal(prizes.length, 1); assert.equal(prizes[0].wallet, A);
console.log("A game book from real match ok", { q: g.questions.length, answers: g.answers.length, prize: prizes[0].amount });

async function main() {
  let txFor: { to: string; lamports: number }[] = [];
  const tx = () => ({ meta: { err: null }, transaction: { message: { accountKeys: [{ pubkey: OWN, signer: true }], instructions: txFor.map((x) => ({ program: "system", parsed: { type: "transfer", info: { source: OWN, destination: x.to, lamports: x.lamports } } })) } } });
  const h = makeHandler({ cfg, ledger: led, games, stats: () => ({}), originOk: () => true, adminWallets: [OWN], verifyUser: async (tok) => { if (tok === "owner") return { userId: "u0", wallet: OWN }; throw new Error("bad"); }, fetchTx: async () => tx() as never });
  const srv = createServer(h); await new Promise<void>((r) => srv.listen(0, r));
  const port = (srv.address() as { port: number }).port;
  const call = async (p: string, body?: unknown, key = "k".repeat(32)) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: body ? "POST" : "GET", headers: { "x-admin-key": key, authorization: "Bearer owner", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); return { s: r.status, j: await r.json() as any }; };
  assert.equal((await call("/admin/desk", undefined, "x".repeat(32))).s, 401, "admin key required");
  let d = await call("/admin/desk"); assert.equal(d.s, 200);
  const row = d.j.games.find((x: any) => x.id === mid);
  assert.equal(row.bucket, "awaiting"); assert.equal(row.gross, "70000000"); assert.equal(row.fees, "7777000"); assert.equal(row.net, "62223000");
  const det = await call(`/admin/games/${mid}`); assert.equal(det.s, 200); assert.equal(det.j.players.length, 2); assert.ok(det.j.game.answers.length > 0);
  // custom split: over the pool is refused, valid split voids the standard prize
  assert.equal((await call(`/admin/games/${mid}/split`, { payouts: [{ wallet: A, lamports: "62223001" }] })).s, 400);
  const sp = await call(`/admin/games/${mid}/split`, { payouts: [{ wallet: A, lamports: "40000000", place: 1 }, { wallet: B, lamports: "22000000", place: 2 }], note: "goodwill" });
  assert.equal(sp.s, 200, JSON.stringify(sp.j)); assert.equal(led.payouts.get(prizes[0].id)!.status, "void");
  // award: tx missing a transfer is refused; full tx pays + closes
  txFor = [{ to: A, lamports: 40000000 }];
  assert.equal((await call(`/admin/games/${mid}/award`, { signature: "5".repeat(88) })).s, 400, "partial tx refused");
  txFor = [{ to: A, lamports: 40000000 }, { to: B, lamports: 22000000 }];
  const aw = await call(`/admin/games/${mid}/award`, { signature: "6".repeat(88) }); assert.equal(aw.s, 200, JSON.stringify(aw.j));
  d = await call("/admin/desk"); const row2 = d.j.games.find((x: any) => x.id === mid);
  assert.equal(row2.bucket, "recent"); assert.ok(row2.closedAt); assert.equal(row2.paidOut, "62000000");
  assert.ok(d.j.audit.some((a: any) => a.action === "award") && d.j.audit.some((a: any) => a.action === "custom_split"));
  assert.equal((await call(`/admin/games/${mid}/split`, { payouts: [{ wallet: A, lamports: "200000" }] })).s, 200, "leftover dust can still be split");
  // close with something due needs force
  assert.equal((await call(`/admin/games/${mid}/close`, {})).s, 409);
  assert.equal((await call(`/admin/games/${mid}/close`, { force: true, note: "dust" })).s, 200);
  // players + ban blocks paid entry
  const pl = await call("/admin/players?q=" + A.slice(0, 6)); assert.equal(pl.s, 200); assert.equal(pl.j.players[0].wallet, A); assert.equal(pl.j.players[0].games, 1);
  assert.equal((await call("/admin/players/ban", { subject: OWN, kind: "wallet" })).s, 400, "house wallet not bannable");
  assert.equal((await call("/admin/players/ban", { subject: B, kind: "wallet", reason: "test" })).s, 200);
  assert.throws(() => led.createIntent({ wallet: B, tableKey: KEY, size: 2, tier: "micro", currency: "SOL", ageConfirmed: true }), /cannot enter/);
  assert.equal((await call("/admin/players/ban", { subject: B, kind: "wallet", banned: false })).s, 200);
  assert.equal(games.isBanned(B), false);
  const pd = await call(`/admin/players/detail?wallet=${A}`); assert.equal(pd.s, 200); assert.equal(pd.j.games.length, 1); assert.equal(pd.j.games[0].won, "40200000");
  srv.close();
  console.log("B desk endpoints ok");
  // wallet-signed action proof
  const kp = generateKeyPairSync("ed25519");
  const pub = base58(Buffer.from(kp.publicKey.export({ format: "jwk" }).x!, "base64url"));
  const body = JSON.stringify({ note: "hi" });
  const msg = `SHOTCLOCK desk\naction:POST /admin/games/x/note\nbody:${createHash("sha256").update(body).digest("hex")}\nts:${Date.now()}`;
  const sig = base58(edSign(null, Buffer.from(msg), kp.privateKey));
  assert.equal(verifyActionProof(pub, "POST", "/admin/games/x/note", body, Buffer.from(msg).toString("base64"), sig).signed, true, "valid proof");
  assert.equal(verifyActionProof(pub, "POST", "/admin/games/y/note", body, Buffer.from(msg).toString("base64"), sig).signed, false, "path bound");
  assert.equal(verifyActionProof(pub, "POST", "/admin/games/x/note", "{}", Buffer.from(msg).toString("base64"), sig).signed, false, "body bound");
  assert.equal(verifyActionProof(B, "POST", "/admin/games/x/note", body, Buffer.from(msg).toString("base64"), sig).signed, false, "wallet bound");
  console.log("C action proof ok");
  console.log("ALL OK");
}
main().catch((e) => { console.error(e); process.exit(1); });
