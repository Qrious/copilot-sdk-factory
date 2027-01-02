import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  HttpError, REVIEW_RULE, alongsideName, hostOf, usesAzureDevOps, dockerFor, bearer, branchesFor, changeFolder, isCommit, targetFor, usableBranch, prDescription, prFooter, readApproved, questionComment, findRepo, log, offeredModels, protectedPath, readJson, reviewMinutes, reviewOn, sameSecret, sendError, sendJson, verifySessionToken,
  type Assignment, type CiReport, type Goal, type PrBuild, type FactoryConfig, type GoalForSession, type SessionClaims, type SessionResult, type VerifiedChange,
} from "@cf/shared";
import { FOR_SESSION, branchTip, commentOnPullRequest, createBranch, createDraftPullRequest, createWorkItem, findOpenPullRequest, getPullRequestBuilds, getPullRequestDetails, getPullRequestFeedback, getPullRequestState, updateWorkItem } from "./ado.ts";
import { getChange } from "./change.ts";
import { scrub } from "./scrub.ts";
import { SonarError, sonarReport, sonarRule } from "./sonarqube.ts";
import { loadInstructions, withSaved } from "./instructions.ts";
import { getTicket, listTickets, today } from "./tickets.ts";
import { adoUpstream, gitUpstreamPath } from "./gitProxy.ts";
import { githubHost, serveGit, type RepoHostApi } from "./hosts.ts";
import type { SshGit } from "./sshGit.ts";
import { localRepoDir, serveLocalGit } from "./localGit.ts";
import { mcpTarget, proxyMcp, sessionCatalog, type CatalogForRepo } from "./mcpProxy.ts";

export interface BrokerOptions {
  config: FactoryConfig;
  signingKey: string;
  internalKey: string;
  apiUrl: string;
  /** The Azure DevOps credential: a PAT, or a function that gives the current one (an Entra token is replaced about every hour). */
  adoPat: string | (() => string);
  /** The token for the repositories on GitHub, when factory.yaml lists any. */
  githubToken?: string;
  /** With github.git: ssh: the key and the folder for the broker's copies. Git with GitHub then goes over SSH. */
  githubSsh?: SshGit;
  /** Replaceable in tests: what the broker does on GitHub. */
  github?: Partial<RepoHostApi>;
  copilotToken: string;
  /** Replaceable in tests. */
  openPullRequest?: typeof createDraftPullRequest;
  findPullRequest?: typeof findOpenPullRequest;
  newWorkItem?: typeof createWorkItem;
  newBranch?: typeof createBranch;
  tipOf?: typeof branchTip;
  pullRequestState?: typeof getPullRequestState;
  pullRequestDetails?: typeof getPullRequestDetails;
  comment?: typeof commentOnPullRequest;
  change?: typeof getChange;
  feedback?: typeof getPullRequestFeedback;
  builds?: typeof getPullRequestBuilds;
  workItem?: typeof updateWorkItem;
  tickets?: (config: FactoryConfig, pat: string) => ReturnType<typeof listTickets>;
  ticket?: (config: FactoryConfig, pat: string, id: number) => ReturnType<typeof getTicket>;
  /** The token for `sonarqube.url`, when there is one. Without it no session is offered SonarQube. */
  sonarToken?: string;
  sonar?: typeof sonarReport;
  sonarRule?: typeof sonarRule;
  /** Where the private instructions are mounted (instructions/ in the repo). */
  instructionsDir?: string;
  /** Where the clones for `alongside: [{ local }]` are mounted (local-repos/ on the factory's machine). */
  localReposDir?: string;
}

/**
 * The model a session runs with: the goal's own when factory.yaml still offers
 * it, otherwise the default. The list can change after a goal was created.
 */
export function sessionModel(config: FactoryConfig, picked: string | undefined): string {
  return picked && offeredModels(config).includes(picked) ? picked : config.sessions.model;
}

/**
 * The model of the session a goal is about to get. A review or a plan runs
 * with its own model when factory.yaml names one. The exception is a review
 * of a pull request the factory did not open, when the person who asked for
 * it picked a model: that review is all the goal is, so their pick counts.
 */
export function modelFor(config: FactoryConfig, goal: { model?: string; review?: unknown; plan?: unknown; reviewOnly?: boolean }): string {
  const picked = sessionModel(config, goal.model);
  if (goal.reviewOnly && goal.model) return picked;
  if (goal.review && config.review.model) return config.review.model;
  if (goal.plan && config.plan.model) return config.plan.model;
  return picked;
}

/** The only service a session pod can reach, and the only one that holds credentials. */
export function brokerServer(options: BrokerOptions): Server {
  const { config, signingKey, internalKey, apiUrl, copilotToken } = options;
  const adoCredential = options.adoPat;
  const openPullRequest = options.openPullRequest ?? createDraftPullRequest;
  const findPullRequest = options.findPullRequest ?? findOpenPullRequest;
  const pullRequestState = options.pullRequestState ?? getPullRequestState;
  const pullRequestDetails = options.pullRequestDetails ?? getPullRequestDetails;
  const comment = options.comment ?? commentOnPullRequest;
  const change = options.change ?? getChange;
  const readFeedback = options.feedback ?? getPullRequestFeedback;
  const tickets = options.tickets ?? ((cfg: FactoryConfig, pat: string) => listTickets(cfg, pat));
  const ticket = options.ticket ?? ((cfg: FactoryConfig, pat: string, id: number) => getTicket(cfg, pat, id));
  const organization = config.azureDevOps.organization;

  /** Azure DevOps with the credential as it is now, in the shape every host has (hosts.ts). */
  const adoHost = (adoPat: string): RepoHostApi => ({
    name: "Azure DevOps",
    openPullRequest: (repo, input) => openPullRequest(organization, repo, adoPat, input),
    findPullRequest: (repo, branch) => findPullRequest(organization, repo, adoPat, branch),
    pullRequestState: (repo, id) => pullRequestState(organization, repo, adoPat, id),
    pullRequestDetails: (repo, id) => pullRequestDetails(organization, repo, adoPat, id),
    comment: (repo, id, text, open) => comment(organization, repo, adoPat, id, text, open),
    feedback: (repo, id, want) => readFeedback(organization, repo, adoPat, id, want),
    builds: (repo, id, detail) => (options.builds ?? getPullRequestBuilds)(organization, repo, adoPat, id, detail),
    branchTip: (repo, branch) => (options.tipOf ?? branchTip)(organization, repo, adoPat, branch),
    createBranch: (repo, branch, from) => (options.newBranch ?? createBranch)(organization, repo, adoPat, branch, from),
    change: (repo, branch, verdicts, openspecChange) => change(organization, repo, adoPat, branch, verdicts, openspecChange),
    git: (target) => adoUpstream(organization, target, adoPat),
  });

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

  // A repository's skills and MCP servers, asked from the API every time and
  // never kept: whether a server is switched on, and the token that goes with
  // it, are the API's to say at the moment of each request.
  async function catalogFor(repoId: string): Promise<CatalogForRepo> {
    const b = ((await api("GET", `/internal/catalog/${repoId}`)) ?? {}) as Partial<CatalogForRepo>;
    return { skills: b.skills ?? [], mcpServers: b.mcpServers ?? [] };
  }

  function repoFor(claims: SessionClaims) {
    const repo = findRepo(config, claims.repoId);
    if (!repo) throw new HttpError(410, `Repository "${claims.repoId}" is no longer in factory.yaml`);
    return repo;
  }

  /**
   * The goal, for the session that is running for it now. A token is for one
   * session: once that session has reported, or the next one has started, it
   * gets nothing more, though the token itself has not expired.
   */
  async function running(claims: SessionClaims): Promise<GoalForSession> {
    const goal = (await api("GET", `/internal/goals/${claims.goalId}`)) as GoalForSession;
    if (goal.session !== claims.session) throw new HttpError(403, "This session has ended: its token is no longer accepted");
    return goal;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // As it is now. One that is missing or expired is refused where it is used, in words (adoAuth.ts).
    const adoPat = typeof adoCredential === "function" ? adoCredential() : adoCredential;
    // Each repository's own host: Azure DevOps, or GitHub for those listed under `github`.
    const hosts = { ado: adoHost(adoPat), github: githubHost(config, options.githubToken ?? "", adoPat, options.github, options.githubSsh) };
    const hostFor = (repo: { host?: "azure-devops" | "github" }): RepoHostApi => (hostOf(repo) === "github" ? hosts.github : hosts.ado);
    const noWorkItems = "This factory has no azureDevOps section in factory.yaml, so it has no work items";
    const url = new URL(req.url ?? "/", "http://broker");
    if (url.pathname === "/healthz") return sendJson(res, 200, { ok: true });

    // The API has a review's comment posted that a person chose to publish, on a pull request the factory did not open.
    // The text is made on the control side (chosenComment); a session token never reaches this.
    const publish = /^\/internal\/pull-requests\/([a-z0-9-]+)\/(\d+)\/comment$/.exec(url.pathname);
    if (publish) {
      if (!sameSecret(bearer(req), internalKey)) throw new HttpError(401, "Unauthorized");
      if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
      if (!config.review.publish) throw new HttpError(403, "Publishing a review on a pull request is off (review.publish in factory.yaml)");
      const repo = findRepo(config, publish[1]!);
      if (!repo) throw new HttpError(404, `No repository "${publish[1]}" in factory.yaml`);
      const body = (await readJson(req)) as { text?: unknown; open?: unknown } | undefined;
      if (typeof body?.text !== "string" || body.text.length < 1 || body.text.length > 4000) throw new HttpError(400, "A comment of 1 to 4000 characters is needed");
      await hostFor(repo).comment(repo, Number(publish[2]), body.text, body.open === true);
      return sendJson(res, 200, { ok: true });
    }

    // The API asks what became of a pull request. Session pods do not hold the internal key.
    const pr = /^\/internal\/pull-requests\/([a-z0-9-]+)\/(\d+)$/.exec(url.pathname);
    if (pr) {
      if (!sameSecret(bearer(req), internalKey)) throw new HttpError(401, "Unauthorized");
      if (req.method !== "GET") throw new HttpError(405, "Method not allowed");
      const repo = findRepo(config, pr[1]!);
      if (!repo) throw new HttpError(404, `No repository "${pr[1]}" in factory.yaml`);
      // What a pull request is, for a person who asks for a review of one the factory did not open.
      if (url.searchParams.get("details") === "1") return sendJson(res, 200, await hostFor(repo).pullRequestDetails(repo, Number(pr[2])));
      const seen = await hostFor(repo).pullRequestState(repo, Number(pr[2]));
      const answer: Record<string, unknown> = typeof seen === "string" ? { state: seen } : { ...seen };
      // What the open pull request says back: its builds and people's comments, when the factory is set to bring them to the author.
      // A task with auto-fix has its builds read whatever the factory-wide setting says; the API asks for that.
      const want = { builds: config.feedback.builds || url.searchParams.get("builds") === "1", comments: config.feedback.comments !== "off" };
      if (answer.state === "active" && (want.builds || want.comments)) {
        const { feedback, problems } = await hostFor(repo).feedback(repo, Number(pr[2]), want);
        answer.feedback = feedback;
        for (const problem of problems) log("pull request feedback not read", { repo: repo.id, pullRequest: Number(pr[2]), problem });
        if (problems.length > 0) answer.feedbackProblem = problems[0]!.slice(0, 300);
      }
      return sendJson(res, 200, answer);
    }

    // The API asks for one work item's details (read only).
    const one = /^\/internal\/tickets\/(\d{1,10})$/.exec(url.pathname);
    if (one) {
      if (!sameSecret(bearer(req), internalKey)) throw new HttpError(401, "Unauthorized");
      if (req.method !== "GET") throw new HttpError(405, "Method not allowed");
      if (!usesAzureDevOps(config)) throw new HttpError(404, noWorkItems);
      try {
        return sendJson(res, 200, { ticket: await ticket(config, adoPat, Number(one[1])) });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new HttpError(/answered 404/.test(reason) ? 404 : 502, reason);
      }
    }

    // A branch a person asked for on the board: made at a commit that is already in the repository, or looked up.
    // For the API alone; a session token gets nothing here, and a session makes a branch only by pushing its own.
    if (url.pathname === "/internal/branches") {
      if (!sameSecret(bearer(req), internalKey)) throw new HttpError(401, "Unauthorized");
      if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
      const asked = ((await readJson(req)) ?? {}) as { repoId?: unknown; branch?: unknown; from?: unknown };
      const repo = typeof asked.repoId === "string" ? findRepo(config, asked.repoId) : undefined;
      if (!repo) throw new HttpError(404, `No repository "${String(asked.repoId).slice(0, 80)}" in factory.yaml`);
      if (typeof asked.branch !== "string" || !usableBranch(asked.branch)) throw new HttpError(400, "Not a branch name");
      try {
        // Without `from`: where the branch is, if it is there at all.
        if (asked.from === undefined) return sendJson(res, 200, { commit: (await hostFor(repo).branchTip(repo, asked.branch)) ?? null });
        if (typeof asked.from !== "string" || !(isCommit(asked.from) || usableBranch(asked.from))) throw new HttpError(400, "A branch is created from a branch or from a commit by its whole name");
        // Checked again here, whoever calls: the branches every task starts from are never made or moved.
        if (asked.branch === repo.defaultBranch || asked.branch === repo.baseBranch) throw new HttpError(400, `${asked.branch} is the repository's own branch and is not created`);
        return sendJson(res, 200, await hostFor(repo).createBranch(repo, asked.branch, asked.from));
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(502, error instanceof Error ? error.message : String(error));
      }
    }

    // Write-back: the API has a goal's work item follow the goal. Only when factory.yaml asks for it.
    // A work item from a draft a person approved on the board. For the API alone, and only when factory.yaml says where such items go.
    if (url.pathname === "/internal/work-items") {
      if (!sameSecret(bearer(req), internalKey)) throw new HttpError(401, "Unauthorized");
      if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
      if (!usesAzureDevOps(config)) throw new HttpError(403, noWorkItems);
      const where = config.azureDevOps.tickets.create;
      if (!where) throw new HttpError(403, "Creating work items is off (azureDevOps.tickets.create in factory.yaml)");
      // Checked again here, so that what is created has the shape a person was shown, whoever calls.
      const read = readApproved(((await readJson(req)) as { item?: unknown } | undefined)?.item);
      if (!read.item) throw new HttpError(400, read.problem ?? "No item to create");
      try {
        return sendJson(res, 200, await (options.newWorkItem ?? createWorkItem)(config.azureDevOps.organization, adoPat, where, read.item, today(config.azureDevOps.tickets.timeZone)));
      } catch (error) {
        throw new HttpError(502, error instanceof Error ? error.message : String(error));
      }
    }
    const workItem = /^\/internal\/work-items\/(\d{1,10})$/.exec(url.pathname);
    if (workItem) {
      if (!sameSecret(bearer(req), internalKey)) throw new HttpError(401, "Unauthorized");
      if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
      if (!config.azureDevOps.tickets.writeBack) throw new HttpError(403, "Write-back is off (azureDevOps.tickets.writeBack in factory.yaml)");
      const body = (await readJson(req)) as { state?: unknown; comment?: unknown; question?: unknown } | undefined;
      const state = typeof body?.state === "string" ? body.state.slice(0, 60) : undefined;
      // A person's question from the board goes between the factory's own fixed lines, and only when factory.yaml allows it.
      const question = typeof body?.question === "string" && body.question.trim() ? body.question : undefined;
      if (question !== undefined && !config.azureDevOps.tickets.writeBack.questions) throw new HttpError(403, "Asking on a work item is off (azureDevOps.tickets.writeBack.questions in factory.yaml)");
      const text = question !== undefined ? questionComment(question) : typeof body?.comment === "string" ? body.comment.slice(0, 2000) : undefined;
      try {
        await (options.workItem ?? updateWorkItem)(config.azureDevOps.organization, adoPat, Number(workItem[1]), { ...(state ? { state } : {}), ...(text ? { comment: text } : {}) });
      } catch (error) {
        throw new HttpError(502, error instanceof Error ? error.message : String(error));
      }
      return sendJson(res, 200, { ok: true });
    }

    // The API asks for the tickets the board lists.
    if (url.pathname === "/internal/tickets") {
      if (!sameSecret(bearer(req), internalKey)) throw new HttpError(401, "Unauthorized");
      if (req.method !== "GET") throw new HttpError(405, "Method not allowed");
      // A factory on GitHub alone has no work items: the list is empty, and nothing is asked of Azure DevOps.
      if (!usesAzureDevOps(config)) return sendJson(res, 200, { tickets: [] });
      try {
        return sendJson(res, 200, { tickets: await tickets(config, adoPat) });
      } catch (error) {
        throw new HttpError(502, error instanceof Error ? error.message : String(error));
      }
    }

    const token = bearer(req);
    const claims = token ? verifySessionToken(token, signingKey) : undefined;
    if (!claims) throw new HttpError(401, "Missing, invalid or expired session token");
    // Taken out of everything this session sends on to the board.
    const secrets = [token, copilotToken];
    // A review session and a plan session only read: neither pushes, and neither reports a result.
    const readOnly = claims.review === true || claims.plan === true;

    // The repositories cloned alongside the session's own, read only.
    const along = /^\/git\/([a-z0-9-]+)\/alongside\/(\d{1,2})\/(.+)$/.exec(url.pathname);
    if (along) {
      if (along[1] !== claims.repoId) throw new HttpError(403, "This session is not for that repository");
      // A reviewer is given the change and nothing around it.
      if (claims.review) throw new HttpError(403, "A review session reads its own repository only");
      const target = repoFor(claims).alongside[Number(along[2])];
      if (!target) throw new HttpError(404, "No such repository alongside");
      const upstreamPath = gitUpstreamPath(req.method ?? "", along[3]!, url.searchParams, true);
      if (!upstreamPath) throw new HttpError(403, "Repositories alongside are read only: only git fetch is forwarded");
      // Only while its session runs, as for its own repository.
      await running(claims);
      if (target.local === undefined) return serveGit(req, res, hostFor(target).git(target), upstreamPath);
      // A clone on this machine: served by git itself, with no credential involved.
      const dir = localRepoDir(options.localReposDir ?? "/var/lib/factory/local-repos", target.local);
      if (!dir) throw new HttpError(404, `No git repository "${target.local}" in the local-repos folder. Put a clone there and run bootstrap/deploy.sh (see local-repos/README.md).`);
      return serveLocalGit(req, res, dir, upstreamPath);
    }

    const git = /^\/git\/([a-z0-9-]+)\/(.+)$/.exec(url.pathname);
    if (git) {
      // A session may only reach the repository it was started for.
      if (git[1] !== claims.repoId) throw new HttpError(403, "This session is not for that repository");
      // A review session reads its repository and cannot push to it.
      const upstreamPath = gitUpstreamPath(req.method ?? "", git[2]!, url.searchParams, readOnly);
      if (!upstreamPath) throw new HttpError(403, claims.review ? "A review session is read only: only git fetch is forwarded" : claims.plan ? "A plan session is read only: only git fetch is forwarded" : "Only git fetch and push are forwarded");
      // Only while its session runs: a token that outlives its session must not push after the review.
      const goal = await running(claims);
      // A goal may continue on a branch a person named, but never on the branches every task starts from.
      const repo = repoFor(claims);
      if (upstreamPath === "/git-receive-pack" && (goal.branch === repo.defaultBranch || goal.branch === repo.baseBranch)) throw new HttpError(403, `A session never pushes to ${goal.branch}`);
      // A push goes to the goal's own branch and nowhere else.
      return serveGit(req, res, hostFor(repo).git(repo), upstreamPath, goal.branch, () => running(claims));
    }

    // Remote MCP servers: only those switched on for this session's repository.
    const mcp = /^\/mcp\/([a-z0-9]+)(\/.*)?$/.exec(url.pathname);
    if (mcp) {
      // A reviewer gets the repository and the rule, and no tools of the author's.
      if (readOnly) throw new HttpError(403, claims.review ? "A review session has no MCP servers" : "A plan session has no MCP servers");
      // Refused before anything is asked of the API.
      if (mcp[2] !== undefined || url.search !== "") throw new HttpError(400, "An MCP server is reached at its one address: nothing can be added to the path, and no query");
      // Only while its session runs, like git: a token that outlives its session reaches no server.
      await running(claims);
      const server = (await catalogFor(claims.repoId)).mcpServers.find((s) => s.id === mcp[1] && s.transport === "http");
      if (!server) throw new HttpError(404, "No such MCP server for this session's repository");
      const target = mcpTarget(url.pathname, url.search, server);
      if (!target) throw new HttpError(400, "An MCP server is reached at its one address: nothing can be added to the path, and no query");
      return proxyMcp(req, res, server, target);
    }

    if (url.pathname === "/session" && req.method === "GET") {
      const repo = repoFor(claims);
      const goal = await running(claims);
      // Where this goal's sessions start and what its change is compared with: the repository's branches, or the one a person picked for the task.
      const between = branchesFor(repo, goal);
      const saved = ((await api("GET", `/internal/instructions/${repo.id}`)) as { instructions?: Array<{ text: string }> }).instructions ?? [];
      // A reviewer gets the task, the change and the rule: not the owner's instructions to the author, and not the repositories alongside.
      const instructions = goal.review ? { text: "", files: [] } : withSaved(loadInstructions(options.instructionsDir ?? "/etc/factory-instructions", repo.id), saved);
      const catalog = goal.review || goal.plan ? { skills: [], mcpServers: [] } : sessionCatalog(await catalogFor(repo.id));
      // The token says what kind of session this is; the API must agree, or the session gets nothing.
      if ((claims.review === true) !== (goal.review !== undefined)) throw new HttpError(409, "This session's token and the goal's state disagree about whether it is a review");
      if ((claims.plan === true) !== (goal.plan !== undefined)) throw new HttpError(409, "This session's token and the goal's state disagree about whether it is a plan session");
      const assignment: Assignment = {
        goalId: goal.id, title: goal.title, description: goal.description,
        repoId: repo.id, defaultBranch: between.defaultBranch, ...(between.baseBranch ? { baseBranch: between.baseBranch } : {}),
        ...(between.defaultBranch !== repo.defaultBranch ? { rulesBranch: repo.defaultBranch } : {}),
        ...(goal.sameBranch ? { existingBranch: true } : {}),
        branch: goal.branch, gitPath: `/git/${repo.id}`, path: repo.path,
        alongside: goal.review ? [] : repo.alongside.map((a, i) => ({ name: alongsideName(a), gitPath: `/git/${repo.id}/alongside/${i}`, branch: a.branch, path: a.path })),
        ...(repo.run && !goal.review && !goal.plan ? { run: repo.run } : {}),
        ...(!goal.review && !goal.plan && dockerFor(config, repo) ? { docker: true } : {}),
        commands: repo.commands, model: modelFor(config, goal),
        timeoutMinutes: goal.plan ? Math.min(config.plan.minutes, config.sessions.timeoutMinutes) : config.sessions.timeoutMinutes,
        commitName: config.sessions.commitName, commitEmail: config.sessions.commitEmail,
        ...(instructions.text ? { instructions: instructions.text, instructionFiles: instructions.files } : {}),
        ...(goal.followUp ? { followUp: goal.followUp } : {}),
        ...(goal.rebase && goal.followUp && !goal.review && !goal.plan ? { rebase: goal.rebase } : {}),
        ...(goal.reviewed ?? reviewOn(config, repo) ? { reviewRule: REVIEW_RULE } : {}),
        ...(goal.fix ? { fix: goal.fix } : {}),
        ...(goal.criteria && !goal.review && !goal.plan ? { criteria: goal.criteria } : {}),
        ...(goal.waivedTests && !goal.review && !goal.plan ? { waivedTests: goal.waivedTests } : {}),
        ...(config.questions.enabled && !goal.review && !goal.plan && !goal.interactive ? { questions: { max: config.questions.max, waitMinutes: config.questions.waitMinutes } } : {}),
        ...(goal.plan ? { plan: goal.plan } : {}),
        ...(goal.planned ? { planned: goal.planned } : {}),
        ...(goal.openspec && !goal.review && !goal.plan ? { openspec: goal.openspec } : {}),
        ...(repo.dotnetFormat && !goal.review && !goal.plan ? { dotnetFormat: repo.dotnetFormat } : {}),
        ...(config.sonarqube && repo.sonarqube && options.sonarToken ? { sonarqube: true as const } : {}),
        // An interactive goal's own session stays open for the person; the API says whether this is that session.
        ...(goal.interactive && !goal.review && !goal.plan ? { interactive: { idleMinutes: config.chat.idleMinutes, maxMinutes: config.chat.maxMinutes } } : {}),
        ...(config.sessions.testsFirst && !goal.review && !goal.plan ? { testsFirst: true } : {}),
        // After a conversation, a session that only reads says what the factory was missing (chat.retro).
        ...(goal.interactive && !goal.review && !goal.plan && config.chat.retro ? { retro: config.chat.retroModel ? { model: config.chat.retroModel } : {} } : {}),
        ...(goal.review ? { review: { ...goal.review, rule: REVIEW_RULE, maxRounds: config.review.maxRounds, significantLines: config.review.significantLines, significantFiles: config.review.significantFiles, minutes: reviewMinutes(config, repo) } } : {}),
        ...(catalog.skills.length > 0 || catalog.mcpServers.length > 0 ? { catalog } : {}),
      };
      return sendJson(res, 200, assignment);
    }

    // The builds of the goal's own pull request, for `factory-ci`: which passed, failed or still run, and the failed
    // steps with the end of their logs. Read only; a session names no pull request, and the broker reads the repository's host.
    if (url.pathname === "/session/builds" && req.method === "GET") {
      const repo = repoFor(claims);
      const goal = await running(claims);
      const prId = goal.prId ?? (await hostFor(repo).findPullRequest(repo, goal.branch))?.id;
      if (prId === undefined) throw new HttpError(409, `The branch ${goal.branch} has no open pull request yet. Pipelines run on a pull request once it exists: the factory opens it when this session ends.`);
      let builds: PrBuild[];
      try {
        builds = await hostFor(repo).builds(repo, prId, FOR_SESSION);
      } catch (problem) {
        throw new HttpError(502, problem instanceof Error ? problem.message : String(problem));
      }
      return sendJson(res, 200, { pullRequest: prId, builds } satisfies CiReport);
    }

    // What SonarQube found on the goal's pull request, and what a rule means. Read only, for the session's own
    // repository and its own pull request: a session names neither. The token stays here.
    if ((url.pathname === "/session/sonarqube" || url.pathname === "/session/sonarqube/rule") && req.method === "GET") {
      const repo = repoFor(claims);
      const goal = await running(claims);
      const token = options.sonarToken;
      if (!config.sonarqube || !repo.sonarqube) throw new HttpError(404, `SonarQube is not set up for ${repo.id} (sonarqube.url and the repository's sonarqube project key in factory.yaml)`);
      if (!token) throw new HttpError(404, "The factory has no SonarQube token. Run bootstrap/deploy.sh --credentials to give it one.");
      try {
        if (url.pathname === "/session/sonarqube/rule") {
          const key = url.searchParams.get("key") ?? "";
          if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(key)) throw new HttpError(400, "Name the rule by its key, such as csharpsquid:S1481");
          return sendJson(res, 200, await (options.sonarRule ?? sonarRule)(config.sonarqube.url, token, key));
        }
        // The pull request is the goal's own: the one the factory opened or continues on, else the open one of its branch.
        const prId = goal.prId ?? (await hostFor(repo).findPullRequest(repo, goal.branch))?.id;
        if (prId === undefined) throw new HttpError(409, `The branch ${goal.branch} has no open pull request yet. SonarQube analyses a pull request once it exists and its pipeline has run.`);
        return sendJson(res, 200, await (options.sonar ?? sonarReport)(config.sonarqube.url, token, repo.sonarqube.project, prId));
      } catch (problem) {
        if (problem instanceof SonarError) throw new HttpError(problem.status, problem.message);
        throw problem;
      }
    }

    if (url.pathname === "/session/copilot-token" && req.method === "GET") {
      // Phase 1 hands over the configured token as it is. See the README for what that means.
      await running(claims);
      return sendJson(res, 200, { token: copilotToken });
    }

    if (url.pathname === "/session/events" && req.method === "POST") {
      const sent = (await readJson(req)) as { events?: unknown } | undefined;
      await api("POST", `/internal/goals/${claims.goalId}/events`, { events: scrub(sent?.events, secrets), session: claims.session });
      return sendJson(res, 200, { ok: true });
    }

    // An interactive session and the person it works with: their next message, or word to stop the turn or finish.
    // Only the goal's own build session has one; what it gets is the person's text, a user turn like the task itself.
    if (url.pathname === "/session/chat" && req.method === "GET") {
      if (readOnly) throw new HttpError(403, "This session does not talk with a person");
      await running(claims);
      return sendJson(res, 200, await api("POST", `/internal/goals/${claims.goalId}/chat`, { session: claims.session, waiting: url.searchParams.get("waiting") === "1" }));
    }

    // A question for a person, parked on the board, and the answer when there is one.
    if (url.pathname === "/session/question") {
      if (readOnly) throw new HttpError(403, "This session cannot park a question for a person");
      await running(claims);
      if (req.method === "POST") {
        const sent = scrub((await readJson(req)) as Record<string, unknown> | undefined, secrets);
        await api("POST", `/internal/goals/${claims.goalId}/question`, { text: sent?.text, session: claims.session });
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "GET") return sendJson(res, 200, await api("GET", `/internal/goals/${claims.goalId}/question?session=${claims.session}`));
    }

    if (url.pathname === "/session/plan" && req.method === "POST") {
      if (!claims.plan) throw new HttpError(403, "Only a plan session reports a plan");
      await running(claims);
      const report = scrub((await readJson(req)) as Record<string, unknown> | undefined, secrets);
      const answer = (await api("POST", `/internal/goals/${claims.goalId}/plan`, { answer: report?.answer, problem: report?.problem, session: claims.session })) as { goal: Goal };
      return sendJson(res, 200, { ok: true, state: answer.goal.plan?.state });
    }

    if (url.pathname === "/session/review" && req.method === "POST") {
      if (!claims.review) throw new HttpError(403, "Only a review session reports a review");
      const report = scrub((await readJson(req)) as Record<string, unknown> | undefined, secrets);
      // What the change is, from the broker's own fetch and not from the pod: the API judges the review on it.
      const goalNow = await running(claims);
      let verified: VerifiedChange;
      try {
        verified = await hostFor(repoFor(claims)).change(branchesFor(repoFor(claims), goalNow), goalNow.branch, Array.isArray(report?.verdicts) ? report.verdicts.slice(0, 2) : []);
      } catch (error) {
        verified = { problem: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
      }
      const answer = (await api("POST", `/internal/goals/${claims.goalId}/review`, { ...report, session: claims.session, verified })) as { goal: Goal; comment: string };
      const { review, prId } = answer.goal;
      // Each round's outcome goes on the pull request as a comment. Not posting it changes nothing about the outcome.
      // A pull request the factory did not open gets nothing until a person has chosen what to publish.
      if (config.review.publish && config.review.comment && prId !== undefined && review && !answer.goal.reviewOnly) {
        try {
          await hostFor(repoFor(claims)).comment(repoFor(claims), prId, answer.comment, review.state !== "passed");
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          log("review comment failed", { goalId: claims.goalId, reason });
          await api("POST", `/internal/goals/${claims.goalId}/events`, { events: [{ at: new Date().toISOString(), type: "runner.error", text: `The review's outcome was not posted on the pull request: ${reason}` }] }).catch(() => {});
        }
      }
      return sendJson(res, 200, { ok: true, state: review?.state, reason: review?.reason });
    }

    if (url.pathname === "/session/result" && req.method === "POST") {
      if (claims.review) throw new HttpError(403, "A review session reports a review, not a result");
      if (claims.plan) throw new HttpError(403, "A plan session reports a plan, not a result");
      const result = scrub((await readJson(req)) as SessionResult, secrets);
      const report: SessionResult & { prUrl?: string; prId?: number; openspec?: { done: number; total: number; open: string[] } } = { outcome: result?.outcome, summary: String(result?.summary ?? ""), ...(Array.isArray(result?.answers) ? { answers: result.answers.slice(0, 100) } : {}), ...(Array.isArray(result?.unmet) ? { unmet: result.unmet.slice(0, 20) } : {}) };
      // Checked before anything is done on its word, such as opening a pull request.
      const goalNow = await running(claims);
      const pushedGoal = report.outcome === "pushed" ? goalNow : undefined;
      // What was delivered is looked at here, not taken from the pod: a change to a path only a person changes gets no pull request.
      let refused: string | undefined;
      if (pushedGoal) {
        try {
          const wanted = pushedGoal.openspec?.changeId;
          const delivered = await hostFor(repoFor(claims)).change(branchesFor(repoFor(claims), pushedGoal), pushedGoal.branch, [], wanted);
          const guarded = (delivered.files ?? []).flatMap((file) => (file.from ? [file.path, file.from] : [file.path])).map((path) => ({ path, why: protectedPath(path) })).find((item) => item.why);
          if (guarded) refused = `The branch ${pushedGoal.branch} changes ${guarded.path}, and ${guarded.why}. ${pushedGoal.prId !== undefined ? "Its pull request now holds that change: look at it before anything else." : "No pull request was opened."}`;
          // A goal that is built from an OpenSpec change gets no pull request without it.
          if (!refused && wanted !== undefined) {
            const found = delivered.openspec;
            if (!found?.proposal || found.tasks.total === 0) {
              refused = `The branch ${pushedGoal.branch} does not hold the goal's OpenSpec change (${changeFolder(wanted)}/proposal.md and tasks.md), and this goal is built from one. ${pushedGoal.prId !== undefined ? "Its pull request now lacks it: look at it before anything else." : "No pull request was opened."}`;
            } else {
              report.openspec = found.tasks;
            }
          }
        } catch (error) {
          // Not being able to look is not a finding; it is said on the board, and a review (when on) holds for the same reason.
          const reason = error instanceof Error ? error.message : String(error);
          log("pushed branch not checked", { goalId: claims.goalId, reason });
          await api("POST", `/internal/goals/${claims.goalId}/events`, { events: [{ at: new Date().toISOString(), type: "factory.unchecked", text: `The broker could not look at the pushed branch itself: ${reason}` }] }).catch(() => {});
        }
      }
      if (refused) {
        report.outcome = "failed";
        report.summary = refused;
      } else if (pushedGoal?.prId !== undefined && pushedGoal.prUrl) {
        // A follow-up pushed to a branch that already has a pull request; it shows the new commits.
        report.prUrl = pushedGoal.prUrl;
        report.prId = pushedGoal.prId;
      } else if (pushedGoal) {
        const repo = repoFor(claims);
        const goal = pushedGoal;
        try {
          // A branch a person named may have its pull request already: the commits show there, and no second one is opened.
          const created = (goal.sameBranch ? await hostFor(repo).findPullRequest(repo, goal.branch) : undefined) ?? await hostFor(repo).openPullRequest(repo, {
            // Linked to the work item it came from (and the item a task belongs to).
            workItemIds: [goal.workItemId, goal.parentWorkItemId].filter((id): id is number => id !== undefined),
            sourceBranch: goal.branch,
            // A task that started from a branch a person picked goes back into that branch, so the pull request holds its own commits only.
            // A person may also have named the branch it goes into.
            targetBranch: targetFor(repo, goal),
            title: goal.title,
            description: prDescription(goal.description, report.summary, prFooter(config.pullRequests.footer, goal, sessionModel(config, goal.model))),
          });
          report.prUrl = created.url;
          report.prId = created.id;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          log("pull request failed", { goalId: goal.id, reason });
          report.outcome = "failed";
          report.summary = `The branch ${goal.branch} was pushed, but no pull request was opened: ${reason}`;
        }
      }
      await api("POST", `/internal/goals/${claims.goalId}/result`, { ...report, session: claims.session });
      return sendJson(res, 200, { ok: true, prUrl: report.prUrl });
    }

    throw new HttpError(404, "Not found");
  }

  return createServer((req, res) => void handle(req, res).catch((error) => sendError(res, error)));
}
