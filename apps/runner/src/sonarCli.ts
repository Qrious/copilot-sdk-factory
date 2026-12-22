import { execFileSync } from "node:child_process";
import { brokerAsk, sonarCommand } from "./sonar.ts";

// The entry of `factory-sonar` (apps/runner/bin/factory-sonar). The broker's
// address and the session's token are in the session's environment.
let head: string | undefined;
try {
  head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
} catch {
  // Not in a clone: the findings are shown without the comparison.
}
const outcome = await sonarCommand(process.argv.slice(2), { ask: brokerAsk(process.env.BROKER_URL ?? "", process.env.SESSION_TOKEN ?? ""), ...(head ? { head } : {}) });
(outcome.code === 0 ? console.log : console.error)(outcome.out);
process.exitCode = outcome.code;
