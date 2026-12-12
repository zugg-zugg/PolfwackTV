import type { IncomingMessage, ServerResponse } from "node:http";
import type { Log } from "../core/log.ts";
import type { Buddy, InstantMessage, LobbyMessage, Store } from "../core/store.ts";
import type { Viewer, Viewers } from "./viewers.ts";

/** How long messages are kept. Messages to someone offline wait this long for them. */
export const KEEP_MESSAGES_MS = 30 * 24 * 3600_000;
export const MESSAGE_MAX = 1000;
export const AWAY_MAX = 200;
/** How long the lobby chat room keeps its messages. */
export const KEEP_LOBBY_MS = 7 * 24 * 3600_000;
/** Each person may send this many messages per window. */
const SENDS_PER_WINDOW = 20;
const SEND_WINDOW_MS = 20_000;
/** Comments keep proxies such as Cloudflare from closing a quiet stream. */
const KEEPALIVE_MS = 25_000;
/** Long-lived streams check the session again this often, so a lost role ends them. */
const RECHECK_STREAM_MS = 5 * 60_000;
const STREAMS_PER_USER = 5;
const STREAMS_TOTAL = 1000;
const PRUNE_MS = 3600_000;

interface Stream {
  res: ServerResponse;
  userId: string;
  session: string;
}

export interface BuddyView {
  id: string;
  name: string;
  avatar: string | null;
  online: boolean;
  watching: boolean;
  away: string | null;
  /** Only ever true on your own entry: others who are invisible look offline. */
  invisible: boolean;
}

export class Messenger {
  readonly #store: Store;
  readonly #viewers: Viewers;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #streams = new Map<string, Set<Stream>>();
  readonly #sends = new Map<string, number[]>();
  #presenceTimer: NodeJS.Timeout | undefined;
  readonly #timers: NodeJS.Timeout[];

  constructor(o: { store: Store; viewers: Viewers; log: Log; now?: () => number }) {
    this.#store = o.store;
    this.#viewers = o.viewers;
    this.#log = o.log;
    this.#now = o.now ?? Date.now;
    this.#timers = [
      setInterval(() => this.#broadcast(": keepalive\n\n"), KEEPALIVE_MS),
      setInterval(() => this.prune(), PRUNE_MS),
    ];
    for (const t of this.#timers) t.unref();
    this.prune();
  }

  close(): void {
    for (const t of this.#timers) clearInterval(t);
    clearTimeout(this.#presenceTimer);
    for (const set of this.#streams.values()) for (const s of set) s.res.end();
    this.#streams.clear();
  }

  prune(): void {
    const n = this.#store.pruneMessages(this.#now() - KEEP_MESSAGES_MS);
    if (n > 0) this.#log.info({ source: "portal", messages: n }, "messenger: old messages deleted");
    this.#store.pruneLobby(this.#now() - KEEP_LOBBY_MS);
  }

  online(userId: string): boolean {
    return (this.#streams.get(userId)?.size ?? 0) > 0;
  }

  /**
   * Everyone who may be messaged, as `viewerId` sees them. People who are
   * invisible look offline and not watching to everyone else.
   */
  buddies(watchGapMs: number, viewerId: string): BuddyView[] {
    const t = this.#now();
    return this.#store.buddies().map((b: Buddy) => {
      const hidden = b.invisible && b.id !== viewerId;
      return {
        id: b.id,
        name: b.name,
        avatar: b.avatar,
        online: !hidden && this.online(b.id),
        watching: !hidden && b.watchingAt !== null && t - b.watchingAt <= watchGapMs,
        away: hidden ? null : b.away,
        invisible: b.invisible && b.id === viewerId,
      };
    });
  }

  setInvisible(viewer: Viewer, invisible: boolean): boolean {
    this.#store.setInvisible(viewer.userId, invisible);
    this.presenceChanged();
    return invisible;
  }

  // ---- the lobby chat room ----

  /** Someone's message to the room. */
  lobbySay(from: Viewer, text: string): LobbyMessage {
    const body = text.replace(/\r\n?/g, "\n").trim();
    if (body === "") throw new MessengerError(400, "Type a message first.");
    if (body.length > MESSAGE_MAX) throw new MessengerError(400, `Messages can be up to ${MESSAGE_MAX} characters.`);
    if (this.#tooMany(from.userId)) throw new MessengerError(429, "Slow down: you're sending messages too fast.");
    return this.#lobby(this.#store.lobbySay(from.userId, from.name, body, this.#now()));
  }

  /** The room's own notice, such as what's playing now. */
  lobbyNotice(text: string): LobbyMessage {
    return this.#lobby(this.#store.lobbySay(null, "PolfwackTV", text, this.#now()));
  }

  #lobby(message: LobbyMessage): LobbyMessage {
    this.#broadcast(`event: lobby\ndata: ${JSON.stringify(message)}\n\n`);
    return message;
  }

  /** Opens a viewer's event stream. Returns false if too many are open. */
  connect(viewer: Viewer, req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): boolean {
    const total = [...this.#streams.values()].reduce((n, s) => n + s.size, 0);
    const mine = this.#streams.get(viewer.userId) ?? new Set<Stream>();
    if (total >= STREAMS_TOTAL || mine.size >= STREAMS_PER_USER) return false;

    res.writeHead(200, {
      ...headers,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 5000\n\n");
    const stream: Stream = { res, userId: viewer.userId, session: viewer.session };
    const cameOnline = mine.size === 0;
    mine.add(stream);
    this.#streams.set(viewer.userId, mine);
    if (cameOnline) this.presenceChanged();

    const cookie = req.headers.cookie;
    const recheck = setInterval(async () => {
      if (!(await this.#viewers.check(cookie).catch(() => undefined))) res.end();
    }, RECHECK_STREAM_MS);
    recheck.unref();

    const done = () => {
      clearInterval(recheck);
      const set = this.#streams.get(viewer.userId);
      if (!set?.delete(stream)) return;
      if (set.size === 0) {
        this.#streams.delete(viewer.userId);
        this.presenceChanged();
      }
    };
    res.on("close", done);
    res.on("error", done);
    return true;
  }

  /** Closes the streams of one session, after logging off. */
  endSession(session: string): void {
    for (const set of this.#streams.values()) for (const s of set) if (s.session === session) s.res.end();
  }

  /** Validates, stores and delivers a message. */
  send(from: Viewer, to: string, text: string): { message: InstantMessage; away: string | null } {
    const body = text.replace(/\r\n?/g, "\n").trim();
    if (body === "") throw new MessengerError(400, "Type a message first.");
    if (body.length > MESSAGE_MAX) throw new MessengerError(400, `Messages can be up to ${MESSAGE_MAX} characters.`);
    if (to === from.userId) throw new MessengerError(400, "You can't message yourself.");
    if (!this.#store.isBuddy(to)) throw new MessengerError(404, "That person isn't on PolfwackTV any more.");
    if (this.#tooMany(from.userId)) throw new MessengerError(429, "Slow down: you're sending messages too fast.");
    const message = this.#store.sendIm(from.userId, to, body, this.#now());
    const event = `event: message\ndata: ${JSON.stringify(message)}\n\n`;
    this.#to(to, event);
    this.#to(from.userId, event); // the sender's other tabs
    return { message, away: this.#store.away(to) };
  }

  setAway(viewer: Viewer, message: string | null): string | null {
    const text = message?.trim() || null;
    if (text !== null && text.length > AWAY_MAX) throw new MessengerError(400, `Away messages can be up to ${AWAY_MAX} characters.`);
    this.#store.setAway(viewer.userId, text);
    this.presenceChanged();
    return text;
  }

  /** Tells everyone to refresh their buddy list. Bunched up, so a burst of changes sends one event. */
  presenceChanged(): void {
    if (this.#presenceTimer) return;
    this.#presenceTimer = setTimeout(() => {
      this.#presenceTimer = undefined;
      this.#broadcast("event: buddies\ndata: {}\n\n");
    }, 300);
    this.#presenceTimer.unref();
  }

  /** Lets the sender's other tabs know a conversation was read. */
  read(viewer: Viewer, from: string): void {
    this.#store.markRead(viewer.userId, from, this.#now());
    this.#to(viewer.userId, `event: read\ndata: ${JSON.stringify({ from })}\n\n`);
  }

  #to(userId: string, chunk: string): void {
    for (const s of this.#streams.get(userId) ?? []) s.res.write(chunk);
  }

  #broadcast(chunk: string): void {
    for (const set of this.#streams.values()) for (const s of set) s.res.write(chunk);
  }

  #tooMany(userId: string): boolean {
    const t = this.#now();
    const recent = (this.#sends.get(userId) ?? []).filter((at) => t - at < SEND_WINDOW_MS);
    if (recent.length >= SENDS_PER_WINDOW) return true;
    recent.push(t);
    this.#sends.set(userId, recent);
    if (this.#sends.size > 10_000) this.#sends.clear();
    return false;
  }
}

export class MessengerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
