/**
 * Stands in for FFmpeg in tests: writes real H.264 and Opus in the same container
 * as fast as it is read. Usage: fake-ffmpeg.mjs <seconds> [noaudio] [fail]
 */
import { writeSync } from "node:fs";
import { Decoder, Demuxer, Encoder, Muxer } from "node-av";

const [seconds, ...flags] = process.argv.slice(2);
const graph = [`testsrc2=s=320x180:r=30:d=${seconds},format=yuv420p[out0]`];
if (!flags.includes("noaudio"))
  graph.push(`sine=r=48000:d=${seconds},aformat=sample_fmts=s16:channel_layouts=stereo[out1]`);

const input = await Demuxer.open(graph.join(";"), { format: "lavfi" });
const output = await Muxer.open(
  {
    write(buffer) {
      writeSync(1, buffer);
      return buffer.length;
    },
  },
  { format: "nut" },
);
const tracks = new Map();
for (const [stream, codec, options] of [
  [input.video(), "libx264", { preset: "ultrafast", bf: 0, g: 30 }],
  [input.audio(), "libopus", {}],
]) {
  if (!stream) continue;
  const encoder = await Encoder.create(codec, { timeBase: stream.timeBase, options });
  const decoder = await Decoder.create(stream);
  tracks.set(stream.index, { encoder, decoder, out: output.addStream(encoder) });
}
const write = async ({ encoder, out }, frame) => {
  for (const packet of await encoder.encodeAll(frame)) await output.writePacket(packet, out);
};
for await (const packet of input.packets()) {
  if (!packet) continue;
  const track = tracks.get(packet.streamIndex);
  for (const frame of await track.decoder.decodeAll(packet)) await write(track, frame);
}
for (const track of tracks.values()) await write(track, null);
await output.close();
if (flags.includes("fail")) {
  console.error("simulated decode failure");
  process.exit(1);
}
process.exit(0);
