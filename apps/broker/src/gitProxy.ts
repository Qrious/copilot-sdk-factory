import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "node:https";
import { HttpError, type RepoConfig } from "@cf/shared";

/** What the git proxy needs to reach a repository: an alongside repo has no id of its own. */
export type GitTarget = Pick<RepoConfig, "project" | "repository">;
import { basicAuthHeader, repoGitUrl } from "./ado.ts";
import { githubGitAuthHeader, githubGitUrl, type GitHub } from "./github.ts";

/** Where a repository's git requests go and what they are shown with. The credential is the broker's and is added here. */
export interface GitUpstream {
  /** The repository's own address, without the request's path. */
  url: string;
  authorization: string;
  /** For what is said when it goes wrong. */
  host: "Azure DevOps" | "GitHub";
}

export function adoUpstream(organization: string, repo: GitTarget, pat: string): GitUpstream {
  return { url: repoGitUrl(organization, repo), authorization: basicAuthHeader(pat), host: "Azure DevOps" };
}

export function githubUpstream(github: GitHub, repo: GitTarget): GitUpstream {
  if (!github.token) throw new HttpError(502, "The factory has no GitHub token. Run bootstrap/deploy.sh --credentials to give it one.");
  return { url: githubGitUrl(github, repo), authorization: githubGitAuthHeader(github.token), host: "GitHub" };
}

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

export interface PushCommand {
  old: string;
  new: string;
  ref: string;
}

/**
 * The branches a push updates, read from the start of the request git sends:
 * one line per branch ("<old> <new> <ref>"), then an empty line, then the
 * commits themselves. `done` is false while the list is not complete yet.
 */
export function pushCommands(start: Buffer): { done: boolean; length: number; commands: PushCommand[]; problem?: string } {
  const commands: PushCommand[] = [];
  let at = 0;
  for (;;) {
    if (start.length < at + 4) return { done: false, length: at, commands };
    const size = Number.parseInt(start.subarray(at, at + 4).toString("latin1"), 16);
    if (start.subarray(at, at + 4).toString("latin1") === "0000") return { done: true, length: at + 4, commands };
    if (!Number.isInteger(size) || size < 5) return { done: true, length: at, commands, problem: "the push is not in a form the broker can read" };
    if (start.length < at + size) return { done: false, length: at, commands };
    // What the client can do follows the first line, after a zero byte.
    const line = start.subarray(at + 4, at + size).toString("utf8").split("\0")[0]!.replace(/\n$/, "");
    at += size;
    // A clone with cut-off history says so first; that updates nothing.
    if (/^shallow [0-9a-f]{40,64}$/.test(line)) continue;
    const command = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (\S+)$/.exec(line);
    if (!command) return { done: true, length: at, commands, problem: "the push is not in a form the broker can read" };
    commands.push({ old: command[1]!, new: command[2]!, ref: command[3]! });
  }
}

/** Why a push is refused, when it does anything but update the one branch it is for. */
export function pushProblem(commands: PushCommand[], branch: string): string | undefined {
  const wanted = `refs/heads/${branch}`;
  const other = commands.find((command) => command.ref !== wanted);
  if (other) return `A session pushes only to its own branch (${branch}); this push updates ${other.ref.slice(0, 200)}`;
  if (commands.some((command) => /^0+$/.test(command.new))) return `A session does not delete its branch (${branch})`;
  return undefined;
}

/** The most of a push that is read to find its list of branches. */
const MOST_COMMANDS = 64 * 1024;

/** Reads a push's list of branches off the request and leaves the request paused, with what was read to send first. */
export function readPush(req: IncomingMessage): Promise<{ read: Buffer; commands: PushCommand[] }> {
  return new Promise((resolve, reject) => {
    let read = Buffer.alloc(0);
    const stop = () => {
      req.pause();
      req.off("data", onData);
      req.off("end", onEnd);
    };
    const onData = (chunk: Buffer) => {
      read = Buffer.concat([read, chunk]);
      const parsed = pushCommands(read);
      if (parsed.problem || (!parsed.done && read.length > MOST_COMMANDS)) {
        stop();
        reject(new HttpError(403, parsed.problem ?? "The push names more branches than the broker reads"));
      } else if (parsed.done) {
        stop();
        resolve({ read, commands: parsed.commands });
      }
    };
    const onEnd = () => reject(new HttpError(400, "The push ended before its list of branches did"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", reject);
  });
}

const REQUEST_HEADERS = ["content-type", "accept", "content-encoding", "accept-encoding", "git-protocol", "user-agent", "content-length", "transfer-encoding"];
const RESPONSE_HEADERS = ["content-type", "content-encoding", "cache-control", "expires", "pragma"];

/**
 * Forwards one git request for the session's repository, with the access
 * token added. With `pushTo`, a push is read first and forwarded only when it
 * updates that branch and nothing else.
 */
export async function proxyGit(req: IncomingMessage, res: ServerResponse, to: GitUpstream, upstreamPath: string, pushTo?: string): Promise<void> {
  let first: Buffer | undefined;
  if (upstreamPath === "/git-receive-pack" && pushTo !== undefined) {
    // git sends a push as it is; a packed request is not one the broker can read, so it is not one it forwards.
    if (req.headers["content-encoding"]) throw new HttpError(403, "A push is sent unpacked, so that the broker can read which branch it updates");
    const push = await readPush(req);
    const problem = pushProblem(push.commands, pushTo);
    if (problem) throw new HttpError(403, problem);
    first = push.read;
  }
  const target = new URL(to.url + upstreamPath);
  const headers: Record<string, string | string[]> = { authorization: to.authorization };
  for (const name of REQUEST_HEADERS) {
    const value = req.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  return new Promise((resolve, reject) => {
    const upstream = request(target, { method: req.method, headers }, (reply) => {
      const status = reply.statusCode ?? 502;
      if (status === 401 || (to.host === "Azure DevOps" && (status === 203 || status === 302))) {
        // Azure DevOps answers a bad token with its sign-in page, not an error.
        reply.resume();
        reject(new HttpError(502, to.host === "GitHub" ? "GitHub rejected the access token (expired, revoked, or without access to this repository)" : "Azure DevOps rejected the access token (expired, revoked, or missing the Code scope)"));
        return;
      }
      if (status >= 300 && status <= 399) {
        // The request carries the token: it is not sent after a redirect. GitHub redirects a repository that was renamed or moved.
        reply.resume();
        reject(new HttpError(502, `${to.host} answered with a redirect: the repository may have been renamed or moved. Give its name as it is now in factory.yaml`));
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
    upstream.on("error", (error) => reject(new HttpError(502, `Could not reach ${to.host}: ${error.message}`)));
    if (first) upstream.write(first);
    req.pipe(upstream);
  });
}
