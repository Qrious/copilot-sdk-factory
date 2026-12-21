import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "node:https";
import { HttpError, type RepoConfig } from "@cf/shared";

/** What the git proxy needs to reach a repository: an alongside repo has no id or tier of its own. */
export type GitTarget = Pick<RepoConfig, "project" | "repository">;
import { basicAuthHeader, repoGitUrl } from "./ado.ts";

const SERVICES = ["git-upload-pack", "git-receive-pack"];

/**
 * Which upstream path a git request maps to, or undefined when it is not one
 * of the three requests git's smart HTTP protocol makes. Anything else under
 * the repository (its web pages, its REST API) stays out of a session's reach.
 */
export function gitUpstreamPath(method: string, rest: string, search: URLSearchParams, readOnly = false): string | undefined {
  // A read-only repository (one cloned alongside) is fetched, never pushed to.
  const services = readOnly ? ["git-upload-pack"] : SERVICES;
  if (method === "GET" && rest === "info/refs") {
    const service = search.get("service") ?? "";
    if ([...search.keys()].length === 1 && services.includes(service)) return `/info/refs?service=${service}`;
    return undefined;
  }
  if (method === "POST" && services.includes(rest)) return `/${rest}`;
  return undefined;
}

const REQUEST_HEADERS = ["content-type", "accept", "content-encoding", "accept-encoding", "git-protocol", "user-agent", "content-length", "transfer-encoding"];
const RESPONSE_HEADERS = ["content-type", "content-encoding", "cache-control", "expires", "pragma"];

/** Forwards one git request for the session's repository, with the access token added. */
export function proxyGit(req: IncomingMessage, res: ServerResponse, organization: string, repo: GitTarget, pat: string, upstreamPath: string): Promise<void> {
  const target = new URL(repoGitUrl(organization, repo) + upstreamPath);
  const headers: Record<string, string | string[]> = { authorization: basicAuthHeader(pat) };
  for (const name of REQUEST_HEADERS) {
    const value = req.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  return new Promise((resolve, reject) => {
    const upstream = request(target, { method: req.method, headers }, (reply) => {
      const status = reply.statusCode ?? 502;
      if (status === 203 || status === 401 || status === 302) {
        // Azure DevOps answers a bad token with its sign-in page, not an error.
        reply.resume();
        reject(new HttpError(502, "Azure DevOps rejected the access token (expired, revoked, or missing the Code scope)"));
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
    upstream.on("error", (error) => reject(new HttpError(502, `Could not reach Azure DevOps: ${error.message}`)));
    req.pipe(upstream);
  });
}
