import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { TLSSocket } from "node:tls";

/** Optional hardening, all read from environment variables. Off unless set. */
export interface Security {
  /** Paths of the PEM certificate and key. When set, the page is served over HTTPS only. */
  tls: { cert: string; key: string } | null;
  /** Reverse proxies whose X-Forwarded-For and X-Forwarded-Proto headers are believed. */
  trustedProxies: ReadonlySet<string>;
  /** Host names the page answers to. Empty: any. */
  allowedHosts: ReadonlySet<string>;
}

export const NO_SECURITY: Security = { tls: null, trustedProxies: new Set(), allowedHosts: new Set() };

const list = (value: string | undefined) =>
  (value ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");

/**
 * Throws with a message for the log if a setting is wrong. Restarting can't fix that.
 * `prefix`: WEB for the admin page, PORTAL for the watch portal.
 */
export function securityFromEnv(env: NodeJS.ProcessEnv = process.env, prefix = "WEB"): Security {
  const cert = env[`${prefix}_TLS_CERT`]?.trim() || undefined;
  const key = env[`${prefix}_TLS_KEY`]?.trim() || undefined;
  if ((cert === undefined) !== (key === undefined)) {
    throw new Error(`Set both ${prefix}_TLS_CERT and ${prefix}_TLS_KEY, or neither`);
  }
  const proxies = list(env[`${prefix}_TRUSTED_PROXIES`]).map(plainAddress);
  const bad = proxies.find((p) => isIP(p) === 0);
  if (bad !== undefined) {
    throw new Error(`${prefix}_TRUSTED_PROXIES must list IP addresses, not "${bad}"`);
  }
  return {
    tls: cert && key ? { cert, key } : null,
    trustedProxies: new Set(proxies),
    allowedHosts: new Set(list(env[`${prefix}_ALLOWED_HOSTS`]).map((h) => h.toLowerCase())),
  };
}

/** "::ffff:192.168.1.5" -> "192.168.1.5", so IPv4 addresses match however the socket reports them. */
export function plainAddress(address: string): string {
  return address.toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
}

export interface Client {
  /** The browser's address: used for the login lockout and the log. */
  address: string;
  /** True if the browser reached the page over HTTPS, here or at a trusted proxy. */
  secure: boolean;
}

/** Forwarded headers are believed only from a trusted proxy: anyone else could forge them. */
export function clientOf(req: IncomingMessage, security: Security): Client {
  const peer = plainAddress(req.socket.remoteAddress ?? "unknown");
  const direct = { address: peer, secure: (req.socket as TLSSocket).encrypted === true };
  if (!security.trustedProxies.has(peer)) return direct;
  // The proxy appends the address it saw, so the last entry is the only one it vouches for.
  const forwarded = lastValue(req.headers["x-forwarded-for"]);
  const proto = lastValue(req.headers["x-forwarded-proto"])?.toLowerCase();
  return {
    address: forwarded && isIP(plainAddress(forwarded)) ? plainAddress(forwarded) : peer,
    secure: direct.secure || proto === "https",
  };
}

function lastValue(header: string | string[] | undefined): string | undefined {
  const joined = Array.isArray(header) ? header.join(",") : header;
  return joined?.split(",").at(-1)?.trim() || undefined;
}

/**
 * Refuses requests for other host names. That stops DNS rebinding, where a web
 * site points its own name at this server so that a visitor's browser talks to it.
 */
export function hostAllowed(req: IncomingMessage, security: Security): boolean {
  if (security.allowedHosts.size === 0) return true;
  const host = req.headers.host;
  if (!host) return false;
  try {
    const name = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
    return security.allowedHosts.has(name.toLowerCase());
  } catch {
    return false;
  }
}
