/**
 * Keeps one clock across the MPEG-TS of many encoders.
 *
 * Each encoder starts its timestamps near zero. As its packets pass through,
 * every timestamp (PTS, DTS and PCR) is shifted so the source starts just
 * after the latest timestamp of the one before, in either track. Picture and
 * sound then always move forward, whichever track's packet comes first after a
 * join, and the gap at each join stays small.
 *
 * Times are in MPEG-TS's 90 kHz ticks. The stream's clock wraps every 2^33
 * ticks (about 26.5 hours), which players expect; the session clock here
 * does not, so it can keep counting for years.
 */

export const TS_PACKET = 188;
const WRAP = 2 ** 33;
/**
 * Space left after the previous source's last timestamp: covers its last frame
 * (a 21 ms sound frame or a 33 ms picture) and the tracks starting a little apart.
 * Needs one sound frame per PES (see encoderArgs), or the last frames' times are hidden.
 */
const JOIN_GAP = 9_000; // 0.1 s

export class TsClock {
  /** Session time the next source starts at, or undefined to keep the first source's own times. */
  #nextStart: number | undefined;
  /** Added to this source's timestamps; undefined until its first timestamp is seen. */
  #shift: number | undefined;
  /** The latest timestamp written so far, in session time. */
  #latest = -Infinity;

  /** Call before each source's first packet. */
  begin(): void {
    this.#shift = undefined;
    if (this.#latest > -Infinity) this.#nextStart = this.#latest + JOIN_GAP;
  }

  /**
   * Rewrites the timestamps in whole TS packets, in place. Returns false for a
   * packet to leave out: a clock reference from before the source's first
   * timestamp, which can't be placed yet.
   */
  rewrite(packet: Buffer): boolean {
    if (packet.length !== TS_PACKET || packet[0] !== 0x47) return true;
    const control = (packet[3]! >> 4) & 3;
    let payload = 4;
    let pcrAt = -1;
    if (control & 2) {
      const length = packet[4]!;
      if (length > 0 && packet[5]! & 0x10 && length >= 7) pcrAt = 6;
      payload = 5 + length;
    }
    const start = (packet[1]! & 0x40) !== 0;
    if (start && control & 1 && payload + 14 <= TS_PACKET) this.#pes(packet, payload);
    if (pcrAt >= 0) {
      if (this.#shift === undefined) return false;
      writePcr(packet, pcrAt, this.#shifted(readPcr(packet, pcrAt), false));
    }
    return true;
  }

  /** A PES header: 00 00 01, stream id, length, flags, flags, header length, then PTS and DTS. */
  #pes(p: Buffer, at: number): void {
    if (p[at] !== 0 || p[at + 1] !== 0 || p[at + 2] !== 1) return;
    const flags = (p[at + 7]! >> 6) & 3;
    if (!(flags & 2)) return; // no PTS
    const ptsAt = at + 9;
    const dtsAt = flags === 3 ? at + 14 : -1;
    if (dtsAt >= 0 && dtsAt + 5 > TS_PACKET) return;
    const pts = readTime(p, ptsAt);
    const dts = dtsAt >= 0 ? readTime(p, dtsAt) : pts;
    if (this.#shift === undefined) this.#shift = this.#nextStart === undefined ? 0 : this.#nextStart - dts;
    writeTime(p, ptsAt, this.#shifted(pts, true));
    if (dtsAt >= 0) writeTime(p, dtsAt, this.#shifted(dts, true));
  }

  #shifted(time: number, track: boolean): number {
    const session = time + this.#shift!;
    if (track && session > this.#latest) this.#latest = session;
    return ((session % WRAP) + WRAP) % WRAP;
  }
}

/** A 33-bit time in a PES header's 5 bytes, split 3 + 15 + 15 bits around marker bits. */
export function readTime(p: Buffer, at: number): number {
  const high = (p[at]! >> 1) & 7;
  const middle = (p[at + 1]! << 7) | (p[at + 2]! >> 1);
  const low = (p[at + 3]! << 7) | (p[at + 4]! >> 1);
  return high * 2 ** 30 + middle * 2 ** 15 + low;
}

export function writeTime(p: Buffer, at: number, time: number): void {
  const high = Math.floor(time / 2 ** 30) & 7;
  const rest = time % 2 ** 30;
  const middle = rest >> 15;
  const low = rest & 0x7fff;
  p[at] = (p[at]! & 0xf0) | (high << 1) | 1; // keeps the 4-bit prefix
  p[at + 1] = middle >> 7;
  p[at + 2] = ((middle & 0x7f) << 1) | 1;
  p[at + 3] = low >> 7;
  p[at + 4] = ((low & 0x7f) << 1) | 1;
}

/** The 33-bit base of a program clock reference; the 9-bit extension is left as it is. */
export function readPcr(p: Buffer, at: number): number {
  return p[at]! * 2 ** 25 + p[at + 1]! * 2 ** 17 + p[at + 2]! * 2 ** 9 + p[at + 3]! * 2 + (p[at + 4]! >> 7);
}

export function writePcr(p: Buffer, at: number, base: number): void {
  p[at] = Math.floor(base / 2 ** 25) & 0xff;
  p[at + 1] = Math.floor(base / 2 ** 17) & 0xff;
  p[at + 2] = Math.floor(base / 2 ** 9) & 0xff;
  p[at + 3] = Math.floor(base / 2) & 0xff;
  p[at + 4] = ((base & 1) << 7) | (p[at + 4]! & 0x7f);
}
