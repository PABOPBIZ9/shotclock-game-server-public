/**
 * Question variety simulation. Needs the question bank: QBANK_KEY (base64) with the committed encrypted bank,
 * or QBANK_FILE pointing at the plaintext JSON.   Run: QBANK_KEY=... npx tsx test/questions.ts
 * Shows: different question sets per match, identical questions and order for every player in a match,
 * fresh questions for a returning player, balanced Mixed draws, 13 questions per game, and no early answer leak.
 */
import assert from "node:assert/strict";
import { Lobby } from "../game";
import { SeenStore } from "../seen";
import { bankStatus, loadQuestionBank, publicDecks } from "../qbank";
import { DECKS, getDeck, playableDeckIds, defaultDeckId } from "../../src/shared/decks";
import { QUESTIONS_PER_GAME, Match, type MatchSnapshot } from "../../src/shared/match";
import { buildQuestions } from "../../src/shared/quiz";

const st = loadQuestionBank();
if (!st.loaded) { console.log("SKIPPED: question bank not available (set QBANK_KEY or QBANK_FILE)", st.error); process.exit(0); }
const NEW = ["general-knowledge", "crypto-solana", "sports-trivia", "pop-culture-music", "geography-flags", "science-nature"];

// A. decks and pools
console.log("A decks:", JSON.stringify(st.decks), "mixed total", st.total, "default", defaultDeckId());
for (const id of NEW) assert.ok((st.decks[id] ?? 0) >= 100, `${id} has at least 100 questions`);
assert.ok(st.decks["bomb-pops"] > DECKS.find((d) => d.id === "bomb-pops")!.cards.length * 3, "Bomb Pops pool is much bigger than the old 36 cards");
assert.equal(defaultDeckId(), "mixed");
assert.deepEqual(playableDeckIds().slice(0, 2), ["mixed", "bomb-pops"]);
for (const id of playableDeckIds()) {
  const d = getDeck(id)!;
  const ids = new Set<string>();
  for (const p of d.pool!) {
    assert.equal(new Set([p.a, ...p.w]).size, 4, `${id}: four distinct options: ${p.q}`);
    assert.ok(!ids.has(p.id), "unique ids"); ids.add(p.id);
  }
}
console.log("A ok: every question has 4 distinct options, ids unique");

// B. 13 questions per game, whatever the table
{
  const mk = (format: "headsup" | "sng", n: number) => { const m = new Match({ id: "t", format, speed: "regular", deck: getDeck("mixed")!, seed: 7, maxPlayers: n }); for (let i = 0; i < n; i++) m.addPlayer({ id: "p" + i, name: "P" + i, avatar: "x" }); m.start(0); return m; };
  assert.equal(QUESTIONS_PER_GAME, 13);
  assert.equal(mk("headsup", 2).regulationTotal, 13);
  assert.equal(mk("sng", 6).regulationTotal, 13);
  assert.equal(mk("sng", 9).regulationTotal, 13);
  assert.equal(mk("sng", 18).regulationTotal, 13);
  assert.equal(mk("sng", 90).regulationTotal, 13);
  assert.equal(mk("sng", 180).regulationTotal, 13);
  console.log("B ok: heads-up, 6-max, 9-max, 18, 90, 180 tables are all 13 questions");
}

// C. Simulate matches through the real lobby.
let now = 1_000_000;
const seen = new SeenStore("");
type Rec = { id: string; deck: string; qids: string[]; prompts: string[]; choices: string[][]; answers: number[]; players: string[]; perPlayer: Map<string, MatchSnapshot[]> };
const recs = new Map<string, Rec>();
const leaks: string[] = [];
const snaps: MatchSnapshot[] = [];
const lobby = new Lobby({
  now: () => now,
  emitMatch: (ids, snap) => {
    snaps.push(snap);
    const r = recs.get(snap.id) ?? { id: snap.id, deck: snap.deckId, qids: [], prompts: [], choices: [], answers: [], players: ids.slice(), perPlayer: new Map() };
    recs.set(snap.id, r);
    for (const p of ids) r.perPlayer.set(p, [...(r.perPlayer.get(p) ?? []), snap]);
    // Leak check on the exact payload that goes on the wire.
    const wire = JSON.stringify(snap);
    if (snap.phase === "question" || snap.phase === "waiting") {
      if (/answerIndex/.test(wire)) leaks.push(`${snap.id} q${snap.qIndex}: answerIndex present in ${snap.phase}`);
      if (snap.question && Object.keys(snap.question).sort().join() !== "cardId,choices,id,prompt") leaks.push(`unexpected question keys ${Object.keys(snap.question)}`);
    }
    if (snap.question && snap.phase === "question" && !r.qids[snap.qIndex]) {
      r.qids[snap.qIndex] = snap.question.cardId; r.prompts[snap.qIndex] = snap.question.prompt; r.choices[snap.qIndex] = snap.question.choices;
    }
    if (snap.question && (snap.phase === "reveal") && snap.question.answerIndex !== undefined) r.answers[snap.qIndex] = snap.question.answerIndex;
  },
  emitQueue: () => {},
  avoid: (ids) => seen.avoidFor(ids),
  onStarted: (m, ids) => seen.record(ids, m.questions.slice(0, m.regulationTotal).map((q) => q.cardId)),
});

function play(deckId: string, a: string, b: string, tier = "free") {
  lobby.join({ id: a, name: a, avatar: "x" }, { format: "headsup", speed: "turbo", deckId, size: 2, tier });
  lobby.join({ id: b, name: b, avatar: "x" }, { format: "headsup", speed: "turbo", deckId, size: 2, tier });
  const m = [...lobby.matches.values()].at(-1)!;
  while (m.phase !== "finished") {
    // Both players answer the right choice after reading the REVEALED answer only from the server-side match (the test plays as a perfect bot); leak checks above use the wire snapshots.
    // First player always right; second player misses the first question so the game never ties into sudden death.
    if (m.phase === "question") m.players.forEach((p, i) => lobby.answer(p.id, (m.questions[m.qIndex].answerIndex + (i === 1 && m.qIndex === 0 ? 1 : 0)) % 4));
    now += 1000; lobby.tick();
  }
  return recs.get(m.id)!;
}

// C1. 12 matches on Mixed with the same player A and a different opponent each time.
const mixed: Rec[] = [];
for (let i = 0; i < 12; i++) mixed.push(play("mixed", "playerA", "opp" + i));
for (const r of mixed) assert.equal(r.qids.length, 13, "13 questions asked");
const sets = mixed.map((r) => new Set(r.qids));
const uniq = new Set(mixed.map((r) => r.qids.join(",")));
assert.equal(uniq.size, 12, "every match has a different question set");
let overlapMax = 0; const overlaps: number[] = [];
for (let i = 1; i < sets.length; i++) { let o = 0; for (const q of sets[i]) if (sets[i - 1].has(q)) o++; overlaps.push(o); overlapMax = Math.max(overlapMax, o); }
const allSeen = new Map<string, number>(); for (const r of mixed) for (const q of r.qids) allSeen.set(q, (allSeen.get(q) ?? 0) + 1);
const repeats = [...allSeen.values()].filter((n) => n > 1).length;
console.log(`C1 ok: 12 Mixed matches for one player: ${allSeen.size} distinct questions of ${12 * 13} asked, repeats ${repeats}, overlap with previous match per game = [${overlaps.join(",")}]`);
assert.equal(repeats, 0, "a returning player sees no repeated question across 12 consecutive Mixed games while the pool is large");

// C2. Mixed is balanced across topics.
const catOf = (qid: string) => qid.split("-")[0] === "bomb" ? "bomb-pops" : (qid.replace(/-[0-9a-f]{8}$/, ""));
const cats = (r: Rec) => new Set(r.qids.map(catOf));
const minCats = Math.min(...mixed.map((r) => cats(r).size));
console.log(`C2 ok: each Mixed game drew from ${minCats}+ of 7 topics (e.g. ${[...cats(mixed[0])].join(", ")})`);
assert.ok(minCats >= 6);

// C3. Same questions, same order for every player in a match.
for (const r of mixed) {
  const [p1, p2] = [...r.perPlayer.keys()];
  const seq = (p: string) => r.perPlayer.get(p)!.filter((s) => s.phase === "question").map((s) => `${s.question!.cardId}:${s.question!.choices.join("|")}`);
  assert.deepEqual(seq(p1), seq(p2), "both players receive identical questions, choices and order");
}
// ...and a rebuilt match with the same seed/avoid is identical, a different seed is not.
{
  const deck = getDeck("mixed")!;
  const a = buildQuestions(deck, 13, 12345), b = buildQuestions(deck, 13, 12345), c = buildQuestions(deck, 13, 54321);
  assert.deepEqual(a, b); assert.notDeepEqual(a.map((q) => q.cardId), c.map((q) => q.cardId));
}
console.log("C3 ok: both players got identical questions, answer order and sequence in all 12 matches; same seed reproduces, new seed differs");

// C4. Every deck, one-off matches: different sets each time, correct answers revealed only after the question.
const perDeck: Record<string, number> = {};
for (const id of playableDeckIds()) {
  const rs: Rec[] = [];
  for (let i = 0; i < 4; i++) rs.push(play(id, "u" + id + "a" + i, "u" + id + "b" + i));
  assert.equal(new Set(rs.map((r) => r.qids.join(","))).size, 4, `${id}: 4 matches, 4 different sets`);
  for (const r of rs) {
    assert.equal(r.qids.length, 13); assert.ok(r.qids.every((q) => !!getDeck(id)!.pool!.find((p) => p.id === q)), "questions come from the deck");
    assert.equal(r.answers.filter((x) => x !== undefined).length, 13, "answers revealed after every question");
  }
  perDeck[id] = rs.reduce((n, r) => n + r.qids.length, 0);
}
console.log("C4 ok: decks", Object.keys(perDeck).join(", "));

// C5. Answer positions are shuffled evenly.
{
  const pos = [0, 0, 0, 0]; let n = 0;
  for (const r of [...recs.values()]) for (let i = 0; i < r.answers.length; i++) if (r.answers[i] !== undefined) { pos[r.answers[i]]++; n++; }
  console.log(`C5 correct-answer position over ${n} questions: A ${pos[0]} B ${pos[1]} C ${pos[2]} D ${pos[3]}`);
  for (const c of pos) assert.ok(c / n > 0.18 && c / n < 0.32, "positions are roughly uniform");
}

// D. No early leak anywhere on the wire.
assert.deepEqual(leaks, [], "no answerIndex before reveal");
const pre = snaps.filter((s) => s.phase === "question" || s.phase === "waiting");
assert.ok(pre.length > 100);
// the lobby listing and public deck list carry no questions or answers
const pubDecks = JSON.stringify(publicDecks(playableDeckIds(), getDeck));
assert.ok(!/answerIndex|"a":|"w":|"pool"/.test(pubDecks), "deck list has no questions or answers");
lobby.join({ id: "x1", name: "x1", avatar: "x" }, { format: "headsup", speed: "turbo", deckId: "geography-flags", size: 2, tier: "free" });
const info = JSON.stringify(lobby.lobbyInfo());
lobby.leaveQueue("x1");
assert.ok(/Geography & Flags/.test(info) && !/answerIndex|prompt|choices/.test(info));
console.log(`D ok: ${pre.length} question-phase snapshots checked; none contain answerIndex; question objects only have id/cardId/prompt/choices; deck list and lobby info carry no answers`);

// E. Recency for a pair: two regulars who keep playing each other still get fresh questions first.
const aa: Rec[] = [];
for (let i = 0; i < 8; i++) aa.push(play("crypto-solana", "regA", "regB"));
const asked = aa.map((r) => r.qids);
const dupInWindow = asked.slice(1).filter((q, i) => q.some((x) => asked[i].includes(x))).length;
console.log(`E ok: two regulars, 8 Crypto & Solana games in a row (pool ${st.decks["crypto-solana"]}): ${new Set(asked.flat()).size} distinct of ${8 * 13}, games sharing a question with the previous game: ${dupInWindow}`);
assert.equal(dupInWindow, 0);

// F. A player who has seen almost everything still gets the least recently seen questions first.
{
  const deck = getDeck("bomb-pops")!;
  const avoid = new Map<string, number>();
  deck.pool!.forEach((p, i) => avoid.set(p.id, i + 1)); // everything seen; q index 0 oldest
  const qs = buildQuestions(deck, 13, 99, { avoid });
  const idx = qs.map((q) => deck.pool!.findIndex((p) => p.id === q.cardId));
  assert.ok(Math.max(...idx) <= 12, "when everything has been seen, the 13 oldest are used");
  console.log("F ok: with the whole pool seen, the 13 least-recently-seen questions are chosen");
}
console.log("ALL QUESTION TESTS PASSED");
