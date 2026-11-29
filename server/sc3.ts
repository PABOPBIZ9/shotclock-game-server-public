/**
 * Server-authoritative results, play points, daily quests and referral rewards (Neon).
 * Only the game server writes match results; browsers cannot self-report anything that counts.
 * Play points have no cash value. No wallet keys here.
 */
import { neon } from "@neondatabase/serverless";

export const WELCOME = 10_000;
/** 18-theme point values (3, 6, 9, 18, 36, 108, 369, 3,456 …). Play points have no cash value. */
export const GAME_BASE = 54;
export const PER_CORRECT = 9;
export const DAILY_REWARDED_GAMES = 30;
export const QUESTS = { play1: 180, win1: 369, invite1: 540 } as const;
/** Both the inviter and the new player get this once the new player finishes their first game. */
export const REFERRAL_REWARD = 3_456;
/** Day boundaries for quests and leaderboards are Eastern Time. */
const DAY = "(now() at time zone 'America/New_York')::date";

type Sql = ReturnType<typeof neon>;
let _sql: Sql | null = null;
let ready: Promise<void> | null = null;

export function sc3Enabled() {
  return !!(process.env.DATABASE_URL || "").trim();
}
function db(): Sql {
  if (!_sql) _sql = neon(String(process.env.DATABASE_URL).trim());
  return _sql;
}

export async function ensureSc3Schema() {
  if (!ready) ready = (async () => {
    const q = db();
    await q`CREATE TABLE IF NOT EXISTS sc3_points (user_id text PRIMARY KEY, balance bigint NOT NULL DEFAULT 0, granted_welcome boolean NOT NULL DEFAULT false, last_daily timestamptz, updated_at timestamptz NOT NULL DEFAULT now())`;
    await q`CREATE TABLE IF NOT EXISTS sc3_points_log (id bigserial PRIMARY KEY, user_id text NOT NULL, delta bigint NOT NULL, reason text NOT NULL, at timestamptz NOT NULL DEFAULT now())`;
    await q`CREATE INDEX IF NOT EXISTS sc3_points_log_at ON sc3_points_log (at)`;
    await q`CREATE TABLE IF NOT EXISTS sc3_results (match_id text NOT NULL, user_id text NOT NULL, deck_id text NOT NULL, format text NOT NULL, tier text NOT NULL,
      place int NOT NULL, field int NOT NULL, score int NOT NULL DEFAULT 0, correct int NOT NULL DEFAULT 0, best_streak int NOT NULL DEFAULT 0, won boolean NOT NULL DEFAULT false,
      points int NOT NULL DEFAULT 0, day date NOT NULL DEFAULT (now() at time zone 'America/New_York')::date, completed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (match_id, user_id))`;
    await q`CREATE INDEX IF NOT EXISTS sc3_results_user ON sc3_results (user_id, completed_at)`;
    await q`CREATE INDEX IF NOT EXISTS sc3_results_at ON sc3_results (completed_at)`;
    await q`CREATE TABLE IF NOT EXISTS sc3_quest_claims (user_id text NOT NULL, day date NOT NULL, quest text NOT NULL, points int NOT NULL, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, day, quest))`;
    await q`CREATE TABLE IF NOT EXISTS sc3_ref_codes (user_id text PRIMARY KEY, code text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now())`;
    await q`CREATE TABLE IF NOT EXISTS sc3_referrals (referee_id text PRIMARY KEY, referrer_id text NOT NULL, code text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), rewarded_at timestamptz)`;
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

/** Add play points; creates the wallet row with the welcome stack if this is the user's first credit. */
export async function credit(userId: string, delta: number, reason: string) {
  if (!delta) return;
  const q = db();
  const rows = (await q`INSERT INTO sc3_points (user_id, balance, granted_welcome, last_daily) VALUES (${userId}, ${WELCOME + delta}, true, now())
    ON CONFLICT (user_id) DO UPDATE SET balance = sc3_points.balance + ${delta}, updated_at = now() RETURNING (xmax = 0) AS inserted`) as { inserted: boolean }[];
  if (rows[0]?.inserted) await q`INSERT INTO sc3_points_log (user_id, delta, reason) VALUES (${userId}, ${WELCOME}, 'welcome')`;
  await q`INSERT INTO sc3_points_log (user_id, delta, reason) VALUES (${userId}, ${delta}, ${reason})`;
}

async function claimQuest(userId: string, quest: keyof typeof QUESTS) {
  const q = db();
  const pts = QUESTS[quest];
  const rows = (await q(`INSERT INTO sc3_quest_claims (user_id, day, quest, points) VALUES ($1, ${DAY}, $2, $3) ON CONFLICT DO NOTHING RETURNING quest`, [userId, quest, pts])) as unknown[];
  if (rows.length) await credit(userId, pts, `quest:${quest}`);
}

export interface ResultRow {
  userId: string; place: number; field: number; score: number; correct: number; best: number;
}

export function gamePoints(r: { correct: number; won: boolean }, winBonus: number) {
  return GAME_BASE + PER_CORRECT * Math.max(0, r.correct) + (r.won ? winBonus : 0);
}

/** Record a finished match for signed-in players with a profile; credit points, quests and referral rewards. Idempotent per (match, user). */
export async function recordMatch(m: { matchId: string; deckId: string; format: string; tier: string; winBonus: number; players: ResultRow[] }) {
  if (!sc3Enabled() || !m.players.length) return { recorded: 0 };
  await ensureSc3Schema();
  const q = db();
  let recorded = 0;
  for (const p of m.players) {
    try {
      const prof = (await q`SELECT 1 FROM sc3_profiles WHERE user_id = ${p.userId}`) as unknown[];
      if (!prof.length) continue;
      const won = p.place === 1 && p.field > 1;
      const ins = (await q`INSERT INTO sc3_results (match_id, user_id, deck_id, format, tier, place, field, score, correct, best_streak, won)
        VALUES (${m.matchId}, ${p.userId}, ${m.deckId}, ${m.format}, ${m.tier}, ${p.place}, ${p.field}, ${p.score}, ${p.correct}, ${p.best}, ${won})
        ON CONFLICT DO NOTHING RETURNING match_id`) as unknown[];
      if (!ins.length) continue;
      recorded++;
      const [c] = (await q(`SELECT count(*)::int n FROM sc3_results WHERE user_id = $1 AND day = ${DAY} AND points > 0`, [p.userId])) as { n: number }[];
      const pts = (c?.n ?? 0) < DAILY_REWARDED_GAMES ? gamePoints({ correct: p.correct, won }, m.winBonus) : 0;
      if (pts) {
        await q`UPDATE sc3_results SET points = ${pts} WHERE match_id = ${m.matchId} AND user_id = ${p.userId}`;
        await credit(p.userId, pts, won ? "game:win" : "game");
      }
      await claimQuest(p.userId, "play1");
      if (won) await claimQuest(p.userId, "win1");
      // Referral: both sides earn once the referee finishes their first game.
      const ref = (await q`UPDATE sc3_referrals SET rewarded_at = now() WHERE referee_id = ${p.userId} AND rewarded_at IS NULL RETURNING referrer_id`) as { referrer_id: string }[];
      if (ref.length) {
        await credit(p.userId, REFERRAL_REWARD, "referral:joined");
        await credit(ref[0].referrer_id, REFERRAL_REWARD, "referral:invited");
        await claimQuest(ref[0].referrer_id, "invite1");
      }
    } catch (e) {
      console.warn("sc3 record failed", m.matchId, (e as Error).message);
    }
  }
  return { recorded };
}

/** Lightweight probe for /health: is this the same database the website uses? */
export async function sc3Probe() {
  if (!sc3Enabled()) return { db: false };
  try {
    const r = (await db()`SELECT to_regclass('public.sc3_profiles') IS NOT NULL AS profiles`) as { profiles: boolean }[];
    return { db: true, sharedProfiles: !!r[0]?.profiles };
  } catch { return { db: true, sharedProfiles: false, error: true }; }
}

/** Username for a Dynamic user id (null when they haven't claimed one yet). */
export async function usernameFor(userId: string): Promise<string | null> {
  if (!sc3Enabled()) return null;
  try {
    const r = (await db()`SELECT username FROM sc3_profiles WHERE user_id = ${userId}`) as { username: string }[];
    return r[0]?.username ?? null;
  } catch { return null; }
}

/**
 * PlayPoints through the site's earn ledger (sc3_earn): paid once per (user, key), with the same OG 2x / beta 1.5x multiplier.
 * Only for users with a profile. Returns the points credited (0 if already paid).
 */
export async function earnAward(userId: string, key: string, base: number, reason: string) {
  if (!sc3Enabled() || !(base > 0)) return 0;
  await ensureSc3Schema();
  const q = db();
  await q`CREATE TABLE IF NOT EXISTS sc3_earn (user_id text NOT NULL, key text NOT NULL, cat text NOT NULL, points int NOT NULL,
    day date NOT NULL DEFAULT (now() at time zone 'America/New_York')::date, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, key))`;
  const prof = (await q`SELECT member_no, created_at FROM sc3_profiles WHERE user_id = ${userId}`.catch(() => [])) as { member_no?: number; created_at?: string }[];
  if (!prof.length) return 0;
  const og = Number(process.env.OG_MEMBERS || 1000);
  const betaEnd = Date.parse(process.env.BETA_END || "2027-03-01T00:00:00-05:00");
  const p = prof[0];
  const joined = p.created_at ? new Date(p.created_at).getTime() : Date.now();
  const mult = Number(p.member_no) > 0 && Number(p.member_no) <= og ? 2 : joined < betaEnd ? 1.5 : 1;
  const pts = Math.round(base * mult);
  const rows = (await q`INSERT INTO sc3_earn (user_id, key, cat, points) VALUES (${userId}, ${key}, 'tournament', ${pts}) ON CONFLICT DO NOTHING RETURNING key`) as unknown[];
  if (!rows.length) return 0;
  await credit(userId, pts, `earn:${reason}`);
  return pts;
}

/** Durable tournament registrations (free) and paid-entry -> profile links. */
export const mttNeonStore = {
  async ready() {
    await db()`CREATE TABLE IF NOT EXISTS mtt_regs (event_id text NOT NULL, user_id text NOT NULL, name text NOT NULL, reg_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (event_id, user_id))`;
    await db()`CREATE TABLE IF NOT EXISTS mtt_links (entry_id text PRIMARY KEY, event_id text NOT NULL, user_id text NOT NULL, name text NOT NULL, at timestamptz NOT NULL DEFAULT now())`;
  },
  async load() {
    await this.ready();
    const regs = (await db()`SELECT * FROM mtt_regs`) as { event_id: string; user_id: string; name: string; reg_at: string }[];
    const links = (await db()`SELECT * FROM mtt_links`) as { entry_id: string; event_id: string; user_id: string; name: string }[];
    return {
      regs: regs.map((r) => ({ eventId: r.event_id, userId: r.user_id, name: r.name, regAt: new Date(r.reg_at).getTime() })),
      links: links.map((l) => ({ eventId: l.event_id, entryId: l.entry_id, userId: l.user_id, name: l.name })),
    };
  },
  async saveReg(r: { eventId: string; userId: string; name: string; regAt: number }) {
    await this.ready();
    await db()`INSERT INTO mtt_regs (event_id, user_id, name, reg_at) VALUES (${r.eventId}, ${r.userId}, ${r.name}, ${new Date(r.regAt).toISOString()}) ON CONFLICT DO NOTHING`;
  },
  async deleteReg(eventId: string, userId: string) {
    await this.ready();
    await db()`DELETE FROM mtt_regs WHERE event_id = ${eventId} AND user_id = ${userId}`;
  },
  async saveLink(l: { eventId: string; entryId: string; userId: string; name: string }) {
    await this.ready();
    await db()`INSERT INTO mtt_links (entry_id, event_id, user_id, name) VALUES (${l.entryId}, ${l.eventId}, ${l.userId}, ${l.name}) ON CONFLICT DO NOTHING`;
  },
};
