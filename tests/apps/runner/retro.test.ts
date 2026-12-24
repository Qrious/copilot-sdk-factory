import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHAT_OPENING, type Assignment, type KeptFix } from "@cf/shared";
import { changeSince, takeover } from "../../../apps/runner/src/retro.ts";

const assignment = (over: Partial<Assignment> = {}): Assignment => ({
  goalId: "g1", title: "Add CSV export", description: "Export the order list.", tier: "routine", repoId: "orders-api", defaultBranch: "main",
  branch: "factory/g1", gitPath: "/git/orders-api", path: "orders-api", alongside: [], commands: {}, model: "auto", timeoutMinutes: 45,
  commitName: "n", commitEmail: "e@example.invalid", interactive: { idleMinutes: 20, maxMinutes: 240 }, retro: {}, ...over,
});

function board() {
  const events: Array<{ type: string; text: string; data?: Record<string, unknown> }> = [];
  return { events, event: (type: string, text: string, data?: Record<string, unknown>) => void events.push({ type, text, ...(data ? { data } : {}) }) };
}

const fix: KeptFix = { files: [{ path: "src/a.ts", added: 3, removed: 1 }], added: 3, removed: 1, patch: "+const a = 1;", cut: false };

test("a session that is not a conversation, or a factory that does not ask for it, keeps nothing", () => {
  assert.equal(takeover(assignment({ interactive: undefined })), undefined);
  assert.equal(takeover(assignment({ retro: undefined })), undefined);
});

test("a conversation is sent as what was changed and what the classifier made of it", async () => {
  const taken = takeover(assignment(), async () => fix)!;
  taken.agent("A first version is in src/a.ts.");
  taken.person("Not a new service: extend OrderService.");
  taken.agent("Moved it.");
  await taken.close("/work/orders-api", "abc");
  const to = board();
  let asked = "";
  await taken.report(to, async (prompt) => { asked = prompt; return "```json\n{\"category\":\"missing_context\",\"wentWrong\":\"x\"}\n```"; });
  assert.deepEqual(to.events.map((e) => e.type), ["runner.fix", "runner.retro"]);
  assert.equal(to.events[0]!.text, "+const a = 1;");
  assert.deepEqual(to.events[0]!.data, { files: fix.files, fileCount: 1, added: 3, removed: 1, cut: false });
  assert.match(to.events[1]!.text, /missing_context/);
  assert.match(asked, /> Not a new service: extend OrderService\./);
  assert.match(asked, /- src\/a\.ts \(\+3 -1\)/);
});

test("a conversation a person opened starts with what they wrote then, but not with the factory's stock opening", () => {
  const history = [{ role: "agent" as const, text: "Done." }];
  assert.deepEqual(takeover(assignment({ followUp: { message: "The lint step fails.", history, branchExists: true } }))!.turns, [{ role: "person", text: "The lint step fails." }]);
  assert.deepEqual(takeover(assignment({ followUp: { message: CHAT_OPENING, history, branchExists: true } }))!.turns, []);
});

test("a conversation the person said nothing in is not reported", async () => {
  const taken = takeover(assignment(), async () => fix)!;
  taken.agent("A first version is in src/a.ts.");
  await taken.close("/work/orders-api", "abc");
  const to = board();
  await taken.report(to, async () => assert.fail("nobody to learn from"));
  assert.deepEqual(to.events, []);
});

test("a classifier that fails is said in a line, and the fix is kept all the same", async () => {
  const taken = takeover(assignment(), async () => fix)!;
  taken.person("Use the DateFormatter.");
  await taken.close("/work/orders-api", "abc");
  const to = board();
  await taken.report(to, async () => { throw new Error("no answer in 2 minutes"); });
  assert.deepEqual(to.events.map((e) => e.type), ["runner.fix", "runner.retro"]);
  assert.equal(to.events[1]!.text, "Not classified: no answer in 2 minutes");
});

test("what was changed is read once: later changes (formatting, the move onto the default branch) are not the person's fix", async () => {
  let reads = 0;
  const taken = takeover(assignment(), async () => { reads += 1; return fix; })!;
  taken.person("x");
  await taken.close("/w", "abc");
  await taken.close("/w", "abc");
  assert.equal(reads, 1);
});

test("the change since a commit holds what is committed, what is not, and new files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "retro-"));
  const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } }).toString().trim();
  run("init", "-q");
  writeFileSync(join(dir, "a.txt"), "one\n");
  run("add", ".");
  run("commit", "-qm", "start");
  const from = run("rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
  run("commit", "-qam", "second line");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(dir, "new.txt"), "new\n");
  const change = (await changeSince(dir, from))!;
  assert.deepEqual(change.files, [{ path: "a.txt", added: 2, removed: 0 }, { path: "new.txt", added: 1, removed: 0 }]);
  assert.match(change.patch, /\+three/);
  assert.match(change.patch, /\+new/);
  assert.equal(await changeSince(dir, "0000000000000000000000000000000000000001"), undefined);
});
