// Needs socket.io-client (not a server dependency): npm i --no-save socket.io-client@4 && npx tsx test/mtt-e2e.ts
/** End-to-end over real HTTP + Socket.IO: register via /mtt/register, players connect, answer, tournament finishes. Short breaks for speed. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as client, type Socket } from "socket.io-client";
import { makeHandler } from "../http";
import { MttDirector, MTT_RULES, bindMttSocket, launchDayDefs } from "../mtt";

delete process.env.DATABASE_URL;
MTT_RULES.breakMs = 4_000; MTT_RULES.finalBreakMs = 5_000;
const START = Date.now() + 6_000;
const presence = new Map<string, number>();
const owners = new Map<string, string>();
let io!: Server;
const mtt = new MttDirector(launchDayDefs(START), { now: () => Date.now(), emit: (r, e, d) => io.to(r).emit(e, d), online: (p) => (presence.get(p) ?? 0) > 0, log: (m) => console.log("  ·", m) });
mtt.ready = true;
const verifyUser = async (tok: string) => { if (!tok.startsWith("test:")) throw new Error("bad"); return { userId: tok.slice(5) }; };
const http = createServer(makeHandler({
  cfg: { enabled: false, adminKey: "", rakeBps: 1111 } as never, stats: () => ({}), originOk: () => true, verifyUser,
  claimPlayerId: (pid, uid) => { const o = owners.get(pid); if (o && o !== uid) return false; owners.set(pid, uid); return true; },
  events: { list: () => [], get: () => null, register: (b) => ({ ok: true, ...b }), unregister: () => true },
  mtt: { list: (w) => mtt.list(w), get: (id, w) => (mtt.get(id) ? mtt.summary(id, w) : null), register: (e, w, en, n) => mtt.register(e, { ...w, name: n || "P" }, en), unregister: (e, u) => mtt.unregister(e, u), checkPaidIntent: (k, t, w) => mtt.checkPaidIntent(k, t, w), admin: () => mtt.adminView() },
}));
io = new Server(http);
io.on("connection", (s) => {
  const b = bindMttSocket(s, mtt, presence);
  s.on("hello", async (p: { authToken?: string }, ack: (x: unknown) => void) => { const u = await verifyUser(p.authToken || "").catch(() => null); b.setWho(u ? { userId: u.userId } : {}); ack({ ok: true }); });
});
const tick = setInterval(() => mtt.tick(), 100);

async function main() {
  await new Promise<void>((r) => http.listen(4199, r));
  const base = "http://127.0.0.1:4199";
  const list = await (await fetch(base + "/mtt")).json() as { events: { id: string; registered: number; startAt: number }[] };
  assert.equal(list.events.length, 7);
  assert.ok(list.events.every((e) => e.startAt === START));
  const unauth = await fetch(base + "/mtt/register", { method: "POST", body: JSON.stringify({ eventId: "launch-free" }) });
  assert.equal(unauth.status, 401);
  const paidNoEntry = await fetch(base + "/mtt/register", { method: "POST", headers: { authorization: "Bearer test:zz" }, body: JSON.stringify({ eventId: "launch-mid" }) });
  assert.equal(paidNoEntry.status, 400);
  // /events/register: sign-in required and bound to the account that owns the player id
  const post = (path: string, b: unknown, tok?: string) => fetch(base + path, { method: "POST", headers: tok ? { authorization: `Bearer ${tok}` } : {}, body: JSON.stringify(b) });
  assert.equal((await post("/events/register", { eventId: "pops-open", playerId: "victim1" })).status, 401);
  assert.equal((await post("/events/register", { eventId: "pops-open", playerId: "victim1" }, "test:alice")).status, 200);
  assert.equal((await post("/events/register", { eventId: "pops-open", playerId: "victim1" }, "test:mallory")).status, 403);
  assert.equal((await post("/events/unregister", { eventId: "pops-open", playerId: "victim1" }, "test:mallory")).status, 403);
  assert.equal((await post("/events/unregister", { eventId: "pops-open", playerId: "victim1" })).status, 401);
  const own = await (await post("/events/register", { eventId: "pops-open" }, "test:bob")).json() as { playerId: string };
  assert.match(own.playerId, /^u[0-9a-f]{20}$/);
  console.log("events auth ok");
  const N = 12;
  const socks: Socket[] = [];
  let finished = 0, questions = 0, breaks = 0;
  for (let i = 0; i < N; i++) {
    const r = await fetch(base + "/mtt/register", { method: "POST", headers: { authorization: `Bearer test:e2e${i}` }, body: JSON.stringify({ eventId: "launch-free", name: `Sim${i}` }) });
    assert.equal(r.status, 200, await r.clone().text());
    const s = client(base, { transports: ["websocket"] });
    socks.push(s);
    await new Promise((res) => s.emit("hello", { authToken: `test:e2e${i}` }, res));
    const w = await new Promise<any>((res) => s.emit("mtt:watch", { eventId: "launch-free" }, res));
    assert.equal(w.you.registered, true);
    let lastQ = "";
    s.on("mtt:match", (m: any) => {
      if (m.phase === "question" && lastQ !== `${m.id}:${m.qIndex}`) {
        lastQ = `${m.id}:${m.qIndex}`; questions++;
        setTimeout(() => s.emit("mtt:answer", Math.floor(Math.random() * 4)), 50 + Math.random() * 400);
      }
    });
    s.on("mtt:state", (st: any) => { if (st.phase === "break") breaks++; if (st.phase === "finished") finished++; });
  }
  const one = await (await fetch(base + "/mtt/launch-free", { headers: { authorization: "Bearer test:e2e0" } })).json() as any;
  assert.equal(one.registered, N); assert.equal(one.you.registered, true); assert.equal(one.players.length, N);
  assert.ok(!JSON.stringify(one).includes("e2e0\""), "no user ids in public view");
  const t0 = Date.now();
  while (mtt.get("launch-free")!.phase !== "finished" && Date.now() - t0 < 180_000) await new Promise((r) => setTimeout(r, 250));
  const t = mtt.get("launch-free")!;
  assert.equal(t.phase, "finished");
  const res = await (await fetch(base + "/mtt/launch-free")).json() as any;
  console.log("e2e finished", { rounds: t.rounds.map((r) => `${r.field}/${r.tables.length}t`), seconds: Math.round((Date.now() - START) / 1000), questionsSeen: questions, top3: res.results.slice(0, 3), finishedEventsReceived: finished, breakStates: breaks > 0 });
  assert.equal(res.results.length, N);
  assert.ok(finished >= N, "every socket got the finished state");
  // paid tiers had nobody: cancelled
  assert.equal(mtt.get("launch-whale")!.phase, "cancelled");
  socks.forEach((s) => s.close());
  clearInterval(tick); io.close(); http.close();
  console.log("E2E OK");
}
main().catch((e) => { console.error(e); process.exit(1); });
