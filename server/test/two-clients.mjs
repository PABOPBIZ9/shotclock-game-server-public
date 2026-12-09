// Two signed-in simulated players against a local server started with test/register-fake-jose.mjs
// Start the server first:  DYNAMIC_ENVIRONMENT_ID=testenv PORT=4999 node --import ./test/register-fake-jose.mjs --import tsx index.ts
// Then:  SOCKET_IO_CLIENT=<path to socket.io-client/build/esm/index.js> node test/two-clients.mjs   (TEST ONLY: fake tokens, never use in production)
const { io } = await import(process.env.SOCKET_IO_CLIENT || "socket.io-client");
const URL = "http://127.0.0.1:4999";
const tok = (sub) => "test." + Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const live = async () => (await (await fetch(URL + "/live")).json());
function client(name, pid) {
  const s = io(URL, { transports: ["websocket"] }); const st = { s, queue: null, match: null };
  s.on("queue", (q) => { st.queue = q; }); s.on("match", (m) => { st.match = m; });
  return new Promise((res) => s.on("connect", () => s.emit("hello", { name, avatar: "🙂", playerId: pid, authToken: tok("user-" + name) }, (h) => { st.hello = h; res(st); })));
}
const ask = (st, ev, p) => new Promise((r) => st.s.emit(ev, p, r));
const A = await client("alice", "pa"), B = await client("bob", "pb");
console.log("signedIn:", A.hello.signedIn, B.hello.signedIn);
const bare = { format: "headsup", speed: "regular", size: 2, tier: "free" }; // lobby link / ?t=freeroll-hu with no deck
console.log("A queue:", JSON.stringify(await ask(A, "queue", bare)));
await wait(300);
let L = (await live()).queues; console.log("/live after A:", JSON.stringify(L.map((q) => ({ key: q.key, count: q.count, seats: q.seats, playing: q.playing }))));
console.log("A sees:", JSON.stringify(A.queue && { count: A.queue.count, need: A.queue.need, seats: A.queue.seats }));
const chatA = await ask(A, "chat:join", {}); console.log("A chat room:", chatA.room, "history", chatA.history.length, "canPost", chatA.canPost);
console.log("A leaves, B joins with an explicit default deck (same table, other client build)");
const key = L[0].key, deck = key.split(":")[2];
A.s.emit("leaveQueue"); await wait(200);
console.log("B queue:", JSON.stringify(await ask(B, "queue", { ...bare, deckId: deck })));
const chatB = await ask(B, "chat:join", {}); console.log("B chat room:", chatB.room, "(different waiting room)", chatB.room !== chatA.room);
console.log("A queue again (deckless):", JSON.stringify(await ask(A, "queue", bare)));
await wait(400);
console.log("A match:", A.match && A.match.id, "B match:", B.match && B.match.id, "same:", A.match && A.match.id === B.match.id);
console.log("players in match:", JSON.stringify(A.match.players.map((p) => p.name)));
L = (await live()).queues; console.log("/live in play:", JSON.stringify(L.map((q) => ({ key: q.key, count: q.count, playing: q.playing, matches: q.matches }))));
const chatA2 = await ask(A, "chat:join", {}); console.log("match chat room:", chatA2.room, "history", chatA2.history.length);
A.s.close(); B.s.close(); process.exit(0);
