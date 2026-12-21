import assert from "node:assert/strict";
import { test } from "node:test";
import type { Assignment } from "@cf/shared";
import { prompt } from "../../../apps/runner/src/session.ts";

const base: Assignment = {
  goalId: "g", title: "Add export", description: "Add a CSV export.", tier: "routine", repoId: "orders-api", defaultBranch: "main",
  branch: "factory/g-add-export", gitPath: "/git/orders-api", commands: { test: "dotnet test" }, model: "auto", timeoutMinutes: 5,
  commitName: "F", commitEmail: "f@f.invalid",
};

test("prompt: plain, with a base branch, and for a follow-up", () => {
  const plain = prompt(base);
  assert.match(plain, /git push -u origin factory\/g-add-export/);
  assert.doesNotMatch(plain, /Earlier on this task/);

  const onLinux = prompt({ ...base, baseBranch: "linux" });
  assert.match(onLinux, /starts from "linux"/);
  assert.match(onLinux, /do not push/);
  assert.doesNotMatch(onLinux, /git push -u/);

  const follow = prompt({ ...base, followUp: { message: "Include archived orders", history: [{ role: "agent", text: "Added it.\nQuestion?" }], branchExists: true } });
  assert.match(follow, /# Earlier on this task/);
  assert.match(follow, /A session ended with:\n\n> Added it\.\n> Question\?/);
  assert.match(follow, /# The person's reply, which this session answers\n\n> Include archived orders/);
});
