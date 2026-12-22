import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserServers, mcpServers, writeSkills } from "../../../apps/runner/src/catalog.ts";
import { decide, type Policy } from "../../../apps/runner/src/permissions.ts";

test("catalog: skills become SKILL.md files with the factory's own frontmatter", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "cf-skills-")), "skills");
  assert.equal(writeSkills(undefined, dir), undefined);
  const written = writeSkills({
    skills: [
      { name: "release-notes", description: 'Use when writing release notes: "short" ones.', body: "Three sections.\n" },
      { name: "../escape", description: "x", body: "y" },
    ],
    mcpServers: [],
  }, dir);
  assert.equal(written, dir);
  assert.deepEqual(readdirSync(dir), ["release-notes"], "a name that is not a plain name is skipped");
  assert.equal(readFileSync(join(dir, "release-notes", "SKILL.md"), "utf8"), '---\nname: release-notes\ndescription: "Use when writing release notes: \\"short\\" ones."\n---\n\nThree sections.\n');
  writeSkills({ skills: [], mcpServers: [] }, dir);
  assert.equal(existsSync(dir), false, "an earlier session's skills do not linger");
});

test("catalog: remote servers point at the broker with the session's token; local ones run as given", () => {
  assert.equal(mcpServers(undefined, "http://broker:8080", "tok"), undefined);
  assert.deepEqual(mcpServers({
    skills: [],
    mcpServers: [
      { name: "issues", transport: "http", brokerPath: "/mcp/m1", tools: ["search"] },
      { name: "fs", transport: "stdio", command: "npx", args: ["-y", "x"], env: { A: "b" } },
    ],
  }, "http://broker:8080", "tok"), {
    issues: { type: "http", url: "http://broker:8080/mcp/m1", headers: { Authorization: "Bearer tok" }, tools: ["search"] },
    fs: { type: "stdio", command: "npx", args: ["-y", "x"], env: { A: "b" } },
  });
});

test("permissions: MCP tools from configured servers only; read-only by rule, the rest by tier", () => {
  const policy = (tier: Policy["tier"]): Policy => ({ workspace: "/work/repo", tier, commands: {}, scratch: ["/tmp"], mcpServers: ["issues"] });
  const ask = (server: string, readOnly: boolean) => ({ kind: "mcp" as const, server, tool: "create_issue", readOnly });
  assert.deepEqual([decide(ask("other", true), policy("exploration")).verdict, decide(ask("other", true), policy("exploration")).rung], ["deny", "hard-deny"]);
  assert.deepEqual([decide(ask("issues", true), policy("critical")).verdict, decide(ask("issues", true), policy("critical")).rung], ["allow", "rule"]);
  assert.equal(decide(ask("issues", false), policy("exploration")).verdict, "allow");
  assert.equal(decide(ask("issues", false), policy("routine")).verdict, "deny");
  assert.match(decide(ask("issues", false), policy("routine")).reason, /MCP tool issues-create_issue/);
});

test("catalog: the image's own browser is the command server that runs factory-browser, whatever it is named", () => {
  assert.deepEqual(browserServers(undefined), []);
  assert.deepEqual(browserServers({
    skills: [],
    mcpServers: [
      { name: "web", transport: "stdio", command: "factory-browser", args: [], env: {} },
      { name: "fs", transport: "stdio", command: "npx", args: ["factory-browser"], env: {} },
      { name: "remote", transport: "http", brokerPath: "/mcp/m1" },
    ],
  }), ["web"]);
});
