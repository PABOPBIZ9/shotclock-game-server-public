/**
 * Wallet login via Dynamic.xyz. The browser signs in with Dynamic (Solana
 * wallet) and sends its JWT; the server verifies it against Dynamic's JWKS
 * and reads the verified Solana address. No private keys ever touch the server.
 */
import { createRemoteJWKSet, jwtVerify } from "jose";

export type WalletVerifier = (token: string) => Promise<string>;

export function dynamicWalletVerifier(environmentId: string): WalletVerifier {
  const jwks = createRemoteJWKSet(new URL(`https://app.dynamic.xyz/api/v0/sdk/${environmentId}/.well-known/jwks`));
  return async (token: string) => {
    const { payload } = await jwtVerify(token, jwks);
    const creds = (payload.verified_credentials ?? []) as { address?: string; chain?: string; format?: string }[];
    const sol = creds.find((c) => c.format === "blockchain" && (c.chain ?? "").toLowerCase() === "solana" && c.address);
    if (!sol?.address) throw new Error("No verified Solana wallet on this login");
    return sol.address;
  };
}

export type DynamicUser = { userId: string; wallet?: string };
export type UserVerifier = (token: string) => Promise<DynamicUser>;

/** Any Dynamic login (email, social or wallet): returns the Dynamic user id and Solana wallet if present. */
export function dynamicUserVerifier(environmentId: string): UserVerifier {
  const jwks = createRemoteJWKSet(new URL(`https://app.dynamicauth.com/api/v0/sdk/${environmentId}/.well-known/jwks`));
  return async (token: string) => {
    const { payload } = await jwtVerify(token, jwks, { algorithms: ["RS256"] });
    if (payload.environment_id && payload.environment_id !== environmentId) throw new Error("Wrong environment");
    if (payload.scope && String(payload.scope).includes("requiresAdditionalAuth")) throw new Error("Login not complete");
    if (!payload.sub) throw new Error("No user");
    const creds = (payload.verified_credentials ?? []) as { address?: string; chain?: string; format?: string }[];
    const sol = creds.find((c) => c.format === "blockchain" && (c.chain ?? "").toLowerCase().startsWith("sol") && c.address);
    return { userId: String(payload.sub), wallet: sol?.address };
  };
}
