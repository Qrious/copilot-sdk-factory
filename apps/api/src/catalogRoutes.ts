import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJson, sendJson } from "@cf/shared";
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
  if (path === "/api/mcp-servers/probe" && method === "POST") return (sendJson(res, 200, await catalog.probe(await readJson(req))), true);
  // OAuth sign-in for a remote server. The guard has already checked the Host header, so it is the board's own address.
  const oauth = /^\/api\/mcp-servers\/([a-z0-9]+)\/oauth\/(start|signout)$/.exec(path);
  if (oauth && method === "POST") {
    if (oauth[2] === "start") return (sendJson(res, 200, { url: await catalog.startSignIn(oauth[1]!, `http://${req.headers.host}`) }), true);
    return (sendJson(res, 200, { server: await catalog.signOut(oauth[1]!) }), true);
  }
  if (path === "/oauth/callback" && method === "GET") {
    const params = new URL(req.url ?? "/", "http://localhost").searchParams;
    const page = await catalog.finishSignIn(params).then(
      (server) => callbackPage("Signed in", `The factory is signed in to the MCP server ${server.name}. You can close this tab and go back to the board.`),
      (error: unknown) => callbackPage("Not signed in", error instanceof HttpError ? error.message : "Something went wrong while signing in. Start again from the board."),
    );
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(page);
    return true;
  }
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

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** What the browser shows after the sign-in server sends it back. Text only: nothing from the sign-in server is put in it. */
export function callbackPage(title: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)} · Copilot Factory</title>
<style>body{font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:1.5rem}main{max-width:28rem}h1{font-size:1.4rem;margin:0 0 .5rem}p{margin:0 0 1rem}</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><a href="/#/factory">Back to the board</a></p></main></body></html>`;
}
