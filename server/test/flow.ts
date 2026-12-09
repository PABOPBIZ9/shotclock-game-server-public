/** Table flow: registration counts, queue eviction, chat rooms, games in play. In-process, fake clock, no DB. Run: npx tsx test/flow.ts */
import assert from "node:assert/strict";
import { Lobby, type QueueInfo } from "../game";

let t = 1_000_000;
const closed: string[] = [];
const told = new Map<string, QueueInfo | null>();
const lob = new Lobby({ now: () => t, emitMatch: () => {}, emitQueue: (id: string, i: QueueInfo | null) => { told.set(id, i); }, roomClosed: (r: string) => { closed.push(r); } } as never);
const seat = (id: string) => ({ id, name: id, avatar: "🙂" });
const REQ = { format: "headsup", speed: "regular", deckId: "", size: 2, tier: "free" } as never;

// 1. a registered player shows up on the table row with their name, and the row key is the same with or without a named default deck
const k1 = lob.join(seat("alice"), REQ);
let row = lob.lobbyInfo().find((r) => r.key === k1)!;
assert.equal(row.count, 1); assert.deepEqual(row.seats.map((s) => s.name), ["alice"]); assert.equal(row.playing, 0);
assert.equal(told.get("alice")!.count, 1); assert.equal(told.get("alice")!.need, 2);
assert.equal(lob.join(seat("alice"), { ...(REQ as object), deckId: k1.split(":")[2] } as never), k1, "same table, same queue");
console.log("1 registered player listed ok", k1);

// 2. a connected waiting player is never dropped (this used to expire after 2 minutes while the page still said "waiting")
lob.setOnline("alice", true);
const room1 = lob.chatRoomFor("alice")!;
t += 10 * 60_000; lob.tick();
assert.equal(lob.lobbyInfo().find((r) => r.key === k1)!.count, 1, "connected player kept");
// an offline one is dropped 45s after their last socket closed
lob.setOnline("alice", false); t += 30_000; lob.tick();
assert.equal(lob.queues.get(k1)!.seats.length, 1, "seat held for a refresh");
assert.equal(lob.lobbyInfo().find((r) => r.key === k1)!.count, 0, "a held seat is not shown as a player");
t += 20_000; lob.tick();
assert.equal(lob.queues.get(k1), undefined, "ghost seat dropped");
assert.ok(closed.includes(room1), "emptied waiting room is closed");
console.log("2 eviction ok");

// 3. new waiting room = new chat room; the old one never comes back
lob.join(seat("carol"), REQ); const room2 = lob.chatRoomFor("carol")!;
assert.notEqual(room1, room2); assert.match(room2, /^q:headsup:/);
// 4. second player seats: both are in one queue, the game starts, row shows it in play (not an empty 0/2)
lob.setOnline("carol", true);
lob.setOnline("dave", true);
lob.join(seat("dave"), REQ);
const mroom = lob.chatRoomFor("carol")!;
assert.match(mroom, /^t:/); assert.equal(mroom, lob.chatRoomFor("dave"));
assert.ok(closed.includes(room2), "waiting room closed when the game starts");
row = lob.lobbyInfo().find((r) => r.key === k1)!;
assert.equal(row.count, 0); assert.equal(row.playing, 2); assert.equal(row.matches, 1);
console.log("3/4 chat rooms + in-play row ok", mroom);
// 5. next game on the same table: fresh room again
lob.setOnline("erin", true);
lob.join(seat("erin"), REQ);
assert.notEqual(lob.chatRoomFor("erin"), room2); assert.notEqual(lob.chatRoomFor("erin"), mroom);
const row2 = lob.lobbyInfo().find((r) => r.key === k1)!;
assert.equal(row2.count, 1); assert.equal(row2.playing, 2);
console.log("5 next game fresh room ok");

// 6. a seat held for a refresh (socket gone) never starts a game by itself; it completes the table when the player returns
lob.setOnline("erin", false); // erin closes the tab: her seat is held, not a live opponent
lob.setOnline("fay", true);
lob.join(seat("fay"), REQ);
assert.equal(lob.chatRoomFor("fay")!.startsWith("q:"), true, "fay waits, no game with a ghost");
assert.equal(lob.lobbyInfo().find((r) => r.key === k1)!.matches, 1, "still just the first game");
assert.equal(lob.lobbyInfo().find((r) => r.key === k1)!.count, 1, "only fay is shown");
lob.setOnline("erin", true); // erin refreshed in time
const back = lob.resume("erin");
assert.ok(back?.match, "returning player is seated into the game");
assert.equal(lob.chatRoomFor("fay"), lob.chatRoomFor("erin"));
console.log("6 ghost seat + resume ok");

// 7. a held seat gives way when the table is otherwise full
const T = { ...(REQ as object), speed: "turbo" } as never;
lob.setOnline("gus", true); lob.join(seat("gus"), T); lob.setOnline("gus", false); // gus closes the tab
lob.setOnline("hal", true); lob.join(seat("hal"), T);                              // hal waits: 1 here + 1 held = full on paper
lob.setOnline("ivy", true); lob.join(seat("ivy"), T);                              // ivy arrives: gus's held seat is released, game starts
assert.equal(lob.chatRoomFor("hal"), lob.chatRoomFor("ivy")); assert.ok(lob.chatRoomFor("hal")!.startsWith("t:"));
console.log("7 held seat gives way ok");
console.log("flow ok");
