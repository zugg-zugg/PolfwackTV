/**
 * Discord's OAuth2 login, with the scopes `identify` and `guilds.members.read`:
 * the viewer's name, avatar and roles in one server. Nothing else, and never the
 * bot token. https://discord.com/developers/docs/topics/oauth2
 */

export interface DiscordApp {
  clientId: string;
  clientSecret: string;
  /** PORTAL_PUBLIC_URL + /auth/callback, exactly as registered in the Developer Portal. */
  redirectUri: string;
  guildId: string;
  /** Base URL of the API. Tests point it at a fake. */
  api?: string;
  /** Where the viewer's browser is sent to log in. */
  authorizeUrl?: string;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

export interface Member {
  userId: string;
  /** The server nickname, else the display name, else the user name. */
  name: string;
  avatar: string;
  roles: string[];
  /** Boosts this server (premium_since is set). */
  booster: boolean;
  /** Has Discord Nitro (premium_type is not 0). */
  nitro: boolean;
}

/** `denied`: Discord said no (token revoked, app removed). `unavailable`: try again later. */
export class DiscordError extends Error {
  readonly kind: "denied" | "unavailable";
  constructor(kind: "denied" | "unavailable", message: string) {
    super(message);
    this.kind = kind;
  }
}

const SCOPES = "identify guilds.members.read";
const TIMEOUT_MS = 10_000;

export class Discord {
  readonly #app: DiscordApp;
  readonly #api: string;

  constructor(app: DiscordApp) {
    this.#app = app;
    this.#api = app.api ?? "https://discord.com/api/v10";
  }

  /** `prompt: "none"` skips Discord's consent screen for someone who already agreed. */
  loginUrl(state: string, prompt: "none" | "consent" = "consent"): string {
    const url = new URL(this.#app.authorizeUrl ?? "https://discord.com/oauth2/authorize");
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: this.#app.clientId,
      scope: SCOPES,
      redirect_uri: this.#app.redirectUri,
      state,
      prompt,
    }).toString();
    return url.toString();
  }

  exchange(code: string): Promise<Tokens> {
    return this.#token({ grant_type: "authorization_code", code, redirect_uri: this.#app.redirectUri });
  }

  /** Discord replaces the refresh token every time: store the new one. */
  refresh(refreshToken: string): Promise<Tokens> {
    return this.#token({ grant_type: "refresh_token", refresh_token: refreshToken });
  }

  /** The viewer's membership of the server, or null if they aren't in it. */
  async member(accessToken: string): Promise<Member | null> {
    const res = await this.#fetch(`${this.#api}/users/@me/guilds/${this.#app.guildId}/member`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 404) return null;
    const m = (await this.#json(res)) as {
      nick?: string | null;
      avatar?: string | null;
      roles?: string[];
      premium_since?: string | null;
      user?: { id: string; username: string; global_name?: string | null; avatar?: string | null };
    };
    if (!m.user) throw new DiscordError("unavailable", "Discord sent a member without a user");
    return {
      userId: m.user.id,
      name: m.nick || m.user.global_name || m.user.username,
      avatar: avatarUrl(this.#app.guildId, m.user.id, m.avatar ?? null, m.user.avatar ?? null),
      roles: m.roles ?? [],
      booster: Boolean(m.premium_since),
      nitro: await this.#nitro(accessToken),
    };
  }

  /** From /users/@me (identify scope). Only a badge, so any failure just means no. */
  async #nitro(accessToken: string): Promise<boolean> {
    try {
      const res = await this.#fetch(`${this.#api}/users/@me`, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!res.ok) return false;
      const me = (await res.json()) as { premium_type?: number | null };
      return Boolean(me.premium_type);
    } catch {
      return false;
    }
  }

  /** Ends the app's access to the viewer's account. Best effort: errors are ignored. */
  async revoke(token: string): Promise<void> {
    try {
      await this.#fetch(`${this.#api}/oauth2/token/revoke`, {
        method: "POST",
        headers: this.#basic(),
        body: new URLSearchParams({ token, token_type_hint: "refresh_token" }),
      });
    } catch {
      // The session is deleted here either way.
    }
  }

  async #token(params: Record<string, string>): Promise<Tokens> {
    const res = await this.#fetch(`${this.#api}/oauth2/token`, {
      method: "POST",
      headers: this.#basic(),
      body: new URLSearchParams(params),
    });
    const body = (await this.#json(res)) as { access_token?: string; refresh_token?: string };
    if (!body.access_token || !body.refresh_token) {
      throw new DiscordError("unavailable", "Discord's token response was incomplete");
    }
    return { accessToken: body.access_token, refreshToken: body.refresh_token };
  }

  #basic() {
    const pair = `${encodeURIComponent(this.#app.clientId)}:${encodeURIComponent(this.#app.clientSecret)}`;
    return { Authorization: `Basic ${Buffer.from(pair).toString("base64")}` };
  }

  async #fetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      throw new DiscordError("unavailable", `could not reach Discord: ${(error as Error).message}`);
    }
  }

  async #json(res: Response): Promise<unknown> {
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new DiscordError("denied", `Discord refused: HTTP ${res.status}`);
    }
    if (!res.ok) throw new DiscordError("unavailable", `Discord answered HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new DiscordError("unavailable", "Discord sent something that isn't JSON");
    }
  }
}

/** The server avatar if set, else the account's, else one of Discord's default ones. */
export function avatarUrl(guildId: string, userId: string, memberHash: string | null, userHash: string | null): string {
  const cdn = "https://cdn.discordapp.com";
  if (memberHash) return `${cdn}/guilds/${guildId}/users/${userId}/avatars/${memberHash}.png?size=128`;
  if (userHash) return `${cdn}/avatars/${userId}/${userHash}.png?size=128`;
  return `${cdn}/embed/avatars/${Number((BigInt(userId) >> 22n) % 6n)}.png`;
}
