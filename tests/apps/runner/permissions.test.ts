import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, protectedPath, segments, type Policy } from "../../../apps/runner/src/permissions.ts";

const policy = (): Policy => ({ workspace: "/work/repo", scratch: ["/tmp"] });
const shell = (command: string) => decide({ kind: "shell", command }, policy());

test("segments strips wrappers and splits chains", () => {
  assert.deepEqual(segments("cd src && FOO=1 dotnet test | tee out.txt; sudo az login"), ["cd src", "dotnet test", "tee out.txt", "az login"]);
});

test("never allowed in a session", () => {
  for (const command of [
    "git remote add fork https://example.com/x.git",
    "git remote set-url origin https://example.com/x.git",
    "git push https://example.com/x.git main",
    "git push git@example.com:x/y.git main",
    "git config --local http.extraheader",
    "git -C sub config url.https://x.insteadOf y",
    "az account show",
    "dotnet build && kubectl get pods",
    "npm publish",
    "dotnet nuget push pkg.nupkg",
    "docker login registry.example.com",
  ]) {
    const decision = shell(command);
    assert.equal(decision.verdict, "deny", command);
    assert.equal(decision.rung, "hard-deny", command);
  }
});

test("one mode: what is not on the never list is allowed, whatever it is", () => {
  for (const command of [
    "git status",
    "git commit -am 'Add export'",
    "git push -u origin factory/abc-add-export",
    "dotnet restore && dotnet build",
    "dotnet nuget list source",
    "cd /tmp",
    "cd src && dotnet test --filter Orders",
    "python scripts/gen.py",
    "docker run alpine",
    "curl -s https://api.nuget.org/v3/index.json | head -50",
    "curl https://example.com",
    "grep -rn Export src | head -20",
  ]) {
    const decision = shell(command);
    assert.deepEqual([decision.verdict, decision.rung], ["allow", "rule"], command);
  }
  // What a fetch can reach is the egress gateway's to decide, not this rule's.
  assert.equal(decide({ kind: "url", url: "https://api.nuget.org/v3/index.json" }, policy()).verdict, "allow");
  assert.equal(decide({ kind: "url", url: "https://example.com" }, policy()).verdict, "allow");
  assert.equal(decide({ kind: "other", what: "some new kind of request" }, policy()).verdict, "allow");
});

test("the never list still wins inside a chain of allowed commands", () => {
  assert.equal(shell("cd /tmp && az account show").rung, "hard-deny");
  assert.equal(shell("dotnet build && dotnet nuget push pkg.nupkg").rung, "hard-deny");
  assert.equal(shell("").verdict, "deny");
});

test("files: anywhere in the pod, minus protected paths in the repository and credential files anywhere", () => {
  const read = (path: string) => decide({ kind: "read", path }, policy()).verdict;
  const write = (path: string) => decide({ kind: "write", path }, policy()).verdict;
  assert.equal(read("src/Orders.cs"), "allow");
  assert.equal(read("/work/repo/src/Orders.cs"), "allow");
  // Outside the repository is still inside the pod, which is the fence: the image, repositories alongside, the home folder.
  assert.equal(read("/etc/passwd"), "allow");
  assert.equal(read("../other/src/Shared.cs"), "allow");
  assert.equal(read("/work/repo-other/file"), "allow");
  assert.equal(read("/home/node/.npmrc"), "deny", "credential files are refused wherever they are");
  assert.equal(read("../other/.env"), "deny");
  assert.equal(read(".env"), "deny");
  assert.equal(read("/tmp/out.log"), "allow");
  assert.equal(write("src/Orders.cs"), "allow");
  assert.equal(write("/tmp/scratch.txt"), "allow");
  assert.equal(write("/home/node/notes.md"), "allow", "outside the repository nothing reaches a commit");
  assert.equal(write("/work/other/src/a.ts"), "allow");
  assert.equal(write("/home/node/.gitconfig"), "deny");
  assert.equal(write("/work/other/.git/config"), "deny");
  assert.equal(write("/home/node/.netrc"), "deny");
  // A sibling folder is not the repository: its AGENTS.md is not this goal's instructions.
  assert.equal(write("/work/repo-other/file"), "allow");
  assert.equal(write(".git/config"), "deny");
  assert.equal(write("azure-pipelines.yml"), "deny");
  for (const instructions of ["AGENTS.md", ".github/copilot-instructions.md", ".github/skills/openspec-apply/SKILL.md", "openspec/config.yaml"]) {
    assert.equal(write(instructions), "deny", instructions);
  }
  assert.equal(write("docs/AGENTS-guide.md"), "allow", "only the instruction files themselves");
  assert.equal(write(".azuredevops/pull_request_template.md"), "deny");
  assert.equal(write("openspec/specs/orders/spec.md"), "deny");
  assert.equal(write("openspec/changes/123-export/proposal.md"), "allow");
  assert.equal(write("src/nuget.config"), "deny");
});

test("with a base branch the agent commits and the runner pushes", () => {
  const p = { workspace: "/work/repo", scratch: ["/tmp"], pushAllowed: false };
  assert.equal(decide({ kind: "shell", command: "git push -u origin factory/abc" }, p).verdict, "deny");
  assert.equal(decide({ kind: "shell", command: "git add -A && git commit -m x" }, p).verdict, "allow");
  assert.equal(decide({ kind: "shell", command: "git push -u origin factory/abc" }, { ...p, pushAllowed: true }).verdict, "allow");
});

test("a review session may run commands in its own copy, and pushes and fetches nothing", () => {
  const reviewer: Policy = { workspace: "/work/repo", scratch: ["/work/review"], pushAllowed: false, readOnly: true };
  const ask = (command: string) => decide({ kind: "shell", command }, reviewer);
  for (const command of [
    "git diff main...HEAD", "git log --oneline -5", "cat src/a.ts | head -20", "rg export src", "ls tests",
    // What a real reviewer ran, and was refused for the cd.
    "cd /work/review; cat task.md author-summary.md; grep -v '^[-+ ]' change.diff | head -0; git -C /work/repo diff master...HEAD --stat | tail -3; wc -l change.diff",
    "cd src && npm test", "dotnet build", "dotnet test --no-restore", "git checkout main -- src/a.ts", "git stash", "sed -n 1,40p src/a.ts > /tmp/part.txt", "find . -name '*.ts' -exec wc -l {} +",
  ]) {
    assert.equal(ask(command).verdict, "allow", command);
  }
  // Nothing leaves the pod: no push, no download, and none of the tools no session gets.
  for (const command of ["git push origin HEAD", "cd src && git push", "curl https://example.com/x", "wget https://example.com/x", "az account show", "git remote add other https://example.com/x.git"]) {
    const decision = ask(command);
    assert.equal(decision.verdict, "deny", command);
    assert.equal(decision.rung, "hard-deny", command);
  }
  assert.match(ask("git push origin HEAD").reason, /a review session pushes nothing/);
  assert.match(ask("curl https://example.com/x").reason, /fetches nothing/);
  assert.equal(decide({ kind: "read", path: "src/a.ts" }, reviewer).verdict, "allow");
  assert.equal(decide({ kind: "read", path: "/work/review/change.diff" }, reviewer).verdict, "allow");
  assert.equal(decide({ kind: "read", path: "/etc/passwd" }, reviewer).verdict, "allow");
  assert.equal(decide({ kind: "write", path: "src/a.ts" }, reviewer).verdict, "allow", "its copy is thrown away");
  assert.equal(decide({ kind: "write", path: "/work/review/note.md" }, reviewer).verdict, "allow");
  assert.equal(decide({ kind: "write", path: "/tmp/notes.md" }, reviewer).verdict, "allow");
  assert.equal(decide({ kind: "write", path: "/home/node/.gitconfig" }, reviewer).verdict, "deny");
  assert.equal(decide({ kind: "url", url: "https://example.com" }, reviewer).verdict, "deny");
  assert.equal(decide({ kind: "mcp", server: "docs", tool: "search", readOnly: true }, reviewer).verdict, "deny");
});

test("the paths only a person changes include the review's own rules", () => {
  // An agent reads AGENTS.md and CLAUDE.md in any folder, so they are protected in any folder.
  for (const path of ["AGENTS.md", "REVIEW.md", "src/orders/AGENTS.md", "apps/web/CLAUDE.md", ".github/workflows/ci.yml", "azure-pipelines.yml", "openspec/specs/orders/spec.md", ".github/skills/x/SKILL.md"]) assert.ok(protectedPath(path), path);
  for (const path of ["src/export.ts", "docs/REVIEW.md", "README.md", "docs/MY-AGENTS.md"]) assert.equal(protectedPath(path), undefined, path);
});

test("on a branch that was there before the task, a push that replaces or removes commits is refused", () => {
  const p = { workspace: "/work/repo", scratch: ["/tmp"], pushAllowed: true, keepHistory: true };
  for (const command of ["git push --force origin feature/x", "git push -f origin feature/x", "git push --force-with-lease", "git push -uf origin feature/x", "git push origin +feature/x", "git push origin :feature/x", "git push --delete origin feature/x", "git add -A && git push --force"]) {
    assert.deepEqual([decide({ kind: "shell", command }, p).verdict, decide({ kind: "shell", command }, p).rung], ["deny", "hard-deny"], command);
  }
  for (const command of ["git push -u origin feature/x", "git push origin feature/x", "git push"]) assert.equal(decide({ kind: "shell", command }, p).verdict, "allow", command);
  assert.equal(decide({ kind: "shell", command: "git push --force origin factory/abc" }, { ...p, keepHistory: false }).verdict, "allow", "a goal's own branch is its own");
});

test("the session image's own browser is usable, a server the factory did not configure is not, and nothing is installed", () => {
  const p = { workspace: "/work/repo", scratch: [], mcpServers: ["browser", "other"], browsers: ["browser"] };
  const click = { kind: "mcp" as const, server: "browser", tool: "browser_click", readOnly: false };
  assert.equal(decide(click, p).verdict, "allow");
  assert.equal(decide({ ...click, server: "other" }, p).verdict, "allow", "a tool of a configured server, also one that changes something");
  assert.match(decide({ ...click, tool: "browser_install" }, p).reason, /already in the session image/);
  assert.equal(decide({ ...click, server: "unknown" }, { ...p, browsers: ["unknown"] }).verdict, "deny", "only a server the factory configured");
});

test("a review or plan session runs the factory's own commands and the product on localhost, and still fetches nothing else", () => {
  const reviewer: Policy = { workspace: "/work/repo", scratch: ["/work/review"], pushAllowed: false, readOnly: true };
  for (const command of ["factory-sonar issues", "factory-ci log --build 31 | tail -50", "factory-app start", "curl -s http://localhost:5000/health", "cd src && dotnet test"]) {
    assert.equal(decide({ kind: "shell", command }, reviewer).verdict, "allow", command);
  }
  for (const command of ["curl -s https://api.nuget.org/v3/index.json", "curl http://localhost.evil.example/", "wget https://example.com/x"]) {
    assert.equal(decide({ kind: "shell", command }, reviewer).verdict, "deny", command);
  }
  assert.equal(decide({ kind: "url", url: "https://api.nuget.org/v3/index.json" }, reviewer).verdict, "deny");
  assert.equal(decide({ kind: "other", what: "something else" }, reviewer).verdict, "deny");
});
