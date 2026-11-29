/**
 * Table chat, live lobby activity and "who is playing" presence.
 * Transport-agnostic (tested without sockets). Identities come only from the verified login on `hello`;
 * guests can read table chat but only signed-in players can post.
 *
 * Chat rules: 280 chars, links removed, profanity masked, slurs rejected, 1 message per 1.2s and 6 per 15s
 * per player, 3 reports from different players hide someone's messages for an hour. Mute is per viewer (client side).
 */
export const CHAT_MAX = 280;
export const CHAT_HISTORY = 40;
const RATE_GAP_MS = 1200, RATE_WINDOW_MS = 15_000, RATE_MAX = 6;
const REPORTS_TO_HIDE = 3, HIDE_MS = 60 * 60_000;

// Masked (shown as ****). Kept short and obvious; extend with CHAT_MASK_WORDS (comma list).
const MASK = ["fuck", "fucking", "fucker", "shit", "bitch", "cunt", "dick", "pussy", "asshole", "bastard", "motherfucker", "cock", "slut", "whore", "twat", "wank", "prick"];
// Rejected outright (hate speech). Extend with CHAT_BLOCK_WORDS.
const BLOCK = ["nigger", "nigga", "faggot", "fag", "retard", "kike", "spic", "chink", "tranny", "wetback", "gook", "coon"];
const extra = (k: string) => (process.env[k] || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s", "!": "i" };
const squash = (w: string) => w.toLowerCase().split("").map((c) => LEET[c] ?? c).join("").replace(/[^a-z]/g, "").replace(/(.)\1{2,}/g, "$1$1");

export function cleanChat(raw: unknown): { ok: true; text: string } | { ok: false; error: string } {
  let t = String(raw ?? "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return { ok: false, error: "Say something" };
  if (t.length > CHAT_MAX) return { ok: false, error: `${CHAT_MAX} characters max` };
  // No links or handles to other sites at the table (phishing / spam).
  t = t.replace(/\b(?:https?:\/\/|www\.)\S+/gi, "[link]").replace(/\b[\w-]+\.(?:com|io|xyz|gg|net|org|app|fun|co|me|ly|sh|link|click|ru|tk)(?:\/\S*)?\b/gi, "[link]");
  const block = [...BLOCK, ...extra("CHAT_BLOCK_WORDS")], mask = [...MASK, ...extra("CHAT_MASK_WORDS")];
  const words = t.split(/(\s+)/);
  const whole = squash(t);
  if (block.some((b) => words.some((w) => squash(w) === b || squash(w) === b + "s") || (b.length >= 6 && whole.includes(b)))) return { ok: false, error: "That message breaks the table rules" };
  t = words.map((w) => { const s = squash(w); return mask.some((m) => s === m || s === m + "s" || (m.length >= 5 && s.includes(m))) ? "*".repeat(Math.min(8, w.length)) : w; }).join("");
  return { ok: true, text: t };
}

export interface ChatMsg { id: string; room: string; userId: string; name: string; text: string; at: number }
export interface Winner { name: string; tier: string; format: string; size: number; at: number; prizeSol?: number }

export interface SocialHooks {
  now(): number;
  emit(room: string, event: string, data: unknown): void;
  /** Public username for a verified user id (null when they have no profile yet). */
  nameFor(userId: string): Promise<string | null>;
  report?(r: { room: string; msg: ChatMsg; reporterId: string }): Promise<void>;
}

export class Social {
  history = new Map<string, ChatMsg[]>();
  winners: Winner[] = [];
  private sent = new Map<string, number[]>();
  private reports = new Map<string, Set<string>>();
  private hiddenUntil = new Map<string, number>();
  private n = 0;
  constructor(private hooks: SocialHooks) {}

  /** Post to a room the caller already resolved (the caller checks seat membership). */
  async post(room: string, userId: string | undefined, raw: unknown): Promise<{ ok: true; msg: ChatMsg } | { ok: false; error: string }> {
    if (!userId) return { ok: false, error: "Log in to chat" };
    const now = this.hooks.now();
    const c = cleanChat(raw);
    if (!c.ok) return c;
    const times = (this.sent.get(userId) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    if (times.length && now - times[times.length - 1] < RATE_GAP_MS) return { ok: false, error: "Slow down a little" };
    if (times.length >= RATE_MAX) return { ok: false, error: "Too many messages. Try again in a few seconds" };
    const name = await this.hooks.nameFor(userId);
    if (!name) return { ok: false, error: "Pick a username to chat" };
    times.push(now); this.sent.set(userId, times);
    const msg: ChatMsg = { id: `c${now.toString(36)}${(++this.n).toString(36)}`, room, userId, name, text: c.text, at: now };
    if ((this.hiddenUntil.get(userId) ?? 0) > now) return { ok: true, msg }; // shadow-hidden: only the sender sees it
    const h = this.history.get(room) ?? [];
    h.push(msg); if (h.length > CHAT_HISTORY) h.splice(0, h.length - CHAT_HISTORY);
    this.history.set(room, h);
    this.hooks.emit(room, "chat:msg", msg);
    return { ok: true, msg };
  }

  recent(room: string) { const now = this.hooks.now(); return (this.history.get(room) ?? []).filter((m) => (this.hiddenUntil.get(m.userId) ?? 0) <= now); }

  async report(room: string, msgId: string, reporterId: string | undefined) {
    if (!reporterId) return { ok: false, error: "Log in to report" };
    const msg = (this.history.get(room) ?? []).find((m) => m.id === msgId);
    if (!msg) return { ok: false, error: "Message not found" };
    if (msg.userId === reporterId) return { ok: false, error: "You can't report yourself" };
    const set = this.reports.get(msg.userId) ?? new Set<string>();
    set.add(reporterId); this.reports.set(msg.userId, set);
    if (set.size >= REPORTS_TO_HIDE) {
      this.hiddenUntil.set(msg.userId, this.hooks.now() + HIDE_MS);
      this.reports.delete(msg.userId);
      for (const [r, h] of this.history) { const keep = h.filter((m) => m.userId !== msg.userId); if (keep.length !== h.length) { this.history.set(r, keep); this.hooks.emit(r, "chat:hide", { userId: msg.userId }); } }
    }
    try { await this.hooks.report?.({ room, msg, reporterId }); } catch { /* best effort */ }
    return { ok: true };
  }

  dropRoom(room: string) { this.history.delete(room); }

  addWinner(w: Winner) { this.winners.unshift(w); if (this.winners.length > 30) this.winners.length = 30; }
}

/** Minimal view of the lobby used for presence (kept loose so game.ts stays untouched). */
export interface LobbyView {
  playerMatch: Map<string, string>;
  matches: Map<string, { format: string; players: { id: string }[] }>;
  matchTier: Map<string, string>;
  queues: Map<string, { key: string; req: { format: string; size: number; tier: string; speed: string }; seats: { id: string }[] }>;
}

/** Which of these verified user ids are seated or waiting right now. Only coarse status, never wallets or answers. */
export function presenceFor(userIds: string[], users: Map<string, string>, lobby: LobbyView) {
  const want = new Set(userIds.slice(0, 200));
  const out: Record<string, { state: "playing" | "waiting"; format: string; tier: string; size: number }> = {};
  for (const [pid, uid] of users) {
    if (!want.has(uid) || out[uid]) continue;
    const mid = lobby.playerMatch.get(pid);
    const m = mid ? lobby.matches.get(mid) : undefined;
    if (m && mid) { out[uid] = { state: "playing", format: m.format, tier: lobby.matchTier.get(mid) ?? "free", size: m.players.length }; continue; }
    for (const q of lobby.queues.values()) if (q.seats.some((s) => s.id === pid)) { out[uid] = { state: "waiting", format: q.req.format, tier: q.req.tier, size: q.req.size }; break; }
  }
  return out;
}
