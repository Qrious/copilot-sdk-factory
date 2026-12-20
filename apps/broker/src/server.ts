import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  HttpError, bearer, findRepo, log, readJson, sendError, sendJson, verifySessionToken,
  type Assignment, type FactoryConfig, type GoalForSession, type SessionClaims, type SessionResult,
} from "@cf/shared";
import { createDraftPullRequest } from "./ado.ts";
import { gitUpstreamPath, proxyGit } from "./gitProxy.ts";

export interface BrokerOptions {
  config: FactoryConfig;
  signingKey: string;
  internalKey: string;
  apiUrl: string;
  adoPat: string;
  copilotToken: string;
  /** Replaceable in tests. */
  openPullRequest?: typeof createDraftPullRequest;
}

/** The only service a session pod can reach, and the only one that holds credentials. */
export function brokerServer(options: BrokerOptions): Server {
  const { config, signingKey, internalKey, apiUrl, adoPat, copilotToken } = options;
  const openPullRequest = options.openPullRequest ?? createDraftPullRequest;

  async function api(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${internalKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    if (!response.ok) throw new HttpError(response.status === 404 || response.status === 409 ? response.status : 502, `The factory API answered ${response.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  }

  function repoFor(claims: SessionClaims) {
    const repo = findRepo(config, claims.repoId);
    if (!repo) throw new HttpError(410, `Repository "${claims.repoId}" is no longer in factory.yaml`);
    return repo;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://broker");
    if (url.pathname === "/healthz") return sendJson(res, 200, { ok: true });

    const token = bearer(req);
    const claims = token ? verifySessionToken(token, signingKey) : undefined;
    if (!claims) throw new HttpError(401, "Missing, invalid or expired session token");

    const git = /^\/git\/([a-z0-9-]+)\/(.+)$/.exec(url.pathname);
    if (git) {
      // A session may only reach the repository it was started for.
      if (git[1] !== claims.repoId) throw new HttpError(403, "This session is not for that repository");
      const upstreamPath = gitUpstreamPath(req.method ?? "", git[2]!, url.searchParams);
      if (!upstreamPath) throw new HttpError(403, "Only git fetch and push are forwarded");
      return proxyGit(req, res, config.azureDevOps.organization, repoFor(claims), adoPat, upstreamPath);
    }

    if (url.pathname === "/session" && req.method === "GET") {
      const repo = repoFor(claims);
      const goal = (await api("GET", `/internal/goals/${claims.goalId}`)) as GoalForSession;
      const assignment: Assignment = {
        goalId: goal.id, title: goal.title, description: goal.description, tier: goal.tier,
        repoId: repo.id, defaultBranch: repo.defaultBranch, branch: goal.branch, gitPath: `/git/${repo.id}`,
        commands: repo.commands, model: config.sessions.model, timeoutMinutes: config.sessions.timeoutMinutes,
        commitName: config.sessions.commitName, commitEmail: config.sessions.commitEmail,
      };
      return sendJson(res, 200, assignment);
    }

    if (url.pathname === "/session/copilot-token" && req.method === "GET") {
      // Phase 1 hands over the configured token as it is. See the README for what that means.
      return sendJson(res, 200, { token: copilotToken });
    }

    if (url.pathname === "/session/events" && req.method === "POST") {
      await api("POST", `/internal/goals/${claims.goalId}/events`, await readJson(req));
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === "/session/result" && req.method === "POST") {
      const result = (await readJson(req)) as SessionResult;
      const report: SessionResult & { prUrl?: string } = { outcome: result?.outcome, summary: String(result?.summary ?? "") };
      if (report.outcome === "pushed") {
        const repo = repoFor(claims);
        const goal = (await api("GET", `/internal/goals/${claims.goalId}`)) as GoalForSession;
        try {
          report.prUrl = await openPullRequest(config.azureDevOps.organization, repo, adoPat, {
            sourceBranch: goal.branch,
            targetBranch: repo.defaultBranch,
            title: goal.title,
            description: `${goal.description}\n\n---\n${report.summary}\n\nOpened by the Copilot factory (goal ${goal.id}, tier ${goal.tier}).`,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          log("pull request failed", { goalId: goal.id, reason });
          report.outcome = "failed";
          report.summary = `The branch ${goal.branch} was pushed, but no pull request was opened: ${reason}`;
        }
      }
      await api("POST", `/internal/goals/${claims.goalId}/result`, report);
      return sendJson(res, 200, { ok: true, prUrl: report.prUrl });
    }

    throw new HttpError(404, "Not found");
  }

  return createServer((req, res) => void handle(req, res).catch((error) => sendError(res, error)));
}
