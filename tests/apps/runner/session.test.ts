import assert from "node:assert/strict";
import { test } from "node:test";
import type { Assignment } from "@cf/shared";
import { prompt } from "../../../apps/runner/src/session.ts";

const base: Assignment = {
  goalId: "g", title: "Add export", description: "Add a CSV export.", tier: "routine", repoId: "orders-api", defaultBranch: "main",
  branch: "factory/g-add-export", gitPath: "/git/orders-api", path: "repo", alongside: [], commands: { test: "dotnet test" }, model: "auto", timeoutMinutes: 5,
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

test("prompt: the repositories alongside and how to run the product", () => {
  const text = prompt({
    ...base, path: "Product",
    alongside: [{ name: "Platform/product-aspire", gitPath: "/git/orders-api/alongside/0", branch: "main", path: "Product.Aspire" }],
    run: { command: "dotnet run --project Product.Aspire/AppHost", cwd: ".", ready: "Distributed application started", readyTimeout: 300, docker: true },
  });
  assert.match(text, /folder "Product"/);
  assert.match(text, /- "Product.Aspire": Platform\/product-aspire \(main\)/);
  assert.match(text, /factory-app start/);
  assert.match(text, /Docker engine/);
  assert.doesNotMatch(prompt(base), /Running the product/);
});
