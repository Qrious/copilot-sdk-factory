import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "@cf/shared";
import { Catalog, MemoryCatalogStore } from "../../../apps/api/src/catalog.ts";

const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  repos:
    - { id: orders-api, project: A, repository: orders-api }
    - { id: portal-web, project: B, repository: portal-web }
`);

const skill = { name: "release-notes", description: "Use when writing release notes for a change.", body: "Write them in three short sections." };

test("catalog: skills are validated, unique, scoped and stripped of pasted frontmatter", async () => {
  const catalog = new Catalog(config, new MemoryCatalogStore());
  const saved = await catalog.saveSkill({ ...skill, body: "---\nname: other\n---\nWrite them in three short sections." });
  assert.equal(saved.body, "Write them in three short sections.");
  assert.equal(saved.repos, "all");
  assert.equal(saved.enabled, true);
  await assert.rejects(catalog.saveSkill(skill), /already a skill called/);
  await assert.rejects(catalog.saveSkill({ ...skill, name: "Release Notes" }), /lowercase/);
  await assert.rejects(catalog.saveSkill({ ...skill, name: "x", description: "short" }), /10 to 1,024/);
  await assert.rejects(catalog.saveSkill({ ...skill, name: "y", repos: ["nope"] }), /No repository "nope"/);
  await assert.rejects(catalog.saveSkill({ ...skill, name: "z", repos: [] }), /at least one/);

  const updated = await catalog.saveSkill({ enabled: false, repos: ["portal-web"] }, saved.id);
  assert.deepEqual([updated.name, updated.enabled, updated.repos], ["release-notes", false, ["portal-web"]], "a partial update keeps the rest");
  await assert.rejects(catalog.saveSkill({}, "missing"), /No such skill/);
  await catalog.deleteSkill(saved.id);
  assert.deepEqual(await catalog.listSkills(), []);
});

test("catalog: MCP header values are kept on the control side and never shown", async () => {
  const catalog = new Catalog(config, new MemoryCatalogStore());
  const created = await catalog.saveServer({ name: "issues", transport: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer s3cret" }, tools: ["search"] });
  assert.deepEqual(created.headerNames, ["Authorization"]);
  assert.equal(JSON.stringify(created).includes("s3cret"), false);
  assert.equal(JSON.stringify(await catalog.listServers()).includes("s3cret"), false);

  // The board sends null for a value it never saw: the stored one stays.
  await catalog.saveServer({ headers: { Authorization: null, "X-Team": "factory" } }, created.id);
  const [full] = (await catalog.forRepo("orders-api")).mcpServers;
  assert.deepEqual(full!.headers, { Authorization: "Bearer s3cret", "X-Team": "factory" });
  // A name left out is removed.
  await catalog.saveServer({ headers: { "X-Team": null } }, created.id);
  assert.deepEqual((await catalog.forRepo("orders-api")).mcpServers[0]!.headers, { "X-Team": "factory" });

  await assert.rejects(catalog.saveServer({ name: "plain", transport: "http", url: "http://mcp.example.com" }), /must use https/);
  await assert.rejects(catalog.saveServer({ name: "userinfo", transport: "http", url: "https://u:p@mcp.example.com" }), /in a header/);
  await assert.rejects(catalog.saveServer({ name: "host", transport: "http", url: "https://mcp.example.com", headers: { Host: "evil" } }), /not allowed/);
  await assert.rejects(catalog.saveServer({ name: "new", transport: "http", url: "https://mcp.example.com", headers: { Authorization: null } }), /Give a value/);
  await assert.rejects(catalog.saveServer({ name: "split", transport: "http", url: "https://mcp.example.com", headers: { A: "x\r\nB: y" } }), /one line/);
});

test("catalog: stdio servers take a bare command and arguments; scope and switch decide what a repository gets", async () => {
  const catalog = new Catalog(config, new MemoryCatalogStore());
  await assert.rejects(catalog.saveServer({ name: "fs", transport: "stdio", command: "npx -y pkg" }), /without arguments/);
  await assert.rejects(catalog.saveServer({ name: "fs", transport: "stdio", command: "npx", env: { "BAD-NAME": "x" } }), /not allowed/);
  const fs = await catalog.saveServer({ name: "fs", transport: "stdio", command: "npx", args: ["-y", "@example/mcp-fs"], env: { LOG_LEVEL: "warn" }, repos: ["portal-web"] });
  assert.deepEqual([fs.command, fs.args, fs.env], ["npx", ["-y", "@example/mcp-fs"], { LOG_LEVEL: "warn" }]);
  await catalog.saveSkill(skill);
  const off = await catalog.saveSkill({ ...skill, name: "off-skill", enabled: false });

  assert.deepEqual((await catalog.forRepo("orders-api")).mcpServers, [], "fs is for portal-web only");
  assert.deepEqual((await catalog.forRepo("portal-web")).mcpServers.map((s) => s.name), ["fs"]);
  assert.deepEqual((await catalog.forRepo("orders-api")).skills.map((s) => s.name), ["release-notes"], "a switched-off skill is left out");
  assert.equal(off.enabled, false);
});
