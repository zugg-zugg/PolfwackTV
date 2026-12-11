/**
 * Stands in for FFmpeg in tests, in both roles the relay output uses it for.
 *
 * Sender (reads pipe:0): appends what it reads to the destination file, and
 * logs "start" to <destination>.starts. A destination containing "refuse"
 * fails at once and prints the destination, as FFmpeg does.
 *
 * Encoder (writes pipe:1): writes MPEG-TS-sized packets in uneven chunks and
 * reports progress on fd 3. The input file's name picks the behaviour:
 * "corrupt" fails, "hang" writes nothing, "empty" exits with no output,
 * "short" stops after 0.3 s. Others, and the slate, run until killed.
 */
import { appendFileSync, createWriteStream } from "node:fs";

const args = process.argv.slice(2);
if (args.includes("pipe:0")) {
  const destination = args.at(-1);
  if (destination.includes("refuse")) {
    console.error(`${destination}: Connection refused`);
    process.exit(1);
  }
  appendFileSync(`${destination}.starts`, "start\n");
  const out = createWriteStream(destination, { flags: "a" });
  process.stdin.pipe(out);
  process.stdin.on("end", () => out.end(() => process.exit(0)));
} else {
  const input = args.find((a) => a.startsWith("file:")) ?? "slate";
  const progress = createWriteStream(null, { fd: 3 });
  if (input.includes("corrupt")) {
    console.error(`${input}: Invalid data found when processing input`);
    process.exit(1);
  }
  if (input.includes("empty")) process.exit(0);
  if (input.includes("hang")) setInterval(() => {}, 1_000);
  else {
    const started = Date.now();
    const packet = Buffer.alloc(188, 0x47);
    let sent = 0;
    const timer = setInterval(() => {
      // 3.5 packets at a time, so chunks never line up with packets.
      process.stdout.write(Buffer.concat([packet, packet, packet, packet.subarray(0, 94)]));
      sent += 3.5;
      const us = (Date.now() - started) * 1000;
      progress.write(`frame=${Math.floor(sent)}\nout_time_us=${us}\nprogress=continue\n`);
      if (input.includes("short") && Date.now() - started > 300) {
        clearInterval(timer);
        process.stdout.write(packet.subarray(0, 94)); // finish the half packet
        progress.end(`out_time_us=${us}\nprogress=end\n`, () => process.exit(0));
      }
    }, 20);
  }
}
