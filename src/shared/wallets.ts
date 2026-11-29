/**
 * SHOTCLOCK wallet registry (single source of truth for receiving addresses).
 * Solana is live: each paid entry is ONE transaction with two transfers (entry - fee -> buy-in wallet, fee -> fee wallet).
 * EVM and BTC addresses are stored for future HYPE / HyperEVM, BNB, Base, Polygon, ETH (USDC/USDT) and BTC flows; no payment flow uses them yet.
 * One EVM address works on every EVM chain.
 * Addresses are public receive-only addresses. Never put keys here.
 */
export const WALLETS = {
  /** Buy-ins / prize pool (payouts and refunds are signed by this wallet). */
  buyins: {
    solana: "BrahgFKMrocmehEkBKxwyquswo1buho5cS6HEoN4G6ga",
    evm: "0x3078cDD3Ce744EdCC00e5d37C3a2eA24e7F396Cc",
    btcTaproot: "bc1p55l2q60q8mewdfnmqej02jn45a4snl8f85y7tm9h09pne837pdkqh9csrk",
  },
  /** Platform fees (the 11.11% rake) / chest. */
  fees: {
    solana: "BCmqf849VMD7PX8ije9fMg5vAkihvuuQ7m5ftJbs7G1c",
    evm: "0x7Edd09ab0223A143875A6Ed6eD2aC30b6ba55203",
    btcTaproot: "bc1p6aukvgdxpy7jq6hlvz8tezzfk7ljztpplthrnu9n403t06vjldgqpueut3",
  },
  /** Old single prize wallet. Still accepted for entries created before the split went live, and still allowed to sign legacy refunds. */
  legacySolanaTreasuries: ["5pCvMAKJFBkLEwqUhmgDeTkpFnBGd7te3EgMs6jZ9nM4"],
} as const;

/** EVM networks planned for later (the EVM address above is valid on all of them). Token contracts are added when each flow is built. */
export const FUTURE_EVM_CHAINS = [
  { id: "ethereum", name: "Ethereum", chainId: 1, tokens: ["ETH", "USDC", "USDT"] },
  { id: "base", name: "Base", chainId: 8453, tokens: ["ETH", "USDC"] },
  { id: "polygon", name: "Polygon", chainId: 137, tokens: ["POL", "USDC", "USDT"] },
  { id: "bnb", name: "BNB Chain", chainId: 56, tokens: ["BNB", "USDC", "USDT"] },
  { id: "hyperevm", name: "HyperEVM (Hyperliquid)", chainId: 999, tokens: ["HYPE", "USDC"] },
  { id: "arbitrum", name: "Arbitrum", chainId: 42161, tokens: ["ETH", "USDC", "USDT"] },
  { id: "optimism", name: "Optimism", chainId: 10, tokens: ["ETH", "USDC", "USDT"] },
  { id: "avalanche", name: "Avalanche C-Chain", chainId: 43114, tokens: ["AVAX", "USDC", "USDT"] },
  { id: "robinhood", name: "Robinhood Chain", chainId: null, tokens: ["ETH"], note: "chain id to confirm before enabling" },
] as const;

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Decode base58; returns null on any invalid character. */
export function base58Decode(s: string): Uint8Array | null {
  if (!s) return null;
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  let zeros = 0;
  for (const ch of s) { if (ch === "1") zeros++; else break; }
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes]);
}

/** True for a base58 string that decodes to exactly 32 bytes (a Solana public key). */
export function isSolanaPubkey(s: string): boolean {
  const b = base58Decode(String(s || "").trim());
  return !!b && b.length === 32;
}
/** Shape check only (EIP-55 checksum is verified offline when the address is added). */
export const isEvmShape = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);
/** Shape check only (bech32m checksum is verified offline when the address is added). */
export const isBtcTaprootShape = (s: string) => /^bc1p[02-9ac-hj-np-z]{58}$/.test(s);

export function walletsAreValid(): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  for (const [who, w] of [["buyins", WALLETS.buyins], ["fees", WALLETS.fees]] as const) {
    if (!isSolanaPubkey(w.solana)) problems.push(`${who}.solana`);
    if (!isEvmShape(w.evm)) problems.push(`${who}.evm`);
    if (!isBtcTaprootShape(w.btcTaproot)) problems.push(`${who}.btcTaproot`);
  }
  for (const t of WALLETS.legacySolanaTreasuries) if (!isSolanaPubkey(t)) problems.push("legacy treasury");
  return { ok: problems.length === 0, problems };
}
