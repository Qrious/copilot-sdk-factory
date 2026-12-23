import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, request, type Server } from "node:https";
import { HttpError, log, sendError, type FactoryConfig } from "@cf/shared";
import { basicAuthHeader } from "./ado.ts";

/**
 * The feed proxy: how sessions restore from Azure Artifacts without holding a
 * credential.
 *
 * Sessions resolve the Azure Artifacts host names (pkgs.dev.azure.com,
 * <org>.pkgs.visualstudio.com) through the egress gateway like any other, but
 * the gateway hands those TLS connections to the broker instead of the
 * internet. The broker answers with a certificate from the factory's own
 * certificate authority, which session pods trust (and which is constrained to
 * those names), checks the request, adds the PAT and forwards it. So a repo's
 * nuget.config, npm config and global.json work unchanged, and the PAT stays
 * here.
 *
 * Only reads, and only the feeds listed in factory.yaml, are forwarded.
 */

export interface FeedTarget {
  /** The upstream address to forward to. */
  url: string;
  /** The feed, for the log: "project/feed" or "feed". */
  feed: string;
}

const same = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;

/**
 * Where a request for a feed goes, or why it is refused. `host` is the name the
 * session connected to; `path` is the request path with its query string.
 */
export function feedTarget(config: FactoryConfig, method: string, host: string, path: string): FeedTarget | { refused: string; status: number } {
  if (method !== "GET" && method !== "HEAD") return { refused: "Sessions can restore packages, not publish or change them", status: 405 };
  const { organizationName: org, feeds, packagesUrl } = config.azureDevOps;
  const [pathname, query = ""] = path.split("?", 2) as [string, string?];
  let parts: string[];
  try {
    parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return { refused: "Malformed path", status: 400 };
  }
  if (parts.some((part) => part === "." || part === ".." || part.includes("/") || part.includes("\\"))) return { refused: "Malformed path", status: 400 };

  // pkgs.dev.azure.com/<org>/... and <org>.pkgs.visualstudio.com/... carry the same rest.
  const name = host.toLowerCase().replace(/:\d+$/, "");
  if (name === "pkgs.dev.azure.com") {
    if (!parts[0] || !same(parts[0], org)) return { refused: `Only the ${org} organization's feeds are proxied`, status: 403 };
    parts = parts.slice(1);
  } else if (!same(name, `${org}.pkgs.visualstudio.com`)) {
    return { refused: `Not an Azure Artifacts host of the ${org} organization`, status: 403 };
  }

  // [<project>/]_packaging/<feed>[@<view>]/<protocol>/...
  const at = parts.indexOf("_packaging");
  if (at !== 0 && at !== 1) return { refused: "Only Azure Artifacts feeds (_packaging) are proxied", status: 403 };
  const project = at === 1 ? parts[0] : undefined;
  const feedName = parts[at + 1]?.split("@")[0];
  if (!feedName || parts.length < at + 3) return { refused: "Not a feed request", status: 403 };
  const listed = feeds.find((feed) => same(feed.name, feedName) && (feed.project === undefined ? project === undefined : project !== undefined && same(feed.project, project)));
  const label = project ? `${project}/${feedName}` : feedName;
  if (!listed) return { refused: `The feed ${label} is not listed in factory.yaml`, status: 403 };

  const rest = parts.map(segment).join("/");
  return { url: `${packagesUrl}/${rest}${query ? `?${query}` : ""}`, feed: label };
}

/** Encodes one path segment, keeping the characters a path may carry as they are (RFC 3986 pchar), such as the @ of a feed view. */
function segment(part: string): string {
  return encodeURIComponent(part).replace(/%(40|3A|2B|21|24|26|27|28|29|2A|2C|3B|3D)/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

const REQUEST_HEADERS = ["accept", "accept-encoding", "user-agent", "range", "if-none-match", "if-modified-since", "x-nuget-protocolversion", "x-nuget-client-version", "npm-command"];
const RESPONSE_HEADERS = ["content-type", "content-length", "content-encoding", "etag", "last-modified", "cache-control", "expires", "location", "accept-ranges", "content-range"];

function forward(req: IncomingMessage, res: ServerResponse, target: FeedTarget, pat: string): Promise<void> {
  const headers: Record<string, string | string[]> = { authorization: basicAuthHeader(pat) };
  for (const name of REQUEST_HEADERS) {
    const value = req.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  return new Promise((resolve, reject) => {
    // Redirects are passed back, not followed: Azure Artifacts sends package
    // downloads to signed storage addresses, which need no credential and which
    // the session fetches itself, so the PAT never travels to another host.
    const upstream = request(target.url, { method: req.method, headers, timeout: 60_000 }, (reply) => {
      const status = reply.statusCode ?? 502;
      log("feed", { feed: target.feed, method: req.method, path: new URL(target.url).pathname.slice(0, 200), status });
      if (status === 203 || status === 401) {
        reply.resume();
        reject(new HttpError(502, "Azure DevOps rejected the access token for the feed (expired, revoked, or missing the Packaging read scope)"));
        return;
      }
      const out: Record<string, string | string[]> = {};
      for (const name of RESPONSE_HEADERS) {
        const value = reply.headers[name];
        if (value !== undefined) out[name] = value;
      }
      res.writeHead(status, out);
      reply.pipe(res);
      reply.on("end", resolve);
      reply.on("error", reject);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("timed out")));
    upstream.on("error", (error) => reject(new HttpError(502, `Could not reach Azure Artifacts: ${error.message}`)));
    upstream.end();
  });
}

export interface FeedProxyOptions {
  config: FactoryConfig;
  adoPat: string | (() => string);
  cert: Buffer;
  key: Buffer;
}

/** Reached only from the egress gateway (network policy), with the TLS connection a session opened. */
export function feedProxyServer({ config, adoPat, cert, key }: FeedProxyOptions): Server {
  return createServer({ cert, key }, (req, res) => {
    const target = feedTarget(config, req.method ?? "", req.headers.host ?? "", req.url ?? "/");
    if ("refused" in target) {
      log("feed refused", { host: req.headers.host, path: (req.url ?? "").slice(0, 200), why: target.refused });
      return sendError(res, new HttpError(target.status, target.refused));
    }
    // The header is made inside forward(), so a sign-in that has expired is answered like any other error.
    Promise.resolve().then(() => forward(req, res, target, typeof adoPat === "function" ? adoPat() : adoPat)).catch((error) => {
      if (res.headersSent) res.destroy();
      else sendError(res, error);
    });
  });
}
