/**
 * An upstream that never finishes starting: it refuses `initialize` (argument
 * "refuse") or never answers (no argument), and keeps running when its client
 * closes stdin. It reports its pid on stderr, as the gateway's own log lines do.
 */
import { createInterface } from "node:readline";

const refuse = process.argv[2] === "refuse";
process.stderr.write(`${JSON.stringify({ event: "unready upstream", pid: process.pid })}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (refuse && message.method === "initialize") {
    const error = { code: -32603, message: "not starting" };
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error })}\n`);
  }
});
setInterval(() => {}, 60_000);
