/** Table chat / presence unit tests (no sockets, no database). Run: npx tsx test/social.ts */
import assert from "node:assert/strict";
import { Social, cleanChat, presenceFor } from "../social";

assert.equal(cleanChat("gg wp").ok, true);
assert.deepEqual(cleanChat("  hi   there "), { ok: true, text: "hi there" });
assert.equal(cleanChat("").ok, false);
assert.equal(cleanChat("x".repeat(281)).ok, false);
assert.equal(cleanChat("x".repeat(280)).ok, true);
assert.equal((cleanChat("what the fuck") as { text: string }).text, "what the ****");
assert.equal((cleanChat("sh1t happens") as { text: string }).text, "**** happens");
assert.equal(cleanChat("you f4ggot").ok, false, "slur blocked");
assert.equal((cleanChat("claim at https://evil.xyz/airdrop now") as { text: string }).text, "claim at [link] now");
assert.equal((cleanChat("go to freesol.io") as { text: string }).text, "go to [link]");
assert.equal((cleanChat("Scunthorpe classic") as { text: string }).text.includes("Scunthorpe"), true, "no Scunthorpe problem for short words");
console.log("filter ok");

let t = 1_000_000;
const sent: [string, string, unknown][] = [];
const s = new Social({ now: () => t, emit: (r, e, d) => sent.push([r, e, d]), nameFor: async (u) => (u === "noname" ? null : "user_" + u) });
(async () => {
  assert.deepEqual(await s.post("t:1", undefined, "hi"), { ok: false, error: "Log in to chat" });
  assert.equal((await s.post("t:1", "noname", "hi")).ok, false, "needs username");
  assert.equal((await s.post("t:1", "a", "hi")).ok, true);
  assert.equal((await s.post("t:1", "a", "again")).ok, false, "gap");
  for (let i = 0; i < 5; i++) { t += 1300; assert.equal((await s.post("t:1", "a", "m" + i)).ok, true); }
  t += 1300; assert.equal((await s.post("t:1", "a", "spam")).ok, false, "6 per 15s");
  t += 16_000; assert.equal((await s.post("t:1", "a", "back")).ok, true);
  assert.equal(sent.filter((x) => x[1] === "chat:msg").length, 7);
  // reports: 3 distinct reporters hide the author for an hour
  const id = s.recent("t:1")[0].id;
  assert.equal((await s.report("t:1", id, "a")).ok, false, "self report");
  await s.report("t:1", id, "b"); await s.report("t:1", id, "b"); await s.report("t:1", id, "c");
  assert.equal(s.recent("t:1").length, 7, "2 distinct reporters: still visible");
  await s.report("t:1", id, "d");
  assert.equal(s.recent("t:1").length, 0, "hidden after 3");
  assert.ok(sent.some((x) => x[1] === "chat:hide"));
  t += 2000; const before = sent.length; const r = await s.post("t:1", "a", "still here?");
  assert.equal(r.ok, true); assert.equal(sent.length, before, "shadow-hidden author not broadcast");
  t += 61 * 60_000; assert.equal((await s.post("t:1", "a", "ok now")).ok, true); assert.equal(sent.length, before + 1);
  console.log("chat ok");
  const users = new Map([["p1", "u1"], ["p2", "u2"], ["p3", "u3"]]);
  const lobby = {
    playerMatch: new Map([["p1", "m1"]]),
    matches: new Map([["m1", { format: "sng", players: [{ id: "p1" }, { id: "x" }, { id: "y" }] }]]),
    matchTier: new Map([["m1", "micro"]]),
    queues: new Map([["k", { key: "k", req: { format: "headsup", size: 2, tier: "free", speed: "regular" }, seats: [{ id: "p2" }] }]]),
  };
  assert.deepEqual(presenceFor(["u1", "u2", "u3", "nobody"], users, lobby), {
    u1: { state: "playing", format: "sng", tier: "micro", size: 3 },
    u2: { state: "waiting", format: "headsup", tier: "free", size: 2 },
  });
  console.log("presence ok");
})().catch((e) => { console.error(e); process.exit(1); });
