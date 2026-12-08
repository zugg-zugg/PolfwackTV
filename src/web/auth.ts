import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store } from "../core/store.ts";

export const MIN_PASSWORD_LENGTH = 12;
export const SESSION_COOKIE = "session";
const SESSION_MAX_AGE_MS = 30 * 24 * 3600_000;
const SESSION_MAX_IDLE_MS = 7 * 24 * 3600_000;

const FAILURES_BEFORE_LOCKOUT = 5;
const FIRST_LOCKOUT_MS = 60_000;
const MAX_LOCKOUT_MS = 3600_000;
/** Forget an address this long after its last failure. */
const FORGET_AFTER_MS = 24 * 3600_000;
const MAX_TRACKED_ADDRESSES = 10_000;

const sha256 = (text: string) => createHash("sha256").update(text).digest();

interface Attempts {
  failures: number;
  lockouts: number;
  lockedUntil: number;
  lastAt: number;
}

export type LoginResult =
  | { ok: true; cookie: string }
  | { ok: false; retryAfterS?: number };

/** One admin password. Sessions are kept in the database so they survive restarts. */
export class Auth {
  readonly #store: Store;
  readonly #password: Buffer;
  readonly #attempts = new Map<string, Attempts>();
  readonly #now: () => number;

  constructor(store: Store, password: string, now = Date.now) {
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`WEB_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    this.#store = store;
    this.#password = sha256(password);
    this.#now = now;
  }

  /** `secure`: the browser is on HTTPS, so the cookie must never be sent over plain HTTP. */
  login(address: string, password: string, secure = false): LoginResult {
    const now = this.#now();
    const a = this.#attempts.get(address);
    if (a && a.lockedUntil > now) {
      return { ok: false, retryAfterS: Math.ceil((a.lockedUntil - now) / 1000) };
    }
    // Comparing hashes keeps the comparison the same length and constant-time.
    if (timingSafeEqual(sha256(password), this.#password)) {
      this.#attempts.delete(address);
      const id = randomBytes(32).toString("base64url");
      this.#store.createSession(sha256(id).toString("hex"), now);
      return {
        ok: true,
        cookie: cookie(id, SESSION_MAX_AGE_MS / 1000, secure),
      };
    }
    this.#failed(address, a, now);
    const locked = this.#attempts.get(address)!.lockedUntil;
    return locked > now ? { ok: false, retryAfterS: Math.ceil((locked - now) / 1000) } : { ok: false };
  }

  #failed(address: string, a: Attempts | undefined, now: number): void {
    if (this.#attempts.size >= MAX_TRACKED_ADDRESSES) this.#forgetOld(now);
    const entry = a ?? { failures: 0, lockouts: 0, lockedUntil: 0, lastAt: now };
    entry.failures++;
    entry.lastAt = now;
    if (entry.failures >= FAILURES_BEFORE_LOCKOUT) {
      entry.lockedUntil = now + Math.min(MAX_LOCKOUT_MS, FIRST_LOCKOUT_MS * 2 ** entry.lockouts);
      entry.lockouts++;
      entry.failures = 0;
    }
    this.#attempts.set(address, entry);
  }

  #forgetOld(now: number): void {
    for (const [address, a] of this.#attempts) {
      if (now - a.lastAt > FORGET_AFTER_MS) this.#attempts.delete(address);
    }
    // Still full: drop the oldest rather than grow without limit.
    while (this.#attempts.size >= MAX_TRACKED_ADDRESSES) {
      this.#attempts.delete(this.#attempts.keys().next().value!);
    }
  }

  /** True if the request's cookie belongs to a valid session. */
  check(cookieHeader: string | undefined): boolean {
    const id = sessionId(cookieHeader);
    return (
      id !== undefined &&
      this.#store.useSession(
        sha256(id).toString("hex"),
        this.#now(),
        SESSION_MAX_AGE_MS,
        SESSION_MAX_IDLE_MS,
      )
    );
  }

  /** Ends the session and returns a cookie that clears it in the browser. */
  logout(cookieHeader: string | undefined, secure = false): string {
    const id = sessionId(cookieHeader);
    if (id !== undefined) this.#store.deleteSession(sha256(id).toString("hex"));
    return cookie("", 0, secure);
  }
}

function cookie(value: string, maxAgeS: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;
}

function sessionId(cookieHeader: string | undefined): string | undefined {
  for (const part of cookieHeader?.split(";") ?? []) {
    const [name, ...value] = part.trim().split("=");
    if (name === SESSION_COOKIE) return value.join("=") || undefined;
  }
  return undefined;
}
