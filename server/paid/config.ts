/**
 * Paid-entry server config. DISABLED unless every safety condition is met.
 * The server never holds private keys: it only reads the public chain.
 */
import { DEFAULT_BLOCKED_REGIONS, DEFAULT_RAKE_BPS, type TierId } from "../../src/shared/config";
import { WALLETS, isSolanaPubkey } from "../../src/shared/wallets";

export type Cluster = "devnet" | "testnet" | "mainnet-beta";

export interface PaidConfig {
  enabled: boolean;
  disabledReason?: string;
  cluster: Cluster;
  rpcUrl: string;
  /** Ordered failover list (rpcUrl first). */
  rpcUrls: string[];
  /** Buy-in / prize pool wallet (env TREASURY_WALLET). Payouts and refunds are signed by it. */
  treasury: string;
  /** Platform fee wallet (env FEE_WALLET). Receives the rake in the same transaction as the buy-in. */
  feeWallet: string;
  /** Old single-transfer treasuries still accepted for entries created before the split (env LEGACY_TREASURIES, comma-separated; TREASURY_ADDRESS is read as legacy). */
  legacyTreasuries: string[];
  usdcMint: string;
  solUsdRate: number; // optional legacy FX; SOL buy-ins are fixed entrySol (not rate-quoted)
  rakeBps: number;
  adminKey: string;
  dynamicEnvironmentId: string;
  allowlist: string[];
  blockedRegions: string[];
  maxEntriesPerDay: number;
  maxDailyUsd: number;
  maxTier: TierId;
  fillTimeoutMs: number;
  currencies: ("USDC" | "SOL")[];
}

const USDC_MINTS: Record<Cluster, string> = {
  "mainnet-beta": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  devnet: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  testnet: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
};
const RPC: Record<Cluster, string> = {
  "mainnet-beta": "https://api.mainnet-beta.solana.com",
  devnet: "https://api.devnet.solana.com",
  testnet: "https://api.testnet.solana.com",
};

/** Browser-safe, keyless fallbacks. The public mainnet RPC is last because it answers 403 to many hosts. */
const MAINNET_FALLBACKS = [
  "https://solana-rpc.publicnode.com",
  "https://solana-mainnet.gateway.tatum.io",
  "https://solana.leorpc.com/?api_key=FREE",
  "https://api.mainnet-beta.solana.com",
];

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isAddress = (s: string) => BASE58.test(s);
const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function loadPaidConfig(env: Record<string, string | undefined> = process.env): PaidConfig {
  const raw = (env.SOLANA_CLUSTER ?? "devnet").trim() as Cluster;
  const cluster: Cluster = raw in RPC ? raw : "devnet";
  const rpcUrls = [env.SOLANA_RPC_URL?.trim(), ...(cluster === "mainnet-beta" ? MAINNET_FALLBACKS : [RPC[cluster]])].filter((u, i, a): u is string => !!u && a.indexOf(u) === i);
  const cfg: PaidConfig = {
    enabled: (env.PAID_ENTRY_ENABLED ?? "").toLowerCase() === "true",
    cluster,
    rpcUrl: rpcUrls[0],
    rpcUrls,
    treasury: (env.TREASURY_WALLET ?? WALLETS.buyins.solana).trim(),
    feeWallet: (env.FEE_WALLET ?? WALLETS.fees.solana).trim(),
    legacyTreasuries: [...new Set([...WALLETS.legacySolanaTreasuries, ...list(env.LEGACY_TREASURIES), ...list(env.TREASURY_ADDRESS)])].filter((a) => isSolanaPubkey(a)),
    usdcMint: env.USDC_MINT || USDC_MINTS[cluster],
    solUsdRate: Number(env.SOL_USD_RATE) || 0,
    rakeBps: Math.min(3000, Math.max(0, Number(env.RAKE_BPS ?? DEFAULT_RAKE_BPS))),
    adminKey: env.ADMIN_KEY ?? "",
    dynamicEnvironmentId: env.DYNAMIC_ENVIRONMENT_ID ?? "",
    allowlist: list(env.FRIENDS_ALLOWLIST),
    blockedRegions: list(env.BLOCKED_REGIONS).map((s) => s.toUpperCase()).length
      ? list(env.BLOCKED_REGIONS).map((s) => s.toUpperCase())
      : [...DEFAULT_BLOCKED_REGIONS],
    maxEntriesPerDay: Number(env.MAX_ENTRIES_PER_DAY) || 10,
    maxDailyUsd: Number(env.MAX_DAILY_USD) || 50,
    maxTier: (env.MAX_TIER as TierId) || "low",
    fillTimeoutMs: (Number(env.FILL_TIMEOUT_MIN) || 30) * 60_000,
    currencies: list(env.PAID_CURRENCIES || "USDC,SOL").filter((c): c is "USDC" | "SOL" => c === "USDC" || c === "SOL"),
  };
  const off = (why: string) => {
    cfg.enabled = false;
    cfg.disabledReason = cfg.disabledReason ?? why;
  };
  if (!cfg.enabled) off("PAID_ENTRY_ENABLED is not true");
  if (cluster === "mainnet-beta" && (env.MAINNET_ACK ?? "").toLowerCase() !== "true") off("mainnet refused: set MAINNET_ACK=true only after legal review");
  if (!isSolanaPubkey(cfg.treasury)) off("TREASURY_WALLET is not a valid Solana address");
  if (!isSolanaPubkey(cfg.feeWallet)) off("FEE_WALLET is not a valid Solana address");
  if (cfg.feeWallet === cfg.treasury) off("FEE_WALLET must differ from TREASURY_WALLET");
  if (!cfg.adminKey || cfg.adminKey.length < 24) off("ADMIN_KEY missing or shorter than 24 chars");
  if (!cfg.dynamicEnvironmentId) off("DYNAMIC_ENVIRONMENT_ID missing");
  // Empty FRIENDS_ALLOWLIST = open to any Dynamic JWT-verified Solana wallet (not disabled).
  // SOL uses fixed entrySol — do not drop SOL when SOL_USD_RATE unset.
  if (!cfg.currencies.length) off("no currency configured");
  return cfg;
}

/** Safe public view (no secrets). */
export function publicPaidConfig(c: PaidConfig) {
  return {
    enabled: c.enabled,
    disabledReason: c.enabled ? undefined : "Paid entry is not available yet.",
    cluster: c.cluster,
    treasury: c.enabled ? c.treasury : undefined,
    /** Entry = one transaction with two transfers: (entry - fee) -> treasury, fee -> feeWallet. */
    feeWallet: c.enabled ? c.feeWallet : undefined,
    split: c.enabled && c.rakeBps > 0,
    legacyTreasuries: c.enabled ? c.legacyTreasuries : undefined,
    currencies: c.currencies,
    rakeBps: c.rakeBps,
    maxTier: c.maxTier,
    fillTimeoutMin: Math.round(c.fillTimeoutMs / 60_000),
  };
}
