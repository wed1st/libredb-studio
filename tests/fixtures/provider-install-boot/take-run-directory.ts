// Takes this process's install directory and ends, for tests/unit/lib/provider-install/run-directory.test.ts:
// `bun take-run-directory.ts <install directory> <how>`. It prints the directory. `exit` ends it with code 3, `end`
// lets it end by itself, `hang` waits for a signal and ends on SIGTERM as the server does, and `beside` leaves a
// neighbour's directory in the replica's first.
import * as fs from "node:fs";
import path from "node:path";
import { emptyReplicaDirectory, runDirectory } from "@/lib/provider-install/run-directory";

const [directory, how] = process.argv.slice(2) as [string, string];
emptyReplicaDirectory(directory, "studio-0");
const own = runDirectory(directory, "studio-0");
fs.writeFileSync(path.join(own, "package.js"), "of this process\n");
if (how === "beside") fs.mkdirSync(path.join(path.dirname(own), "neighbour"));
if (how === "gone") fs.rmSync(path.dirname(own), { recursive: true });
if (how === "locked") fs.chmodSync(path.dirname(own), 0o555);
if (how === "hang") {
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
}
// Last, since the signal comes as soon as this line is read.
console.log(own);
if (how === "exit") process.exit(3);
