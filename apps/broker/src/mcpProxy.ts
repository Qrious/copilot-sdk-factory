import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { HttpError, log, type McpServer, type SessionCatalog, type Skill } from "@cf/shared";

/**
 * Remote MCP servers, reached through the broker.
 *
 * A session never gets a remote server's address or its headers (which can
 * hold an API key). It gets a path on the broker, /mcp/<server id>, and calls
 * it with its own session token. The broker checks that the server is switched
 * on for the session's repository, swaps the session token for the server's
 * own headers, and forwards the request to the server, streaming the answer
 * back (MCP's streamable HTTP transport answers with JSON or an event stream).
 * So a remote server needs no place on the egress allowlist, and only servers
 * a person configured on the board can be reached.
 */

export interface CatalogForRepo {
  skills: Skill[];
  mcpServers: McpServer[];
}

/** What the session is told: skills as they are, remote MCP servers as broker paths. */
export function sessionCatalog(catalog: CatalogForRepo): SessionCatalog {
  return {
    skills: catalog.skills.map(({ name, description, body }) => ({ name, description, body })),
    mcpServers: catalog.mcpServers.map((server) => {
      const tools = server.tools && server.tools.length > 0 ? { tools: server.tools } : {};
      return server.transport === "http"
        ? { name: server.name, transport: "http" as const, brokerPath: `/mcp/${server.id}`, ...tools }
        : { name: server.name, transport: "stdio" as const, command: server.command ?? "", args: server.args ?? [], env: server.env ?? {}, ...tools };
    }),
  };
}

/**
 * Where a request for a server's broker path goes: the address a person
 * configured, exactly, with its own path and query. An MCP server (streamable
 * HTTP) has one endpoint, and the server's stored headers go with every
 * request, so a session does not get to choose another path or a query on
 * that host. Undefined for anything but /mcp/<id> with nothing added.
 */
export function mcpTarget(path: string, search: string, server: Pick<McpServer, "url">): string | undefined {
  if (!/^\/mcp\/[a-z0-9]+$/.test(path) || search !== "" || !server.url) return undefined;
  return new URL(server.url).toString();
}

const REQUEST_HEADERS = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id", "user-agent", "content-length"];
const RESPONSE_HEADERS = ["content-type", "mcp-session-id", "cache-control", "content-encoding", "www-authenticate"];

/** Forwards one MCP request to a remote server with that server's own headers. */
export function proxyMcp(req: IncomingMessage, res: ServerResponse, server: McpServer, target: string): Promise<void> {
  if (!["GET", "POST", "DELETE"].includes(req.method ?? "")) throw new HttpError(405, "MCP uses GET, POST and DELETE");
  const headers: Record<string, string | string[]> = {};
  for (const name of REQUEST_HEADERS) {
    const value = req.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  // The session's own token stops here; the server's headers go on instead.
  for (const [name, value] of Object.entries(server.headers ?? {})) headers[name] = value;
  return new Promise((resolve, reject) => {
    // The board only accepts https addresses; plain http is for the tests' local server.
    const send = target.startsWith("https:") ? httpsRequest : httpRequest;
    const upstream = send(target, { method: req.method, headers }, (reply) => {
      const status = reply.statusCode ?? 502;
      log("mcp", { server: server.name, method: req.method, status });
      const out: Record<string, string | string[]> = {};
      for (const name of RESPONSE_HEADERS) {
        const value = reply.headers[name];
        if (value !== undefined) out[name] = value;
      }
      res.writeHead(status, out);
      // Event streams are passed on as they arrive.
      res.flushHeaders();
      reply.pipe(res);
      reply.on("end", resolve);
      reply.on("error", reject);
    });
    upstream.on("error", (error) => reject(new HttpError(502, `Could not reach the MCP server ${server.name}: ${error.message}`)));
    // A session that goes away ends the request to the server too.
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
}
