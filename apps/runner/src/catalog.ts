import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { MCPServerConfig } from "@microsoft/copilot-sdk";
import type { SessionCatalog } from "@cf/shared";

/**
 * The board's skills and MCP servers, as the Copilot SDK takes them.
 *
 * Skills are written as SKILL.md files under a folder outside the
 * repository (so they never land in a commit) and handed to the session as
 * a skill directory (`skills.directories`). Each skill gets its own folder
 * with frontmatter (name, description) the factory writes itself.
 *
 * MCP servers go in `mcp.servers`. A remote one is the broker's path for it,
 * called with this session's own token; the broker adds the server's real
 * headers. A local one is a command run in the pod.
 */

export const SKILLS_DIR = "/tmp/factory-skills";

/** Writes the skills and returns their folder, or undefined when there are none. */
export function writeSkills(catalog: SessionCatalog | undefined, dir = SKILLS_DIR): string | undefined {
  const skills = catalog?.skills ?? [];
  rmSync(dir, { recursive: true, force: true });
  if (skills.length === 0) return undefined;
  for (const skill of skills) {
    // Names are checked on the board; check again, as this writes files.
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(skill.name)) continue;
    mkdirSync(`${dir}/${skill.name}`, { recursive: true });
    // JSON strings are valid YAML double-quoted strings, so the description needs no other escaping.
    writeFileSync(`${dir}/${skill.name}/SKILL.md`, `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body.trim()}\n`);
  }
  return dir;
}

/** The command of the browser that is baked into the session image (apps/runner/bin/factory-browser). */
export const BROWSER_COMMAND = "factory-browser";

/** The names of the catalog's servers that are the image's own browser. */
export function browserServers(catalog: SessionCatalog | undefined): string[] {
  return (catalog?.mcpServers ?? []).filter((s) => s.transport === "stdio" && s.command === BROWSER_COMMAND).map((s) => s.name);
}

/** The SDK's MCP configuration, or undefined when there are no servers. */
export function mcpServers(catalog: SessionCatalog | undefined, brokerUrl: string, sessionToken: string): Record<string, MCPServerConfig> | undefined {
  const servers = catalog?.mcpServers ?? [];
  if (servers.length === 0) return undefined;
  const out: Record<string, MCPServerConfig> = {};
  for (const server of servers) {
    const tools = server.tools && server.tools.length > 0 ? { tools: server.tools } : {};
    out[server.name] = server.transport === "http"
      ? { type: "http", url: `${brokerUrl}${server.brokerPath}`, headers: { Authorization: `Bearer ${sessionToken}` }, ...tools }
      : { type: "stdio", command: server.command, args: server.args, env: server.env, ...tools };
  }
  return out;
}
