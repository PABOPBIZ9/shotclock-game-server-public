// Local UI harness (not run in CI): a tournament server with test logins ("test:<id>") and simulated opponents.
// Needs socket.io-client: npm i --no-save socket.io-client@4 && npx tsx test/mtt-ui-harness.ts
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as client } from "socket.io-client";
import { makeHandler } from "../http";
import { MttDirector, MTT_RULES, bindMttSocket, launchDayDefs } from "../mtt";

delete process.env.DATABASE_URL;
const PORT = Number(process.env.PORT || 4197);
MTT_RULES.breakMs = Number(process.env.BREAK_MS || 15_000); MTT_RULES.finalBreakMs = Number(process.env.FINAL_BREAK_MS || 15_000);
const START = Date.now() + Number(process.env.START_IN_MS || 40_000);
const presence = new Map<string, number>();
let io!: Server;
const mtt = new MttDirector(launchDayDefs(START), { now: () => Date.now(), emit: (r, e, d) => io.to(r).emit(e, d), online: (p) => (presence.get(p) ?? 0) > 0, log: (m) => console.log(new Date().toISOString().slice(11, 19), m) });
mtt.ready = true;
const verifyUser = async (tok: string) => { if (!tok.startsWith("test:")) throw new Error("bad"); return { userId: tok.slice(5) }; };
const http = createServer(makeHandler({
  cfg: { enabled: false, adminKey: "", rakeBps: 1111 } as never, stats: () => ({}), originOk: () => true, verifyUser,
  mtt: { list: (w) => mtt.list(w), get: (id, w) => (mtt.get(id) ? mtt.summary(id, w) : null), register: (e, w, en, n) => mtt.register(e, { ...w, name: n || "P" }, en), unregister: (e, u) => mtt.unregister(e, u), checkPaidIntent: (k, t, w) => mtt.checkPaidIntent(k, t, w), admin: () => mtt.adminView() },
}));
io = new Server(http, { cors: { origin: true } });
io.on("connection", (s) => {
  const b = bindMttSocket(s, mtt, presence);
  s.on("hello", async (p: { authToken?: string }, ack: (x: unknown) => void) => { const u = await verifyUser(p.authToken || "").catch(() => null); b.setWho(u ? { userId: u.userId } : {}); ack?.({ ok: true }); });
});
setInterval(() => mtt.tick(), 100);
http.listen(PORT, async () => {
  console.log(`harness :${PORT}, start in ${Math.round((START - Date.now()) / 1000)}s`);
  const names = ["frankdegods", "iceman18", "bombpop", "moonshot", "rocketqueen", "galaxybrain", "clutchcity", "lightyear", "coolhand", "orbit", "nova", "zenith"];
  const n = Number(process.env.BOTS || 11);
  for (let i = 0; i < n; i++) {
    await mtt.register("launch-free", { userId: `bot${i}`, name: names[i % names.length] });
    const s = client(`http://127.0.0.1:${PORT}`, { transports: ["websocket"] });
    s.emit("hello", { authToken: `test:bot${i}` }, () => {});
    let last = "";
    s.on("mtt:match", (m: any) => {
      if (m.phase !== "question" || last === `${m.id}:${m.qIndex}`) return;
      last = `${m.id}:${m.qIndex}`;
      const right = Math.random() < 0.65;
      void right; setTimeout(() => s.emit("mtt:answer", Math.floor(Math.random() * 4)), 1500 + Math.random() * 6000);
    });
  }
});
