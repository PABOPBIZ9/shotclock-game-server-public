/**
 * Wallet login via Dynamic.xyz. The browser signs in with Dynamic (Solana
 * wallet) and sends its JWT; the server verifies it against Dynamic's JWKS
 * and reads the verified Solana address. No private keys ever touch the server.
 */
import { createRemoteJWKSet, jwtVerify } from "jose";

/** Returns a verified Solana wallet on the login: `preferred` when it is one of the user's verified wallets (Dynamic multi-wallet), else the first. */
export type WalletVerifier = (token: string, preferred?: string) => Promise<string>;

/** Shared JWT checks: RS256 only, signature from this environment's JWKS, not expired (jose checks exp/nbf), environment id, login complete. */
export async function verifyDynamicJwt(token: string, jwks: ReturnType<typeof createRemoteJWKSet>, environmentId: string) {
  if (!token) throw new Error("Sign in first");
  const { payload } = await jwtVerify(token, jwks, { algorithms: ["RS256"], clockTolerance: 30 });
  if (payload.environment_id && payload.environment_id !== environmentId) throw new Error("Wrong environment");
  if (payload.iss && !String(payload.iss).includes(environmentId)) throw new Error("Wrong issuer");
  if (payload.scope && String(payload.scope).includes("requiresAdditionalAuth")) throw new Error("Login not complete");
  if (!payload.sub) throw new Error("No user");
  if (!payload.exp) throw new Error("Token has no expiry");
  return payload;
}

export function dynamicWalletVerifier(environmentId: string): WalletVerifier {
  const jwks = createRemoteJWKSet(new URL(`https://app.dynamic.xyz/api/v0/sdk/${environmentId}/.well-known/jwks`));
  return async (token: string, preferred?: string) => {
    const payload = await verifyDynamicJwt(token, jwks, environmentId);
    const creds = (payload.verified_credentials ?? []) as { address?: string; chain?: string; format?: string }[];
    const sols = creds.filter((c) => c.format === "blockchain" && (c.chain ?? "").toLowerCase().startsWith("sol") && c.address).map((c) => String(c.address));
    if (!sols.length) throw new Error("No verified Solana wallet on this login");
    return preferred && sols.includes(preferred) ? preferred : sols[0];
  };
}

export type DynamicUser = { userId: string; wallet?: string; /** Every verified Solana wallet on the login (multi-wallet). */ wallets?: string[] };
export type UserVerifier = (token: string) => Promise<DynamicUser>;

/** Any Dynamic login (email, social or wallet): returns the Dynamic user id and Solana wallet if present. */
export function dynamicUserVerifier(environmentId: string): UserVerifier {
  const jwks = createRemoteJWKSet(new URL(`https://app.dynamicauth.com/api/v0/sdk/${environmentId}/.well-known/jwks`));
  return async (token: string) => {
    const payload = await verifyDynamicJwt(token, jwks, environmentId);
    const creds = (payload.verified_credentials ?? []) as { address?: string; chain?: string; format?: string }[];
    const sols = creds.filter((c) => c.format === "blockchain" && (c.chain ?? "").toLowerCase().startsWith("sol") && c.address).map((c) => String(c.address));
    return { userId: String(payload.sub), wallet: sols[0], wallets: sols };
  };
}
