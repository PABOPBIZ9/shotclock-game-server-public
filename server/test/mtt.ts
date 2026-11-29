/** Tournament simulation: full Launch Day runs with simulated players on a fake clock (no sockets, no network). */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { MttDirector, launchDayDefs, isSmallField, smallFieldPoints, SMALL_FIELD_MAX, mttPayoutTable, mttPlacesPaid, launchFreerollPlaces, launchFreerollTable, LAUNCH_FREEROLL_POOL, roundPlan, tableSizes, advanceCount, pidFor, MTT_RULES, bindMttSocket } from "../mtt";
import { PaidLedger, base58 } from "../paid/ledger";
import { prizePool } from "../../src/shared/config";

delete process.env.DATABASE_URL;
const T0 = Date.UTC(2026, 10, 29, 14, 30);
let now = T0 - 3_600_000;
const wallet = () => base58(randomBytes(32));
const TREAS = wallet(), FEE = wallet();
const cfg = { enabled: true, cluster: "mainnet-beta", rpcUrl: "x", rpcUrls: ["x"], treasury: TREAS, feeWallet: FEE, legacyTreasuries: [], usdcMint: "", solUsdRate: 0, rakeBps: 1111,
  adminKey: "k".repeat(32), dynamicEnvironmentId: "e", allowlist: [], blockedRegions: [], maxEntriesPerDay: 10, maxDailyUsd: 50, maxTier: "whale", fillTimeoutMs: 30 * 60_000, currencies: ["SOL"] } as never;
const chain = { verify: async (x: { amount: bigint; fee?: { lamports: bigint } }) => ({ ok: true, payer: payerOf.get(String((x as { reference?: string }).reference)), amount: x.amount }), findSignature: async () => null } as never;
const payerOf = new Map<string, string>();

function rig(onlineFn?: (pid: string) => boolean) {
  const ledger = new PaidLedger(cfg, chain, () => now);
  const emits: { room: string; ev: string; data: any }[] = [];
  const awards: { userId: string; key: string; base: number }[] = [];
  const online = new Set<string>();
  const d = new MttDirector(launchDayDefs(T0), {
    now: () => now, emit: (room, ev, data) => emits.push({ room, ev, data }), online: (pid) => (onlineFn ? onlineFn(pid) : online.has(pid)),
    award: async (userId, key, base) => { awards.push({ userId, key, base }); return base; },
  }, ledger);
  d.ready = true;
  return { ledger, d, emits, awards, online };
}

async function payEntry(r: ReturnType<typeof rig>, tier: string, w: string) {
  r.d.checkPaidIntent(`mtt:launch-${tier}`, tier, w);
  const { entry } = r.ledger.createIntent({ wallet: w, tableKey: `mtt:launch-${tier}`, size: 9, tier, currency: "SOL", ageConfirmed: true });
  payerOf.set(entry.reference, w);
  await r.ledger.confirm(entry.id, base58(randomBytes(64)));
  return entry;
}

/** Drive the clock; online players answer each question with their skill. */
function run(r: ReturnType<typeof rig>, eventId: string, skill: Map<string, number>, maxMs = 3 * 3_600_000) {
  const t = r.d.get(eventId)!;
  const end = now + maxMs;
  const plan = new Map<string, { at: number; choice: number }>();
  while (now < end && t.phase !== "finished" && t.phase !== "cancelled") {
    now += 250;
    if (t.phase === "round") {
      for (const m of t.round.tables) {
        if (m.phase !== "question") continue;
        for (const p of m.players) {
          if (!r.online.has(p.id) || p.eliminated || m.hasAnswered(p.id)) continue;
          const k = `${m.id}:${m.qIndex}:${p.id}`;
          if (!plan.has(k)) {
            const q = m.questions[m.qIndex];
            const right = Math.random() < (skill.get(p.id) ?? 0.6);
            plan.set(k, { at: now + 500 + Math.floor(Math.random() * 12_000), choice: right ? q.answerIndex : (q.answerIndex + 1) % 4 });
          }
          const a = plan.get(k)!;
          if (now >= a.at) r.d.answer([p.id], a.choice);
        }
      }
    }
    r.d.tick();
  }
  return t;
}

async function main() {
  // ---- structure helpers
  assert.deepEqual(roundPlan(100), [100, 34, 12, 6]);
  assert.deepEqual(roundPlan(9), [9]);
  assert.deepEqual(roundPlan(10), [10, 6]);
  assert.deepEqual(tableSizes(23), [8, 8, 7]);
  assert.equal(advanceCount(30), 10);
  for (const n of [2, 3, 4, 7, 11, 20, 40, 100, 500, 2000]) {
    const t = mttPayoutTable(n);
    assert.equal(t.length, mttPlacesPaid(n));
    assert.ok(Math.abs(t.reduce((a, b) => a + b, 0) - 1) < 1e-9, `sums to 1 (${n})`);
    for (let i = 1; i < t.length; i++) assert.ok(t[i] <= t[i - 1] + 1e-12, `non-increasing (${n})`);
    if (n >= 20) assert.ok(t[t.length - 1] * n * 0.8889 >= 1.49, `min-cash >= 1.5 buy-ins (${n})`);
  }
  console.log("structure ok", { places: [10, 20, 40, 100].map(mttPlacesPaid), first100: mttPayoutTable(100)[0].toFixed(3) });

  // ---- freeroll: 23 players (3 tables -> 8 -> final), 3 offline no-shows
  {
    now = T0 - 2 * 3_600_000;
    const r = rig();
    const skill = new Map<string, number>();
    for (let i = 0; i < 23; i++) {
      await r.d.register("launch-free", { userId: `user${i}`, name: `Player ${i}` });
      const pid = pidFor(`u:user${i}`);
      if (i >= 3) r.online.add(pid);
      skill.set(pid, 0.4 + (i % 10) / 20);
    }
    await assert.rejects(() => r.d.register("launch-micro", { userId: "user1", name: "x" }), /Pay the buy-in/);
    // cross-event: user0 already in the freeroll can't take a paid seat via its linked wallet later (checked on paid path below)
    assert.equal(r.d.summary("launch-free").registered, 23);
    assert.equal(r.awards.filter((a) => a.key === "mtt:reg:launch-free").length, 0); // registering alone earns nothing
    now = T0 - 1000; r.d.tick();
    assert.equal(r.d.get("launch-free")!.phase, "scheduled");
    await assert.rejects(() => (now = T0 + 1, r.d.tick(), r.d.register("launch-free", { userId: "late", name: "late" })), /closed/);
    assert.equal(r.d.get("launch-free")!.phase, "round");
    assert.equal(r.d.get("launch-free")!.round.tables.length, 3);
    const t = run(r, "launch-free", skill);
    assert.equal(t.phase, "finished");
    { const n = r.awards.filter((a) => a.key === "mtt:reg:launch-free").length; assert.ok(n > 0 && n <= 20, `participation points only for players who answered (${n})`); }
    const rounds = t.rounds.map((x) => x.field);
    assert.deepEqual(rounds, [23, 8]);
    const places = [...t.parts.values()].map((p) => p.place!).sort((a, b) => a - b);
    assert.equal(places.length, 23);
    assert.ok(places.every((p, i) => p >= 1 && p <= i + 1));
    const noShows = [0, 1, 2].map((i) => t.parts.get(pidFor(`u:user${i}`))!);
    assert.ok(noShows.every((p) => p.outRound === 1), "no-shows bust in round 1");
    const prizes = [...t.parts.values()].filter((p) => p.prizePts).sort((a, b) => a.place! - b.place!);
    assert.equal(prizes.length, launchFreerollPlaces(23));
    assert.equal(prizes[0].prizePts, launchFreerollTable(23)[0]);
    assert.equal(launchFreerollTable(23).reduce((a, b) => a + b, 0), LAUNCH_FREEROLL_POOL);
    assert.equal(launchFreerollPlaces(5), 5, "small Launch freeroll: everyone places");
    assert.ok(r.awards.some((a) => a.key === "mtt:prize:launch-free"));
    assert.ok(r.awards.some((a) => a.key === "mtt:ft:launch-free"));
    assert.ok(r.emits.some((e) => e.ev === "mtt:match"));
    const dur = (t.finishedAt! - T0) / 60_000;
    console.log("freeroll 23 ok", { rounds, minutes: dur.toFixed(1), winner: prizes[0].name, breaksMin: MTT_RULES.finalBreakMs / 60_000 });

  // ---- small-field freeroll (Rocket Hour style): 4 registered, 1 no-show -> every player who played places; Launch Day keeps the normal table
  {
    assert.equal(isSmallField({ paid: false, id: "rocket-free-x" }, 5), true);
    assert.equal(isSmallField({ paid: false, id: "rocket-free-x" }, SMALL_FIELD_MAX + 1), false);
    assert.equal(isSmallField({ paid: false, id: "launch-free" }, 3), false);
    assert.equal(isSmallField({ paid: true, id: "nightly-mini-x" }, 3), false);
    now = T0 - 2 * 3_600_000;
    const r = rig();
    const def = { id: "rocket-free-test", name: "Rocket Hour Freeroll · Unlimited", short: "Rocket Hour", series: "Rocket Hour", tier: "free" as const, tierLabel: "Freeroll", entrySol: 0, paid: false, startAt: T0, minPlayers: 2, maxPlayers: 2000 };
    const { Tournament } = await import("../mtt");
    r.d.events.set(def.id, new Tournament(def)); r.d.freeRegs.set(def.id, new Map());
    const skill = new Map<string, number>();
    for (let i = 0; i < 4; i++) {
      await r.d.register(def.id, { userId: `sf${i}`, name: `SF ${i}` });
      const pid = pidFor(`u:sf${i}`);
      if (i > 0) r.online.add(pid);
      skill.set(pid, 0.5 + i / 10);
    }
    const s0 = r.d.summary(def.id) as { smallField?: { active: boolean }; placesPaid: number; freerollPrizes?: number[] };
    assert.equal(s0.smallField?.active, true);
    assert.equal(s0.placesPaid, 4);
    assert.deepEqual(s0.freerollPrizes, [5000, 3000, 2000, 1188]);
    now = T0 + 1; r.d.tick();
    const t = run(r, def.id, skill);
    assert.equal(t.phase, "finished");
    const parts = [...t.parts.values()];
    const noShow = t.parts.get(pidFor("u:sf0"))!;
    assert.ok(!noShow.prizePts, "no-show gets nothing");
    const played = parts.filter((p) => p !== noShow);
    assert.ok(played.every((p) => p.prizePts === smallFieldPoints(p.place!)), "everyone who played places");
    console.log("small-field freeroll ok", played.map((p) => [p.place, p.prizePts]));
  }
  }

  // ---- paid micro: 40 players -> settle payouts; whale: 2 players -> cancel + refunds
  {
    now = T0 - 2 * 3_600_000;
    const r = rig();
    const skill = new Map<string, number>();
    const ws: string[] = [];
    for (let i = 0; i < 40; i++) {
      const w = wallet(); ws.push(w);
      const e = await payEntry(r, "micro", w);
      if (i % 2 === 0) await r.d.register("launch-micro", { userId: `pu${i}`, wallet: w, name: `Paid ${i}` }, e.id);
      const pid = pidFor(i % 2 === 0 ? `u:pu${i}` : `w:${w}`);
      r.online.add(pid); skill.set(pid, 0.5 + (i % 7) / 14);
    }
    // same wallet can't enter a second Launch Day event (they run together) or the same one twice
    assert.throws(() => r.d.checkPaidIntent("mtt:launch-low", "low", ws[0]), /already (in|registered for)/);
    assert.throws(() => r.ledger.createIntent({ wallet: ws[0], tableKey: "mtt:launch-micro", size: 9, tier: "micro", currency: "SOL", ageConfirmed: true }), /Already entered/);
    assert.throws(() => r.d.checkPaidIntent("mtt:launch-micro", "low", wallet()), /Wrong buy-in/);
    // freeroll registrant whose paid entry is linked can't double up
    await r.d.register("launch-free", { userId: "solo", name: "Solo" });
    await assert.rejects(() => r.d.register("launch-free", { userId: "pu0", wallet: ws[0], name: "x" }), /already (in|registered for)/);
    // tournament entries are never auto-refunded by the 30-min unfilled-table sweep
    now += 60 * 60_000; assert.equal(r.ledger.refundUnfilled().length, 0);
    const w2 = [wallet(), wallet()];
    for (const w of w2) await payEntry(r, "whale", w);
    now = T0; r.d.tick();
    assert.equal(r.d.get("launch-whale")!.phase, "cancelled");
    const refunds = r.ledger.queue().filter((p) => p.kind === "refund" && p.matchId === "mtt:launch-whale");
    assert.equal(refunds.length, 2);
    assert.ok(refunds.every((p) => p.amount === "3500000000"), "full refunds");
    assert.equal(r.d.get("launch-free")!.phase, "cancelled", "1 freeroll player < min 2");
    const t = run(r, "launch-micro", skill);
    assert.equal(t.phase, "finished");
    const prizes = r.ledger.queue().filter((p) => p.kind === "prize" && p.matchId === "mtt:launch-micro");
    assert.equal(prizes.length, mttPlacesPaid(40));
    const total = prizes.reduce((a, p) => a + BigInt(p.amount), 0n);
    const net = BigInt(Math.round(prizePool(40, 0.035, 1111).net * 1e9));
    assert.ok(total <= net && net - total < 10_000n, `payouts ${total} vs net ${net}`);
    assert.ok([...r.ledger.entries.values()].filter((e) => e.tableKey === "mtt:launch-micro").every((e) => e.status === "settled"));
    // idempotent settle
    assert.equal(r.ledger.settleTournament("launch-micro", []).length, prizes.length);
    const admin = r.d.adminView().find((x) => x.id === "launch-micro")!;
    assert.equal(admin.registrants.length, 40);
    const first = prizes.find((p) => p.place === 1)!;
    console.log("paid micro 40 ok", { rounds: t.rounds.map((x) => x.field), paid: prizes.length, first: Number(first.amount) / 1e9, net: Number(net) / 1e9, minutes: ((t.finishedAt! - T0) / 60_000).toFixed(1) });
  }

  // ---- big freeroll: 150 players, everyone online
  {
    const r = rig(); now = T0 - 60_000;
    const skill = new Map<string, number>();
    for (let i = 0; i < 150; i++) { await r.d.register("launch-free", { userId: `b${i}`, name: `B${i}` }); const pid = pidFor(`u:b${i}`); r.online.add(pid); skill.set(pid, Math.random()); }
    now = T0; r.d.tick();
    const t = run(r, "launch-free", skill);
    assert.equal(t.phase, "finished");
    console.log("freeroll 150 ok", { rounds: t.rounds.map((x) => `${x.field}/${x.tables.length}t`), minutes: ((t.finishedAt! - T0) / 60_000).toFixed(1) });
  }

  // ---- restart mid-event: seated paid entries are refunded, never stuck
  {
    const r = rig(); now = T0 - 60_000;
    for (let i = 0; i < 3; i++) await payEntry(r, "low", wallet());
    now = T0; r.d.tick();
    assert.equal(r.d.get("launch-low")!.phase, "round");
    const d2 = new MttDirector(launchDayDefs(T0), { now: () => now + 120_000, emit: () => {}, online: () => false }, r.ledger);
    await d2.hydrate();
    assert.equal(d2.get("launch-low")!.phase, "cancelled");
    assert.equal(r.ledger.queue().filter((p) => p.kind === "refund").length, 3);
    console.log("restart recovery ok");
  }

  // ---- socket wiring: presence + answer routing
  {
    const presence = new Map<string, number>();
    const r = rig((pid) => (presence.get(pid) ?? 0) > 0); now = T0 - 60_000;
    await r.d.register("launch-free", { userId: "s1", name: "S1" });
    await r.d.register("launch-free", { userId: "s2", name: "S2" });
    const handlers: Record<string, (...a: any[]) => void> = {};
    const rooms = new Set<string>();
    const sock = { join: (x: string) => rooms.add(x), leave: (x: string) => rooms.delete(x), on: (ev: string, fn: (...a: any[]) => void) => { handlers[ev] = fn; } };
    const b = bindMttSocket(sock, r.d, presence);
    b.setWho({ userId: "s1" });
    assert.ok(rooms.has(pidFor("u:s1")));
    let w: any; handlers["mtt:watch"]({ eventId: "launch-free" }, (x: unknown) => (w = x));
    assert.equal(w.ok, true); assert.equal(w.you.registered, true);
    now = T0; r.d.tick();
    const m = r.d.get("launch-free")!.round.tables[0];
    assert.equal(m.players.find((p) => p.id === pidFor("u:s1"))!.connected, true);
    assert.equal(m.players.find((p) => p.id === pidFor("u:s2"))!.connected, false);
    let a: any; handlers["mtt:answer"](m.questions[0].answerIndex, (x: unknown) => (a = x));
    assert.equal(a.ok, true);
    handlers["disconnect"]();
    assert.equal(presence.size, 0);
    console.log("socket wiring ok");
  }
  console.log("ALL MTT TESTS PASSED");
}
main().catch((e) => { console.error(e); process.exit(1); });
