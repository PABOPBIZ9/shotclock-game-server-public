/**
 * Question bank loader.
 *
 * This repository is public, so the questions and answers are NOT stored in the clear here. They ship as
 * server/qbank/bank.enc.json (AES-256-GCM) and are decrypted at boot with the QBANK_KEY environment variable
 * (32 bytes, base64). For local tests QBANK_FILE can point at the plaintext JSON instead.
 * Without a bank the server still runs: the built-in Bomb Pops card deck is the only playable deck.
 */
import { createDecipheriv } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DECKS, registerDecks, type Deck, type PoolQuestion } from "../src/shared/decks";

export interface RawBank { v: 1; decks: Record<string, { id: string; q: string; a: string; w: string[] }[]> }

export const DECK_META: Record<string, { title: string; emoji: string; color: string; blurb: string }> = {
  mixed: { title: "Mixed / Random", emoji: "🎲", color: "from-fuchsia-500 via-amber-400 to-sky-500", blurb: "A fresh blend from every deck: general knowledge, crypto, sports, pop culture, geography, science and Bomb Pops." },
  "bomb-pops": { title: "Bomb Pops 101", emoji: "🚀", color: "from-red-500 via-slate-100 to-blue-500", blurb: "Rocket pops, frozen treats, Fourth of July, the Space Race and Kansas City. Fan study, not an official brand partner." },
  "general-knowledge": { title: "General Knowledge", emoji: "🧠", color: "from-amber-400 via-orange-400 to-rose-500", blurb: "Everyday facts: history, language, arts, numbers and the world around you." },
  "crypto-solana": { title: "Crypto & Solana", emoji: "◎", color: "from-purple-500 via-indigo-500 to-emerald-400", blurb: "Blockchain basics, wallets, DeFi and how Solana works. Nothing about prices." },
  "sports-trivia": { title: "Sports", emoji: "🏆", color: "from-emerald-500 via-lime-400 to-yellow-400", blurb: "Soccer, basketball, football, baseball, tennis, golf, the Olympics and more." },
  "pop-culture-music": { title: "Pop Culture & Music", emoji: "🎤", color: "from-pink-500 via-rose-400 to-violet-500", blurb: "Artists, albums, movies, TV, games and internet culture. No lyrics." },
  "geography-flags": { title: "Geography & Flags", emoji: "🌍", color: "from-sky-400 via-cyan-500 to-emerald-500", blurb: "Capitals, rivers, mountains, oceans and national flags described in words." },
  "science-nature": { title: "Science & Nature", emoji: "🔬", color: "from-green-500 via-teal-400 to-sky-500", blurb: "Chemistry, physics, biology, space, the human body and the natural world." },
};
/** Lobby order. */
export const DECK_ORDER = ["mixed", "bomb-pops", "crypto-solana", "sports-trivia", "pop-culture-music", "general-knowledge", "geography-flags", "science-nature"];

export interface BankStatus { loaded: boolean; source: "enc" | "file" | "none"; decks: Record<string, number>; total: number; error?: string }
let status: BankStatus = { loaded: false, source: "none", decks: {}, total: 0 };
export const bankStatus = () => status;

export function decryptBank(file: string, keyB64: string): RawBank {
  const env = JSON.parse(readFileSync(file, "utf8")) as { v: number; alg: string; iv: string; ct: string };
  const key = Buffer.from(keyB64.trim(), "base64");
  if (key.length !== 32) throw new Error("QBANK_KEY must be 32 bytes, base64");
  const ct = Buffer.from(env.ct, "base64");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
  d.setAAD(Buffer.from("shotclock-qbank-v1"));
  d.setAuthTag(ct.subarray(ct.length - 16));
  return JSON.parse(Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]).toString("utf8")) as RawBank;
}

function validate(b: RawBank) {
  if (!b || b.v !== 1 || typeof b.decks !== "object") throw new Error("bad bank format");
  for (const [id, qs] of Object.entries(b.decks)) for (const q of qs) {
    if (!q.id || !q.q || !q.a || !Array.isArray(q.w) || q.w.length !== 3 || new Set([q.a, ...q.w]).size !== 4) throw new Error(`bad question in ${id}: ${q.id}`);
  }
}

/** Build the playable decks from a raw bank and install them. Returns the deck list. */
export function installBank(bank: RawBank): Deck[] {
  validate(bank);
  const legacy = DECKS.find((d) => d.id === "bomb-pops")!;
  const decks: Deck[] = [];
  const mixedPool: PoolQuestion[] = [];
  const seenPrompts = new Set<string>();
  for (const id of DECK_ORDER) {
    if (id === "mixed") continue;
    const qs = bank.decks[id];
    const meta = DECK_META[id];
    if (!qs?.length || !meta) continue;
    const pool: PoolQuestion[] = qs.map((q) => ({ id: q.id, q: q.q, a: q.a, w: q.w, cat: id }));
    decks.push({ id, title: meta.title, emoji: meta.emoji, color: meta.color, blurb: meta.blurb, cards: id === "bomb-pops" ? legacy.cards : [], lessons: id === "bomb-pops" ? legacy.lessons : [], pool });
    for (const q of pool) { const k = q.q.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); if (!seenPrompts.has(k)) { seenPrompts.add(k); mixedPool.push(q); } }
  }
  if (decks.length > 1) {
    const m = DECK_META.mixed;
    decks.unshift({ id: "mixed", title: m.title, emoji: m.emoji, color: m.color, blurb: m.blurb, cards: [], lessons: [], pool: mixedPool, balanced: true });
  }
  const order = DECK_ORDER.filter((id) => decks.some((d) => d.id === id));
  registerDecks(decks, order.includes("bomb-pops") ? order : ["bomb-pops", ...order]);
  status = {
    loaded: true, source: status.source, total: mixedPool.length,
    decks: Object.fromEntries(decks.map((d) => [d.id, d.pool!.length])),
  };
  return decks;
}

/** Load from QBANK_FILE (plaintext, tests) or the encrypted file + QBANK_KEY. Never throws: on any problem the server keeps the built-in deck. */
export function loadQuestionBank(env: Record<string, string | undefined> = process.env): BankStatus {
  try {
    const plain = (env.QBANK_FILE ?? "").trim();
    if (plain) {
      status = { ...status, source: "file" };
      installBank(JSON.parse(readFileSync(plain, "utf8")) as RawBank);
      return status;
    }
    const key = (env.QBANK_KEY ?? "").trim();
    const enc = fileURLToPath(new URL("./qbank/bank.enc.json", import.meta.url));
    if (!key || !existsSync(enc)) {
      status = { loaded: false, source: "none", decks: {}, total: 0, error: key ? "bank file missing" : "QBANK_KEY not set" };
      return status;
    }
    status = { ...status, source: "enc" };
    installBank(decryptBank(enc, key));
  } catch (e) {
    status = { loaded: false, source: "none", decks: {}, total: 0, error: (e as Error).message };
    console.warn("question bank not loaded:", (e as Error).message);
  }
  return status;
}

/** Public deck list for the lobby: names and sizes only, never questions or answers. */
export function publicDecks(playable: string[], getDeck: (id: string) => Deck | undefined) {
  return playable.map((id) => {
    const d = getDeck(id);
    return d ? { id: d.id, title: d.title, emoji: d.emoji, blurb: d.blurb, questions: d.pool?.length ?? d.cards.length } : null;
  }).filter(Boolean);
}
