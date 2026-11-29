/** Recurring Unlimited tournaments: schedule + a full simulated Rocket Hour run (no sockets, fake clock). */
import assert from "node:assert/strict";
import { MttDirector, pidFor } from "../mtt";
import { rollSeries, seriesDefs } from "../series";

delete process.env.DATABASE_URL;
let now = Date.UTC(2026, 11, 2, 10, 17);
const defs = seriesDefs(now);
const rockets = defs.filter((d) => d.id.startsWith("rocket-")), nightly = defs.filter((d) => d.id.startsWith("nightly-"));
assert.ok(rockets.length >= 9 && rockets.every((d) => new Date(d.startAt).getUTCHours() % 3 === 0 && !d.paid));
assert.equal(nightly.length % 7, 0); assert.ok(nightly.length >= 7);
assert.ok(nightly.some((d) => d.tier === "whale" && d.paid && d.entrySol === 3.5 && d.minPlayers === 3));
assert.equal(new Set(defs.map((d) => d.id)).size, defs.length, "unique ids");
assert.ok(!seriesDefs(Date.UTC(2026, 10, 29, 12)).some((d) => Math.abs(d.startAt - Date.UTC(2026, 10, 29, 14, 30)) < 3_600_000), "Launch Day hour is left alone");
console.log("schedule ok", rockets.length, "rocket,", nightly.length, "nightly");

const online = new Set<string>();
const d = new MttDirector([], { now: () => now, emit: () => {}, online: (p) => online.has(p), award: async (_u, _k, b) => b });
d.ready = true;
rollSeries(d, now);
const ev = [...d.events.values()].filter((t) => t.def.id.startsWith("rocket-")).sort((a, b) => a.def.startAt - b.def.startAt)[0];
assert.ok(ev && ev.def.startAt > now);
(async () => {
  for (let i = 0; i < 40; i++) { await d.register(ev.def.id, { userId: `s${i}`, name: `Sim${i}` }); online.add(pidFor(`u:s${i}`)); }
  assert.equal(d.summary(ev.def.id).registered, 40);
  now = ev.def.startAt - 1000;
  const t = d.get(ev.def.id)!;
  while (now < ev.def.startAt + 3 * 3_600_000 && t.phase !== "finished" && t.phase !== "cancelled") {
    now += 250;
    if (t.phase === "round") for (const m of t.round.tables) if (m.phase === "question") for (const p of m.players)
      if (!p.eliminated && !m.hasAnswered(p.id) && Math.random() < 0.08) d.answer([p.id], Math.random() < 0.6 ? m.questions[m.qIndex].answerIndex : 0);
    d.tick();
  }
  assert.equal(t.phase, "finished");
  const s = d.summary(ev.def.id);
  console.log("rocket hour ran:", s.plan, "rounds", s.round, "winner", s.results?.[0]);
  // old finished instances are dropped, future ones keep coming
  now += 7 * 3_600_000; rollSeries(d, now);
  assert.ok(!d.events.has(ev.def.id), "pruned");
  assert.ok([...d.events.values()].some((x) => x.def.startAt > now));
  console.log("roll ok", d.events.size, "events open");
})().catch((e) => { console.error(e); process.exit(1); });
