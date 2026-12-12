import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import type { Log } from "../core/log.ts";
import type { Store } from "../core/store.ts";
import { type Discord, DiscordError, type Member } from "./discord.ts";

export const SESSION_COOKIE = "pwtv_session";
const SESSION_MAX_AGE_MS = 30 * 24 * 3600_000;
const SESSION_MAX_IDLE_MS = 14 * 24 * 3600_000;
/** How often the viewer's role is checked again with Discord. */
export const RECHECK_MS = 10 * 60_000;
/** While Discord can't be reached, a viewer last confirmed this recently keeps access. */
const GRACE_MS = 60 * 60_000;

export interface Viewer {
  /** The session's hash, as stored. */
  session: string;
  userId: string;
  name: string;
  avatar: string | null;
  watchingAt: number | null;
  /** Holds the admin role (ADMIN_DISCORD_ROLE), as of the last check. */
  admin: boolean;
  /** Discord Nitro, and boosting the server: casino badges and bonuses. */
  nitro: boolean;
  booster: boolean;
}

/** Login failed for a reason the viewer should see. */
export class LoginRefused extends Error {
  readonly reason: "not-member" | "no-role" | "denied" | "unavailable";
  constructor(reason: LoginRefused["reason"]) {
    super(reason);
    this.reason = reason;
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Who is watching. A viewer must be in the server and hold the watcher role, at
 * login and again every 10 minutes. Discord's refresh token is kept encrypted, so
 * a copy of the database alone can't be used to reach anyone's account.
 */
export class Viewers {
  readonly #store: Store;
  readonly #discord: Discord;
  readonly #roleId: string;
  readonly #adminRoleId: string | null;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #key: Buffer;
  /** Role checks in progress. Discord's refresh tokens work once, so never run two for a session. */
  readonly #checking = new Map<string, Promise<Viewer | undefined>>();

  constructor(opts: {
    store: Store;
    discord: Discord;
    roleId: string;
    /** People with this role also get the Control Panel. None if empty. */
    adminRoleId?: string | null;
    secret: string;
    log: Log;
    now?: () => number;
  }) {
    this.#store = opts.store;
    this.#discord = opts.discord;
    this.#roleId = opts.roleId;
    this.#adminRoleId = opts.adminRoleId || null;
    this.#log = opts.log;
    this.#now = opts.now ?? Date.now;
    this.#key = Buffer.from(hkdfSync("sha256", opts.secret, "polfwacktv", "portal refresh tokens", 32));
  }

  /** Finishes a Discord login. Returns the new session's cookie value and the viewer. */
  async login(code: string): Promise<{ id: string; member: Member }> {
    let tokens;
    let member;
    try {
      tokens = await this.#discord.exchange(code);
      member = await this.#discord.member(tokens.accessToken);
    } catch (error) {
      if (error instanceof DiscordError) throw new LoginRefused(error.kind);
      throw error;
    }
    if (member === null) {
      await this.#discord.revoke(tokens.refreshToken);
      throw new LoginRefused("not-member");
    }
    if (!member.roles.includes(this.#roleId)) {
      await this.#discord.revoke(tokens.refreshToken);
      throw new LoginRefused("no-role");
    }
    const id = randomBytes(32).toString("base64url");
    const now = this.#now();
    this.#store.createPortalSession(sha256(id), {
      userId: member.userId,
      name: member.name,
      avatar: member.avatar,
      refreshToken: this.#seal(tokens.refreshToken),
      createdAt: now,
      checkedAt: now,
      admin: this.#isAdmin(member),
      nitro: member.nitro,
      booster: member.booster,
    });
    return { id, member };
  }

  /** The viewer the cookie belongs to, if they may still watch. */
  async check(cookieHeader: string | undefined): Promise<Viewer | undefined> {
    const id = readCookie(cookieHeader, SESSION_COOKIE);
    if (id === undefined) return undefined;
    const hash = sha256(id);
    const now = this.#now();
    const s = this.#store.usePortalSession(hash, now, SESSION_MAX_AGE_MS, SESSION_MAX_IDLE_MS);
    if (!s) return undefined;
    const viewer: Viewer = {
      session: hash,
      userId: s.userId,
      name: s.name,
      avatar: s.avatar,
      watchingAt: s.watchingAt,
      admin: s.admin,
      nitro: s.nitro,
      booster: s.booster,
    };
    if (now - s.checkedAt < RECHECK_MS) return viewer;
    let running = this.#checking.get(hash);
    if (!running) {
      running = this.#recheck(hash, viewer, s.refreshToken, s.checkedAt).finally(() => this.#checking.delete(hash));
      this.#checking.set(hash, running);
    }
    return running;
  }

  async #recheck(hash: string, viewer: Viewer, sealed: string, checkedAt: number): Promise<Viewer | undefined> {
    const end = (why: string) => {
      this.#store.deletePortalSession(hash);
      this.#log.info({ source: "portal", user: viewer.userId, name: viewer.name, why }, "portal: access ended");
      return undefined;
    };
    try {
      const tokens = await this.#discord.refresh(this.#open(sealed));
      const member = await this.#discord.member(tokens.accessToken);
      if (member === null) return end("left the server");
      if (!member.roles.includes(this.#roleId)) return end("no longer has the watcher role");
      this.#store.renewPortalSession(hash, {
        name: member.name,
        avatar: member.avatar,
        refreshToken: this.#seal(tokens.refreshToken),
        checkedAt: this.#now(),
        admin: this.#isAdmin(member),
        nitro: member.nitro,
        booster: member.booster,
      });
      return {
        ...viewer,
        name: member.name,
        avatar: member.avatar,
        admin: this.#isAdmin(member),
        nitro: member.nitro,
        booster: member.booster,
      };
    } catch (error) {
      if (error instanceof DiscordError && error.kind === "denied") return end("Discord ended the login");
      if (this.#now() - checkedAt < GRACE_MS) {
        this.#log.warn({ err: error, user: viewer.userId }, "portal: could not check a viewer's role, trying again later");
        return viewer;
      }
      return end("Discord unreachable for too long");
    }
  }

  /** Ends the session here and Discord's access to the account. */
  async logout(cookieHeader: string | undefined): Promise<void> {
    const id = readCookie(cookieHeader, SESSION_COOKIE);
    if (id === undefined) return;
    const hash = sha256(id);
    const s = this.#store.usePortalSession(hash, this.#now(), SESSION_MAX_AGE_MS, SESSION_MAX_IDLE_MS);
    this.#store.deletePortalSession(hash);
    if (s) {
      try {
        await this.#discord.revoke(this.#open(s.refreshToken));
      } catch {
        // already unusable
      }
    }
  }

  #isAdmin(member: Member): boolean {
    return this.#adminRoleId !== null && member.roles.includes(this.#adminRoleId);
  }

  #seal(text: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
  }

  #open(sealed: string): string {
    const raw = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    try {
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    } catch {
      // DISCORD_CLIENT_SECRET changed: the old tokens can't be read, so Discord would refuse them anyway.
      throw new DiscordError("denied", "stored login can't be decrypted");
    }
  }
}

export function sessionCookie(value: string, maxAgeS: number, secure: boolean): string {
  // Lax, not Strict: the login comes back from discord.com, and must arrive with the state cookie.
  return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;
}

export const SESSION_MAX_AGE_S = SESSION_MAX_AGE_MS / 1000;

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of header?.split(";") ?? []) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=") || undefined;
  }
  return undefined;
}
