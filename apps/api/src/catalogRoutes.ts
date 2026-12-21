import type { IncomingMessage, ServerResponse } from "node:http";
import { readJson, sendJson } from "@cf/shared";
import type { Catalog } from "./catalog.ts";

/**
 * The board's routes for skills and MCP servers. Returns false when the path
 * is not one of them. Called after the public server's guard, so writes are
 * JSON from the same origin.
 */
export async function catalogRoutes(catalog: Catalog, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  const method = req.method ?? "GET";
  if (path === "/api/skills" && method === "GET") return (sendJson(res, 200, { skills: await catalog.listSkills() }), true);
  if (path === "/api/skills" && method === "POST") return (sendJson(res, 201, { skill: await catalog.saveSkill(await readJson(req)) }), true);
  if (path === "/api/mcp-servers" && method === "GET") return (sendJson(res, 200, { servers: await catalog.listServers() }), true);
  if (path === "/api/mcp-servers" && method === "POST") return (sendJson(res, 201, { server: await catalog.saveServer(await readJson(req)) }), true);

  const item = /^\/api\/(skills|mcp-servers)\/([a-z0-9]+)(\/delete)?$/.exec(path);
  if (!item || method !== "POST") return false;
  const [, kind, id, del] = item as unknown as [string, "skills" | "mcp-servers", string, string | undefined];
  if (kind === "skills") {
    if (del) await catalog.deleteSkill(id);
    else return (sendJson(res, 200, { skill: await catalog.saveSkill(await readJson(req), id) }), true);
  } else {
    if (del) await catalog.deleteServer(id);
    else return (sendJson(res, 200, { server: await catalog.saveServer(await readJson(req), id) }), true);
  }
  sendJson(res, 200, { ok: true });
  return true;
}
