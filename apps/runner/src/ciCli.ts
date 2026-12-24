import { execFileSync } from "node:child_process";
import { ciCommand } from "./ci.ts";
import { brokerAsk } from "./sonar.ts";

// The entry of `factory-ci` (apps/runner/bin/factory-ci). The broker's address
// and the session's token are in the session's environment.
let head: string | undefined;
try {
  head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
} catch {
  // Not in a clone: the builds are shown without the comparison.
}
const ask = brokerAsk(process.env.BROKER_URL ?? "", process.env.SESSION_TOKEN ?? "", fetch, "/session/builds");
const outcome = await ciCommand(process.argv.slice(2), { ask: () => ask(""), ...(head ? { head } : {}) });
(outcome.code === 0 ? console.log : console.error)(outcome.out);
process.exitCode = outcome.code;
