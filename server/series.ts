/**
 * Recurring large-field ("Unlimited") tournaments on top of the scheduled-tournament engine in mtt.ts.
 * Same rules, ledger, refunds and payouts as Launch Day; this file only decides WHEN events exist:
 *  - Rocket Hour Freeroll: every 3 hours, free, unlimited field (engine cap MTT_RULES.maxField).
 *  - Nightly Unlimited: once a day for every paid tier (and a free one), unlimited field.
 * Instances are created ahead of time (so players can register) and dropped a few hours after they end.
 * Boot includes recent past instances so the engine's restart recovery can refund anything interrupted.
 */
import { ENTRY_TIERS } from "../src/shared/config";
import { MTT_RULES, Tournament, launchStart, type MttDef, type MttDirector } from "./mtt";

const H = 3_600_000;
const ROCKET_EVERY = 3 * H;
/** Nightly start, minutes after 00:00 UTC (default 01:00 UTC). Override with SERIES_NIGHTLY_UTC_MIN. */
const NIGHTLY_MIN = Number(process.env.SERIES_NIGHTLY_UTC_MIN ?? 60);
const AHEAD = 26 * H, KEEP = 6 * H;
const stamp = (t: number) => new Date(t).toISOString().slice(0, 13).replace(/\D/g, "");

export function seriesDefs(now: number, ahead = AHEAD, past = KEEP): MttDef[] {
  if ((process.env.SERIES_ENABLED ?? "true").toLowerCase() === "false") return [];
  const launch = launchStart();
  const clash = (t: number) => Math.abs(t - launch) < H; // Launch Day owns its hour
  const out: MttDef[] = [];
  for (let t = Math.ceil((now - past) / ROCKET_EVERY) * ROCKET_EVERY; t <= now + ahead; t += ROCKET_EVERY) {
    if (clash(t)) continue;
    out.push({ id: `rocket-free-${stamp(t)}`, name: "Rocket Hour Freeroll · Unlimited", short: "Rocket Hour", series: "Rocket Hour", tier: "free", tierLabel: "Freeroll",
      entrySol: 0, paid: false, startAt: t, minPlayers: MTT_RULES.minFree, maxPlayers: MTT_RULES.maxField, deckId: rocketDeck(t) });
  }
  const day0 = Math.floor((now - past) / (24 * H)) * 24 * H;
  for (let d = day0; d <= now + ahead; d += 24 * H) {
    const t = d + NIGHTLY_MIN * 60_000;
    if (t < now - past || t > now + ahead || clash(t)) continue;
    for (const tier of ENTRY_TIERS) {
      out.push({ id: `nightly-${tier.id}-${stamp(t)}`, name: `Nightly Unlimited · ${tier.label}`, short: "Nightly Unlimited", series: "Nightly Unlimited", tier: tier.id, tierLabel: tier.label,
        entrySol: tier.entrySol, paid: tier.paid, startAt: t, minPlayers: tier.paid ? MTT_RULES.minPaid : MTT_RULES.minFree, maxPlayers: MTT_RULES.maxField });
    }
  }
  return out;
}

/** Rocket Hour rotates through every deck (deterministic by start time, so a restart never changes an event's deck). */
const ROCKET_DECKS = ["mixed", "bomb-pops", "crypto-solana", "sports-trivia", "pop-culture-music", "general-knowledge", "geography-flags", "science-nature"];
export const rocketDeck = (t: number) => ROCKET_DECKS[Math.floor(t / ROCKET_EVERY) % ROCKET_DECKS.length];

const isSeries = (id: string) => id.startsWith("rocket-") || id.startsWith("nightly-");

/** Add upcoming instances and drop old finished/cancelled ones. Call every minute after hydrate. */
export function rollSeries(mtt: MttDirector, now: number) {
  for (const d of seriesDefs(now, AHEAD, 0)) {
    if (mtt.events.has(d.id) || d.startAt < now + 60_000) continue;
    mtt.events.set(d.id, new Tournament(d));
    if (!mtt.freeRegs.has(d.id)) mtt.freeRegs.set(d.id, new Map());
  }
  for (const [id, t] of mtt.events) {
    if (!isSeries(id) || t.def.startAt > now - KEEP) continue;
    if (t.phase === "finished" || t.phase === "cancelled") { mtt.events.delete(id); mtt.freeRegs.delete(id); }
  }
}
