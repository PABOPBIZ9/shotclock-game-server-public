/**
 * Server-authoritative results, play points, daily quests and referral rewards (Neon).
 * Only the game server writes match results; browsers cannot self-report anything that counts.
 * Play points have no cash value. No wallet keys here.
 */
import { neon } from "@neondatabase/serverless";

export const WELCOME = 10_000;
export const GAME_BASE = 50;
export const PER_CORRECT = 10;
export const DAILY_REWARDED_GAMES = 30;
export const QUESTS = { play1: 150, win1: 300, invite1: 500 } as const;
export const REFERRAL_REWARD = 1_000;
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
