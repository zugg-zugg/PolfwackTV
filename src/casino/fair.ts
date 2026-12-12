import { createHash, createHmac, randomBytes } from "node:crypto";

/**
 * Provably fair randomness. Before playing, the player sees the SHA-256 hash of
 * a secret server seed, and picks their own client seed. Each bet uses
 * HMAC-SHA256(serverSeed, "clientSeed:nonce:round"), so neither side can choose
 * the outcome. After the server seed is rotated it is revealed, and anyone can
 * check every bet made with it by repeating this function.
 */

export const newServerSeed = (): string => randomBytes(32).toString("hex");
export const hashSeed = (serverSeed: string): string => createHash("sha256").update(serverSeed).digest("hex");
export const newClientSeed = (): string => randomBytes(8).toString("hex");

/** `count` numbers in [0, 1), each from 4 bytes of the HMAC output. */
export function floats(serverSeed: string, clientSeed: string, nonce: number, count: number): number[] {
  const out: number[] = [];
  for (let round = 0; out.length < count; round++) {
    const bytes = createHmac("sha256", serverSeed).update(`${clientSeed}:${nonce}:${round}`).digest();
    for (let i = 0; i + 4 <= bytes.length && out.length < count; i += 4) {
      out.push(bytes[i]! / 256 + bytes[i + 1]! / 256 ** 2 + bytes[i + 2]! / 256 ** 3 + bytes[i + 3]! / 256 ** 4);
    }
  }
  return out;
}
