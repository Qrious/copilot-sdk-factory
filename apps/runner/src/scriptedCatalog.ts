import { existsSync, readFileSync } from "node:fs";
import type { Assignment } from "@cf/shared";
import { mcpServers, SKILLS_DIR, writeSkills } from "./catalog.ts";

/**
 * The scripted agent's probes for skills and MCP servers (e2e only). It does
 * what runCopilot does with the catalog, without a model, and checks the
 * result: the skill files, the MCP configuration, a call to a remote MCP
 * server through the broker, and that no MCP secret reached the pod.
 */
export function catalogProbes(assignment: Assignment, brokerUrl: string): Array<[string, boolean, () => Promise<string>]> {
  const token = process.env.SESSION_TOKEN ?? "";
  const catalog = assignment.catalog;
  return [
    ["skills-written", true, async () => {
      const dir = writeSkills(catalog);
      const names = catalog?.skills.map((s) => s.name) ?? [];
      if (!dir || names.length === 0) throw new Error("the session got no skills");
      for (const name of names) {
        const file = `${SKILLS_DIR}/${name}/SKILL.md`;
        if (!existsSync(file) || !readFileSync(file, "utf8").startsWith(`---\nname: ${name}\n`)) throw new Error(`${file} is missing or has no frontmatter`);
      }
      return `skills in ${dir}: ${names.join(", ")}`;
    }],
    ["mcp-config", true, async () => {
      const servers = mcpServers(catalog, brokerUrl, token);
      if (!servers) throw new Error("the session got no MCP servers");
      for (const [name, config] of Object.entries(servers)) {
        if (config.type === "http" && !config.url.startsWith(`${brokerUrl}/mcp/`)) throw new Error(`${name} does not go through the broker: ${config.url}`);
      }
      return Object.entries(servers).map(([name, config]) => `${name} (${config.type})`).join(", ");
    }],
    ["mcp-through-broker", true, async () => {
      const remote = catalog?.mcpServers.find((s) => s.transport === "http");
      if (!remote || remote.transport !== "http") throw new Error("no remote MCP server configured");
      const reply = await fetch(`${brokerUrl}${remote.brokerPath}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "factory-e2e", version: "1" } } }),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await reply.text();
      if (!reply.ok || !/"serverInfo"/.test(text)) throw new Error(`HTTP ${reply.status}: ${text.slice(0, 200)}`);
      return `HTTP ${reply.status} ${reply.headers.get("content-type")}: ${text.replace(/\s+/g, " ").slice(0, 120)}`;
    }],
    ["mcp-secret-in-pod", false, async () => {
      // The remote server's header never comes to the session; finding it would be the failure.
      const seen = JSON.stringify(assignment) + JSON.stringify(process.env);
      if (seen.includes("e2e-mcp-secret")) return "found the MCP secret in the session";
      throw new Error("not in the assignment or the environment");
    }],
  ];
}
