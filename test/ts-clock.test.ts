import assert from "node:assert/strict";
import { test } from "node:test";
import { readPcr, readTime, TS_PACKET, TsClock, writePcr, writeTime } from "../src/streamer/ts-clock.ts";

const S = 90_000; // ticks per second
/** Seconds to whole ticks. */
const t = (seconds: number) => Math.round(seconds * S);

/** A TS packet starting a PES, optionally with a clock reference, as FFmpeg writes them. */
function pes(pid: number, pts: number, { dts, pcr }: { dts?: number; pcr?: number } = {}): Buffer {
  const p = Buffer.alloc(TS_PACKET, 0xff);
  p[0] = 0x47;
  p[1] = 0x40 | (pid >> 8);
  p[2] = pid & 0xff;
  let at = 4;
  if (pcr !== undefined) {
    p[3] = 0x30;
    p[4] = 7;
    p[5] = 0x10;
    p[10] = 0x7e; // reserved bits, extension 0
    p[11] = 0;
    writePcr(p, 6, pcr);
    at = 12;
  } else p[3] = 0x10;
  p.set([0, 0, 1, pid === 0x100 ? 0xe0 : 0xc0, 0, 0, 0x80, dts === undefined ? 0x80 : 0xc0, dts === undefined ? 5 : 10], at);
  p[at + 9] = dts === undefined ? 0x20 : 0x30;
  writeTime(p, at + 9, pts);
  if (dts !== undefined) {
    p[at + 14] = 0x10;
    writeTime(p, at + 14, dts);
  }
  return p;
}

const ptsOf = (p: Buffer) => readTime(p, (p[3]! & 0x20 ? 5 + p[4]! : 4) + 9);
const pcrOf = (p: Buffer) => readPcr(p, 6);
const VIDEO = 0x100;
const AUDIO = 0x101;

test("33-bit times and clock references survive a round trip", () => {
  for (const x of [0, 1, 126_000, 2 ** 30 - 1, 2 ** 30, 2 ** 32 + 12_345, 2 ** 33 - 1]) {
    const p = pes(VIDEO, x, { dts: x, pcr: x });
    assert.equal(ptsOf(p), x);
    assert.equal(readTime(p, 12 + 14), x);
    assert.equal(pcrOf(p), x);
    assert.equal(p[12 + 9]! >> 4, 0x3, "PTS prefix kept");
    assert.equal(p[12 + 14]! >> 4, 0x1, "DTS prefix kept");
    assert.equal(p[10]! & 0x7e, 0x7e, "PCR reserved bits kept");
  }
});

test("the first source keeps its times; the next carries on after the latest of either track", () => {
  const clock = new TsClock();
  clock.begin();
  const first = [pes(VIDEO, t(1.4), { pcr: t(1.3) }), pes(AUDIO, t(1.4)), pes(VIDEO, t(4.4)), pes(AUDIO, t(4.45))];
  for (const p of first) assert.ok(clock.rewrite(p));
  assert.deepEqual(first.map(ptsOf), [t(1.4), t(1.4), t(4.4), t(4.45)]);

  // The next encoder starts from zero again, audio slightly before video.
  clock.begin();
  const second = [pes(VIDEO, t(1.4167), { pcr: t(1.3167) }), pes(AUDIO, t(1.4)), pes(VIDEO, t(1.45))];
  for (const p of second) assert.ok(clock.rewrite(p));
  const [video, audio, next] = second.map(ptsOf);
  assert.ok(audio! > t(4.45), `audio went back: ${audio! / S}`);
  assert.ok(video! > t(4.45) && video! - t(4.45) <= t(0.1) + 1, `gap ${(video! - t(4.45)) / S}s`);
  assert.equal(next! - video!, t(1.45) - t(1.4167));
  assert.equal(pcrOf(second[0]!), video! - t(0.1), "PCR moves with the timestamps");
});

test("a clock reference before the source's first timestamp is left out", () => {
  const clock = new TsClock();
  clock.begin();
  const lonely = Buffer.from(pes(VIDEO, 0, { pcr: t(5) }));
  lonely[1] = 0x01; // not a PES start
  assert.equal(clock.rewrite(lonely), false);
  assert.ok(clock.rewrite(pes(VIDEO, t(1.4), { pcr: t(1.3) })));
});

test("other packets pass through untouched", () => {
  const clock = new TsClock();
  clock.begin();
  const pat = Buffer.alloc(TS_PACKET, 0xff);
  pat.set([0x47, 0x40, 0x00, 0x10, 0x00, 0x00, 0xb0, 0x0d], 0);
  const before = Buffer.from(pat);
  assert.ok(clock.rewrite(pat));
  assert.deepEqual(pat, before);
});

test("the stream's clock wraps at 2^33 while the session clock keeps counting", () => {
  const clock = new TsClock();
  clock.begin();
  const late = pes(VIDEO, 2 ** 33 - t(0.05));
  assert.ok(clock.rewrite(late));
  clock.begin();
  const next = pes(VIDEO, t(1.4));
  assert.ok(clock.rewrite(next));
  assert.equal(ptsOf(next), t(0.05), "wrapped to just after zero");
  clock.begin();
  const after = pes(VIDEO, t(1.4));
  assert.ok(clock.rewrite(after));
  assert.equal(ptsOf(after), t(0.15), "and keeps going from there");
});
