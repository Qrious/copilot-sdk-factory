import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { DEFAULT_BRANCH_NAME, branchPatternProblem } from "./branchName.ts";
import { DEFAULT_PR_FOOTER, prFooterProblem } from "./pullRequest.ts";
import type { DotnetFormat, RepoCommands } from "./types.ts";

/** Where a repository lives, and so where its pull requests are opened. */
export type RepoHost = "azure-devops" | "github";

/** What builds a GitHub repository's pull requests: GitHub Actions (and whatever else reports a check there), or pipelines in Azure DevOps. */
export type CiKind = "github-actions" | "azure-pipelines";
export const CI_KINDS: readonly CiKind[] = ["github-actions", "azure-pipelines"];

export interface RepoConfig {
  id: string;
  /** Absent: Azure DevOps. The parser always says which. */
  host?: RepoHost;
  /** In Azure DevOps the project; on GitHub the owner (a person or an organization). */
  project: string;
  repository: string;
  /** On GitHub: where the builds of its pull requests are read from. Empty: none are read. */
  ci?: CiKind[];
  /** On GitHub, with `azure-pipelines` in `ci`: the Azure DevOps project whose pipelines build this repository. */
  pipelines?: { project: string };
  /** Where pull requests go. */
  defaultBranch: string;
  /**
   * Where sessions start, when it is not defaultBranch: a branch that carries
   * what the code needs to build and run in a session (for example Linux
   * support). Only the agent's own commits go into the pull request.
   */
  baseBranch?: string;
  commands: RepoCommands;
  /** The folder this repository is cloned into, under the session's work folder. */
  path: string;
  /**
   * Other repositories cloned next to this one, read only: for example an
   * Aspire AppHost that runs the product. Their `path` is the folder they get,
   * so relative project references between the two work.
   */
  alongside: AlongsideRepo[];
  /** How a session starts the product, through the `factory-app` helper. */
  run?: RunConfig;
  /** Session resources for this repository, when the defaults are not enough (Aspire runs containers). */
  session: { memory?: string; cpu?: string };
  /** A Docker engine in this repository's build sessions, whatever `sessions.docker` says; absent: `sessions.docker`, or `run.docker`. */
  docker?: boolean;
  /** Whether this repository's changes are reviewed by a separate session; absent: review.enabled. */
  review?: boolean;
  /** The longest one reviewer may take on this repository's changes; absent: review.minutes. */
  reviewMinutes?: number;
  /** Whether a readiness check runs before this repository's tasks are built; absent: plan.enabled. */
  plan?: boolean;
  /** Whether this repository's goals are built from an OpenSpec change; absent: openspec.enabled. */
  openspec?: boolean;
  /** Run `dotnet format` on the files a session changed, before its commits are delivered. */
  dotnetFormat?: DotnetFormat;
  /** This repository's project in SonarQube (its project key), for what `sonarqube.url` analyses. */
  sonarqube?: { project: string };
}


/**
 * A repository alongside comes from Azure DevOps (`project` and `repository`),
 * from GitHub (`owner` and `repository`; the owner is kept as `project`), or
 * from a clone on the factory's own machine (`local`, a folder name in the
 * broker's local-repos folder), for changes that cannot be pushed anywhere.
 */
export type AlongsideRepo = { branch: string; path: string } & (
  | { project: string; repository: string; host?: RepoHost; local?: undefined }
  | { local: string; project?: undefined; repository?: undefined; host?: undefined }
);

/** Where a repository lives: GitHub when it says so, Azure DevOps otherwise. */
export function hostOf(repo: { host?: RepoHost } | undefined): RepoHost {
  return repo?.host === "github" ? "github" : "azure-devops";
}

/** What a person calls a repository alongside: `Platform/orders-aspire`, or `local-repos/orders-aspire`. */
export function alongsideName(repo: AlongsideRepo): string {
  return repo.local !== undefined ? `local-repos/${repo.local}` : `${repo.project}/${repo.repository}`;
}

export interface RunConfig {
  /** The command that starts the product, for example `dotnet run --project Product.Aspire/AppHost --launch-profile http`. */
  command: string;
  /** Where it runs: a folder under the work folder (the repository's own `path`, an alongside repo's, or "." for the work folder). */
  cwd: string;
  /** Text in the output that means the product is up. Aspire prints "Distributed application started". */
  ready: string;
  /** Seconds to wait for `ready`. */
  readyTimeout: number;
  /** Start a Docker engine in the session for the containers the product starts (Aspire resources). Needs Sysbox. */
  docker: boolean;
}

/** Which work items the board lists. */
export interface TicketsConfig {
  /** Where tickets are created later (Phase 2 write-back). Not used to filter the list. */
  project?: string;
  /** The WHERE clause of a WIQL query, run across every project in the organization. */
  query: string;
  /** The time zone whose date decides which sprint is current. */
  timeZone: string;
  /**
   * Whether a goal can be started from a task, not only from a backlog item
   * (PBI, Bug). Off by default: the design's unit of work is the backlog item.
   */
  startTasks: boolean;
  /** Work item types that count as tasks. */
  taskTypes: string[];
  /** Tickets with this tag become goals by themselves. Absent: a person starts every goal. */
  intake?: { tag: string; repo?: string };
  /** What the factory writes on a goal's work item as the goal moves. Absent: nothing. */
  /** `questions`: a person may send what the readiness check left open to the work item, from the board. */
  writeBack?: { started?: string; prOpen?: string; merged?: string; comment: boolean; questions: boolean };
  /** Work items the factory may create from a draft a person approved: where, of which type, and whether assigned to the PAT's owner. Absent: none. */
  create?: {
    project: string; type: string; assign: boolean;
    /** The area path a created item gets. Absent: Azure DevOps's own default, the project itself. */
    area?: string;
    /** The iteration path a created item gets, or "current": the sprint that holds today. Absent: the project's root iteration. */
    iteration?: string;
    /** With iteration "current": only sprints under this path count, and it is where the item goes when none holds today. */
    iterationUnder?: string;
  };
}

/** Every ticket assigned to the PAT's owner that is not finished, in any project. */
export const DEFAULT_TICKET_QUERY = "[System.AssignedTo] = @Me AND [System.State] NOT IN ('Done', 'Closed', 'Removed', 'Resolved')";

/** An Azure Artifacts feed sessions may restore from. No project means an organization-scoped feed. */
export interface FeedConfig {
  project?: string;
  name: string;
}

export interface FactoryConfig {
  azureDevOps: {
    /**
     * For example https://dev.azure.com/contoso, without a trailing slash.
     * Empty when factory.yaml has no azureDevOps section (a factory on GitHub
     * alone): then there are no work items, feeds or Azure DevOps credential.
     */
    organization: string;
    /**
     * What the broker shows Azure DevOps: a personal access token, or a
     * Microsoft Entra ID token from the owner's sign-in, for an organization
     * whose conditional access policy refuses a PAT.
     */
    auth: "pat" | "entra";
    /** The organization's name, as it appears in Azure DevOps URLs. */
    organizationName: string;
    /**
     * Where the broker sends feed requests: https://pkgs.dev.azure.com/<org>
     * unless set (the end-to-end test points it at its fake).
     */
    packagesUrl: string;
    tickets: TicketsConfig;
    repos: RepoConfig[];
    feeds: FeedConfig[];
  };
  /** Repositories on GitHub. `repos` is empty when factory.yaml has no github section. */
  github: {
    /** https://github.com, or the address of a GitHub Enterprise Server. Git goes here. */
    url: string;
    /** The REST API: https://api.github.com, or <url>/api/v3 on a server of your own. */
    apiUrl: string;
    /** How the broker reaches GitHub for git: with the token over https, or with an SSH key. Sessions see no difference. */
    git: "https" | "ssh";
    /** Where git goes with `git: ssh`: the host of `url` and port 22 unless given. */
    ssh: { host: string; port: number };
    repos: RepoConfig[];
  };
  sessions: {
    maxConcurrent: number;
    /**
     * Backpressure: no new session starts while this many draft pull requests
     * wait for a person. Review is the slow end of the loop; a full queue of
     * pull requests is the signal to stop producing more.
     */
    maxOpenPullRequests: number;
    /** Stop trigger: the factory pauses itself after this many failed sessions in a row. */
    pauseAfterFailures: number;
    /**
     * A Docker engine in every build session, for tests that start containers
     * themselves (Testcontainers). Needs Sysbox. A repository can say otherwise.
     */
    docker: boolean;
    /**
     * Replies a goal may have (each starts a follow-up session). Replies are a
     * stopgap: a correction that keeps coming back belongs in an instruction.
     */
    maxFollowUps: number;
    /** Build sessions write a failing test for each acceptance criterion before they change the code. */
    testsFirst: boolean;
    /** The model a session runs with unless its task picks another. `auto` lets Copilot choose. */
    model: string;
    /** The models a person can pick for a task, besides the default and `auto`. */
    models: string[];
    timeoutMinutes: number;
    /** How a goal's branch is named, with placeholders (branchName.ts). The board can set another; this is what it starts from. */
    branchName: string;
    /** Who the session's commits are from. */
    commitName: string;
    commitEmail: string;
  };
  /**
   * The review of a change by a separate session, after the session that made
   * it: a fresh reviewer that can read the repository and nothing else, and
   * sends what it finds back to the author for up to `maxRounds` rounds.
   */
  review: {
    /** Whether changes are reviewed, for repositories that do not say themselves (repos[].review). */
    enabled: boolean;
    /** Rounds of review before a person decides. */
    maxRounds: number;
    /** A change of more lines or files than these gets a second reviewer, who does not see the first one's answer. */
    significantLines: number;
    significantFiles: number;
    /** The longest one reviewer may take, for repositories that do not say themselves (repos[].reviewMinutes). */
    minutes: number;
    /** The model the reviewer runs with; absent: the goal's own. */
    model?: string;
    /** Whether each round's outcome is posted as a comment on the pull request. */
    comment: boolean;
    /** Whether anything of a review may go on a pull request at all: the comment above, and the findings a person picks on somebody else's pull request. */
    publish: boolean;
  };
  /**
   * The OpenSpec flow: goals are built from an OpenSpec
   * change (proposal, tasks, spec deltas) that a plan session drafts, and a
   * change without one gets no pull request.
   */
  openspec: {
    /** Whether it is on, for repositories that do not say themselves (repos[].openspec). */
    enabled: boolean;
    /** Whether a person accepts each proposal before anything is built; otherwise it is built once the planner calls the task clear. */
    approve: boolean;
    /** The most tasks one session takes; 0 for all of them in one session. */
    tasksPerSession: number;
    /** The most sessions the factory starts by itself to go on with open tasks. */
    maxSessions: number;
  };
  /** The readiness check before building: a session that only reads says whether the task is clear, and how it would be done. */
  plan: {
    /** Whether tasks are checked first, for repositories that do not say themselves (repos[].plan). */
    enabled: boolean;
    /** A clear plan is built at once ("auto"), or waits for a person to accept it ("ask"). A task that is not clear always waits, and so does a kind of task only a person lets through (taskKind.ts). */
    gate: "auto" | "ask";
    /** Checks per goal before it is built as it stands. */
    maxRounds: number;
    /** The longest one check may take. */
    minutes: number;
    /** The model the planner runs with; absent: the goal's own. */
    model?: string;
    /**
     * Goals started from a work item, where checks are not on anyway: "unready" checks the ones whose item does
     * not state what done is (readiness.ts), "always" every one, "off" none.
     */
    workItems: "off" | "unready" | "always";
  };
  /**
   * The most one goal may use, over all its sessions (reviews and the
   * factory's own included). Checked before each session starts; a goal that
   * has reached a limit is held for a person. Absent limits are not checked.
   */
  goalBudget: { sessions?: number; tokens?: number; cost?: number };
  /** Questions an agent may park for a person in the middle of its work. */
  /** The SonarQube server whose findings on a pull request sessions may read, through the broker. Absent: none. */
  sonarqube?: { url: string };
  pullRequests: {
    /** What goes under the description of a pull request the factory opens, with placeholders (pullRequest.ts). Empty: nothing. */
    footer: string;
  };
  /** Interactive sessions: how long one waits for the person's next message, and how long it may last in all. */
  /** `retro`: after a conversation, a session that only reads says what the factory was missing, and what was changed is kept with it; `retroModel` is the model it runs with (absent: the session's own). */
  chat: { idleMinutes: number; maxMinutes: number; retro: boolean; retroModel?: string };
  questions: {
    enabled: boolean;
    /** How many a session may ask. */
    max: number;
    /** How long a session waits for an answer before it finishes what is certain and the goal waits for the person. */
    waitMinutes: number;
  };
  /** What a pull request says back, brought to the author's next session without a person carrying it over. */
  feedback: {
    /** A build that fails on the pull request starts a session that fixes it. */
    builds: boolean;
    /** People's comments on the pull request: left alone, shown under Needs you to send with one click, or sent by themselves. */
    comments: "off" | "ask" | "auto";
    /** The most sessions feedback starts for one goal. */
    maxSessions: number;
  };
}

export class ConfigError extends Error {}

/** A model id as Copilot names them. */
export const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** What the board offers in its model picker: the default first, then `auto`, then the listed ones. */
export function offeredModels(config: Pick<FactoryConfig, "sessions">): string[] {
  return [...new Set([config.sessions.model, "auto", ...config.sessions.models])];
}

function str(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new ConfigError(`${where} must be a non-empty string`);
  return value.trim();
}

function obj(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(`${where} must be a mapping`);
  return value as Record<string, unknown>;
}

function flag(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") throw new ConfigError(`${where} must be true or false`);
  return value;
}

function optStr(value: unknown, where: string): string | undefined {
  return value === undefined || value === null ? undefined : str(value, where);
}

/** A reviewer's time in minutes. */
function minutesOfReview(value: unknown, where: string): number {
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 3 || minutes > 120) throw new ConfigError(`${where} must be a whole number from 3 to 120`);
  return minutes;
}

export function parseConfig(text: string): FactoryConfig {
  const root = obj(parse(text), "factory.yaml");
  // The repositories are in Azure DevOps, on GitHub, or both. Without the azureDevOps section there are no work items or feeds either.
  const hasAdo = root.azureDevOps !== undefined && root.azureDevOps !== null;
  const hasGitHub = root.github !== undefined && root.github !== null;
  if (!hasAdo && !hasGitHub) throw new ConfigError("factory.yaml needs an azureDevOps section, a github section, or both: that is where the repositories are");
  const ado = hasAdo ? obj(root.azureDevOps, "azureDevOps") : {};
  const organization = hasAdo ? str(ado.organization, "azureDevOps.organization").replace(/\/+$/, "") : "";
  if (hasAdo && !/^https:\/\//.test(organization)) throw new ConfigError("azureDevOps.organization must be an https URL");
  const organizationName = hasAdo ? orgName(organization) : "";
  const auth = ado.auth === undefined || ado.auth === null ? "pat" : ado.auth;
  if (auth !== "pat" && auth !== "entra") throw new ConfigError("azureDevOps.auth must be pat or entra");
  const packagesUrl = hasAdo ? (optStr(ado.packagesUrl, "azureDevOps.packagesUrl") ?? `https://pkgs.dev.azure.com/${organizationName}`).replace(/\/+$/, "") : "";
  if (hasAdo && !/^https:\/\//.test(packagesUrl)) throw new ConfigError("azureDevOps.packagesUrl must be an https URL");
  const gh = hasGitHub ? obj(root.github, "github") : {};
  const githubUrl = (optStr(gh.url, "github.url") ?? "https://github.com").replace(/\/+$/, "");
  if (!/^https:\/\/[^/?#]+(\/[^?#]*)?$/.test(githubUrl)) throw new ConfigError("github.url must be an https URL, such as https://github.com or the address of your GitHub Enterprise Server");
  const githubApiUrl = (optStr(gh.apiUrl, "github.apiUrl") ?? (githubUrl === "https://github.com" ? "https://api.github.com" : `${githubUrl}/api/v3`)).replace(/\/+$/, "");
  if (!/^https:\/\/[^/?#]+(\/[^?#]*)?$/.test(githubApiUrl)) throw new ConfigError("github.apiUrl must be an https URL, such as https://api.github.com");
  const githubGit = optStr(gh.git, "github.git") ?? "https";
  if (githubGit !== "https" && githubGit !== "ssh") throw new ConfigError(`github.git must be https or ssh, not "${githubGit}"`);
  const ghSsh = gh.ssh === undefined || gh.ssh === null ? {} : obj(gh.ssh, "github.ssh");
  if (gh.ssh !== undefined && gh.ssh !== null && githubGit !== "ssh") throw new ConfigError("github.ssh is only read with github.git: ssh. Add that line, or take github.ssh out");
  const sshHost = optStr(ghSsh.host, "github.ssh.host") ?? new URL(githubUrl).hostname;
  // A name or an address and nothing else: it becomes part of a command line for ssh.
  if (!/^(?!-)[A-Za-z0-9.-]{1,253}$/.test(sshHost)) throw new ConfigError(`github.ssh.host must be a host name, such as github.com or ssh.github.com, not "${sshHost.slice(0, 80)}"`);
  const sshPort = ghSsh.port === undefined || ghSsh.port === null ? 22 : ghSsh.port;
  if (typeof sshPort !== "number" || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) throw new ConfigError("github.ssh.port must be a port number, such as 22 or 443");
  const feeds = (ado.feeds === undefined || ado.feeds === null ? [] : ado.feeds) as unknown;
  if (!Array.isArray(feeds)) throw new ConfigError("azureDevOps.feeds must be a list");
  const feedList = feeds.map((entry, i): FeedConfig => {
    const feed = obj(entry, `azureDevOps.feeds[${i}]`);
    const project = optStr(feed.project, `azureDevOps.feeds[${i}].project`);
    return { ...(project ? { project } : {}), name: str(feed.name, `azureDevOps.feeds[${i}].name`) };
  });
  const tickets = ado.tickets === undefined || ado.tickets === null ? {} : obj(ado.tickets, "azureDevOps.tickets");
  const timeZone = optStr(tickets.timeZone, "azureDevOps.tickets.timeZone") ?? "UTC";
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
  } catch {
    throw new ConfigError(`azureDevOps.tickets.timeZone "${timeZone}" is not a time zone (use a name such as Europe/London)`);
  }
  const query = optStr(tickets.query, "azureDevOps.tickets.query") ?? DEFAULT_TICKET_QUERY;
  if (/\b(select|from|order\s+by|asof)\b/i.test(query.replace(/'[^']*'/g, "''"))) {
    throw new ConfigError("azureDevOps.tickets.query is only the WHERE clause, without SELECT, FROM, ORDER BY or ASOF");
  }
  const ticketProject = optStr(tickets.project, "azureDevOps.tickets.project");
  const taskTypes = tickets.taskTypes === undefined ? ["Task"] : tickets.taskTypes;
  if (!Array.isArray(taskTypes) || taskTypes.some((t) => typeof t !== "string" || !t.trim())) throw new ConfigError("azureDevOps.tickets.taskTypes must be a list of work item type names");
  if (tickets.startTasks !== undefined && typeof tickets.startTasks !== "boolean") throw new ConfigError("azureDevOps.tickets.startTasks must be true or false");
  const listOf = (value: unknown, where: string): unknown[] => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new ConfigError(`${where} must be a list`);
    return value;
  };
  const adoList = listOf(ado.repos, "azureDevOps.repos");
  const githubList = listOf(gh.repos, "github.repos");
  if (!hasGitHub && adoList.length === 0) throw new ConfigError("azureDevOps.repos must list at least one repository");
  if (hasGitHub && adoList.length + githubList.length === 0) throw new ConfigError("factory.yaml must list at least one repository, under github.repos or azureDevOps.repos");

  const seen = new Set<string>();
  const sonarqube = sonarServer(root.sonarqube);
  const hosts = { ado: hasAdo, github: hasGitHub };
  const parseRepo = (entry: unknown, where: string, host: RepoHost): RepoConfig => {
    const repo = obj(entry, where);
    const id = str(repo.id, `${where}.id`);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new ConfigError(`${where}.id must be lowercase letters, digits and dashes`);
    if (seen.has(id)) throw new ConfigError(`${where}.id "${id}" is used twice`);
    seen.add(id);
    const commands = repo.commands === undefined ? {} : obj(repo.commands, `${where}.commands`);
    if (repo.tier !== undefined) throw new ConfigError(`${where}.tier is no longer a setting: the factory has one mode, and every goal works under the same rules. Remove it.`);
    const workspace = workspaceSettings(repo, where, hosts);
    return {
      id,
      host,
      ...(host === "github" ? githubRepo(repo, where, hasAdo) : { project: adoProject(repo, where), repository: str(repo.repository, `${where}.repository`) }),
      defaultBranch: optStr(repo.defaultBranch, `${where}.defaultBranch`) ?? "main",
      ...branchSetting(optStr(repo.baseBranch, `${where}.baseBranch`), optStr(repo.defaultBranch, `${where}.defaultBranch`) ?? "main"),
      commands: {
        build: optStr(commands.build, `${where}.commands.build`),
        test: optStr(commands.test, `${where}.commands.test`),
        lint: optStr(commands.lint, `${where}.commands.lint`),
      },
      ...workspace,
      ...(repo.review === undefined || repo.review === null ? {} : { review: flag(repo.review, `${where}.review`) }),
      ...(repo.reviewMinutes === undefined || repo.reviewMinutes === null ? {} : { reviewMinutes: minutesOfReview(repo.reviewMinutes, `${where}.reviewMinutes`) }),
      ...(repo.plan === undefined || repo.plan === null ? {} : { plan: flag(repo.plan, `${where}.plan`) }),
      ...(repo.openspec === undefined || repo.openspec === null ? {} : { openspec: flag(repo.openspec, `${where}.openspec`) }),
      ...dotnetFormat(repo.dotnetFormat, `${where}.dotnetFormat`, workspace),
      ...sonarProject(repo.sonarqube, `${where}.sonarqube`, sonarqube !== undefined),
    };
  };
  const adoRepos = adoList.map((entry, i) => parseRepo(entry, `azureDevOps.repos[${i}]`, "azure-devops"));
  const githubRepos = githubList.map((entry, i) => parseRepo(entry, `github.repos[${i}]`, "github"));
  const repos = [...adoRepos, ...githubRepos];

  let intake: TicketsConfig["intake"];
  if (tickets.intake !== undefined && tickets.intake !== null) {
    const raw = obj(tickets.intake, "azureDevOps.tickets.intake");
    const tag = str(raw.tag, "azureDevOps.tickets.intake.tag").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,48}$/.test(tag)) throw new ConfigError("azureDevOps.tickets.intake.tag must be a tag name of letters, digits, spaces, dots, dashes and underscores");
    const repo = optStr(raw.repo, "azureDevOps.tickets.intake.repo");
    if (repo !== undefined && !repos.some((r) => r.id === repo)) throw new ConfigError(`azureDevOps.tickets.intake.repo names "${repo}", which is not one of the repos`);
    if (raw.tier !== undefined) throw new ConfigError("azureDevOps.tickets.intake.tier is no longer a setting: the factory has one mode, and every goal works under the same rules. Remove it.");
    intake = { tag, ...(repo ? { repo } : {}) };
  }
  let create: TicketsConfig["create"];
  if (tickets.create !== undefined && tickets.create !== null && tickets.create !== false) {
    const raw = tickets.create === true ? {} : obj(tickets.create, "azureDevOps.tickets.create");
    const project = (optStr(raw.project, "azureDevOps.tickets.create.project") ?? ticketProject ?? "").trim();
    if (!project) throw new ConfigError("azureDevOps.tickets.create needs a project to create work items in: set azureDevOps.tickets.create.project or azureDevOps.tickets.project");
    const type = (optStr(raw.type, "azureDevOps.tickets.create.type") ?? "Product Backlog Item").trim();
    if (type.length === 0 || type.length > 60 || /[\/$?#%]/.test(type)) throw new ConfigError("azureDevOps.tickets.create.type must be a work item type name, such as Product Backlog Item or User Story");
    const path = (key: "area" | "iteration" | "iterationUnder"): string | undefined => {
      const value = optStr(raw[key], `azureDevOps.tickets.create.${key}`)?.trim().replace(/^\\+|\\+$/g, "");
      if (value === undefined || value === "") return undefined;
      if (value.length > 400 || /[\u0000-\u001f]/.test(value)) throw new ConfigError(`azureDevOps.tickets.create.${key} must be a path as Azure DevOps shows it, such as Tickets\\Team A`);
      return value;
    };
    const area = path("area");
    const iteration = path("iteration");
    const iterationUnder = path("iterationUnder");
    if (iterationUnder && iteration?.toLowerCase() !== "current") throw new ConfigError("azureDevOps.tickets.create.iterationUnder goes with iteration: current (it says which team's sprints count). Take it out, or set iteration: current");
    create = {
      project, type, assign: raw.assign === undefined ? true : flag(raw.assign, "azureDevOps.tickets.create.assign"),
      ...(area ? { area } : {}), ...(iteration ? { iteration: iteration.toLowerCase() === "current" ? "current" : iteration } : {}), ...(iterationUnder ? { iterationUnder } : {}),
    };
  }
  let writeBack: TicketsConfig["writeBack"];
  if (tickets.writeBack !== undefined && tickets.writeBack !== null) {
    const raw = obj(tickets.writeBack, "azureDevOps.tickets.writeBack");
    const state = (key: "started" | "prOpen" | "merged") => {
      const value = optStr(raw[key], `azureDevOps.tickets.writeBack.${key}`)?.trim();
      if (value !== undefined && (value.length === 0 || value.length > 60)) throw new ConfigError(`azureDevOps.tickets.writeBack.${key} must be a work item state name`);
      return value ? { [key]: value } : {};
    };
    writeBack = { ...state("started"), ...state("prOpen"), ...state("merged"), comment: raw.comment === undefined ? true : flag(raw.comment, "azureDevOps.tickets.writeBack.comment"), questions: raw.questions === undefined ? false : flag(raw.questions, "azureDevOps.tickets.writeBack.questions") };
  }

  const sessions = root.sessions === undefined ? {} : obj(root.sessions, "sessions");
  const maxConcurrent = Number(sessions.maxConcurrent ?? 2);
  const timeoutMinutes = Number(sessions.timeoutMinutes ?? 45);
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) throw new ConfigError("sessions.maxConcurrent must be a whole number of at least 1");
  const maxOpenPullRequests = Number(sessions.maxOpenPullRequests ?? 5);
  const pauseAfterFailures = Number(sessions.pauseAfterFailures ?? 3);
  const maxFollowUps = Number(sessions.maxFollowUps ?? 2);
  if (!Number.isInteger(maxFollowUps) || maxFollowUps < 0) throw new ConfigError("sessions.maxFollowUps must be a whole number of 0 or more (0 turns replies off)");
  if (!Number.isInteger(maxOpenPullRequests) || maxOpenPullRequests < 1) throw new ConfigError("sessions.maxOpenPullRequests must be a whole number of at least 1");
  if (!Number.isInteger(pauseAfterFailures) || pauseAfterFailures < 1) throw new ConfigError("sessions.pauseAfterFailures must be a whole number of at least 1");
  if (!(timeoutMinutes > 0)) throw new ConfigError("sessions.timeoutMinutes must be positive");

  const plan = root.plan === undefined || root.plan === null ? {} : obj(root.plan, "plan");
  const planGate = plan.gate === undefined ? "auto" : String(plan.gate);
  if (planGate !== "auto" && planGate !== "ask") throw new ConfigError('plan.gate must be "auto" or "ask"');
  const planRounds = Number(plan.maxRounds ?? 2);
  if (!Number.isInteger(planRounds) || planRounds < 1 || planRounds > 5) throw new ConfigError("plan.maxRounds must be a whole number from 1 to 5");
  const planMinutes = Number(plan.minutes ?? 10);
  if (!(planMinutes >= 1 && planMinutes <= 60)) throw new ConfigError("plan.minutes must be from 1 to 60");
  const planWorkItems = plan.workItems === undefined ? "off" : String(plan.workItems);
  if (planWorkItems !== "off" && planWorkItems !== "unready" && planWorkItems !== "always") throw new ConfigError('plan.workItems must be "off", "unready" or "always"');
  const testsFirst = sessions.testsFirst === undefined ? false : flag(sessions.testsFirst, "sessions.testsFirst");
  const planModel = optStr(plan.model, "plan.model");
  if (planModel !== undefined && !MODEL.test(planModel)) throw new ConfigError("plan.model must be a model id such as gpt-5, or auto");

  const goalBudgetIn = root.goalBudget === undefined || root.goalBudget === null ? {} : obj(root.goalBudget, "goalBudget");
  const goalBudget: FactoryConfig["goalBudget"] = {};
  for (const key of ["sessions", "tokens", "cost"] as const) {
    if (goalBudgetIn[key] === undefined || goalBudgetIn[key] === null) continue;
    const limit = Number(goalBudgetIn[key]);
    if (!(limit > 0) || (key !== "cost" && !Number.isInteger(limit))) throw new ConfigError(`goalBudget.${key} must be a ${key === "cost" ? "positive number" : "whole number of at least 1"}`);
    goalBudget[key] = limit;
  }

  const pullRequests = root.pullRequests === undefined || root.pullRequests === null ? {} : obj(root.pullRequests, "pullRequests");
  // An empty footer is a choice (no footer), so it is not read with the helper that refuses empty text.
  if (pullRequests.footer !== undefined && pullRequests.footer !== null && typeof pullRequests.footer !== "string") throw new ConfigError("pullRequests.footer must be text");
  const footer = (typeof pullRequests.footer === "string" ? pullRequests.footer : DEFAULT_PR_FOOTER).trim();
  const footerProblem = prFooterProblem(footer);
  if (footerProblem) throw new ConfigError(`pullRequests.footer ${footerProblem}`);
  const questions = root.questions === undefined || root.questions === null ? {} : obj(root.questions, "questions");
  const chat = root.chat === undefined || root.chat === null ? {} : obj(root.chat, "chat");
  const chatIdle = Number(chat.idleMinutes ?? 20);
  if (!Number.isInteger(chatIdle) || chatIdle < 1 || chatIdle > 240) throw new ConfigError("chat.idleMinutes must be a whole number from 1 to 240");
  const chatMax = Number(chat.maxMinutes ?? 240);
  if (!Number.isInteger(chatMax) || chatMax < chatIdle || chatMax > 1440) throw new ConfigError("chat.maxMinutes must be a whole number from chat.idleMinutes to 1440");
  const retroModel = optStr(chat.retroModel, "chat.retroModel");
  if (retroModel !== undefined && !MODEL.test(retroModel)) throw new ConfigError("chat.retroModel must be a model id such as gpt-5-mini, or auto");
  const questionsMax = Number(questions.max ?? 2);
  if (!Number.isInteger(questionsMax) || questionsMax < 1 || questionsMax > 5) throw new ConfigError("questions.max must be a whole number from 1 to 5");
  const questionsWait = Number(questions.waitMinutes ?? 10);
  if (!(questionsWait >= 0 && questionsWait <= 120)) throw new ConfigError("questions.waitMinutes must be from 0 to 120 (0: never wait, park the question at once)");

  const feedback = root.feedback === undefined || root.feedback === null ? {} : obj(root.feedback, "feedback");
  const feedbackComments = feedback.comments === undefined ? "off" : feedback.comments === false ? "off" : String(feedback.comments);
  if (!["off", "ask", "auto"].includes(feedbackComments)) throw new ConfigError('feedback.comments must be "off", "ask" or "auto"');
  const feedbackSessions = Number(feedback.maxSessions ?? 3);
  if (!Number.isInteger(feedbackSessions) || feedbackSessions < 1 || feedbackSessions > 20) throw new ConfigError("feedback.maxSessions must be a whole number from 1 to 20");

  const review = root.review === undefined || root.review === null ? {} : obj(root.review, "review");
  const reviewComment = review.comment === undefined ? false : flag(review.comment, "review.comment");
  const reviewPublish = review.publish === undefined ? true : flag(review.publish, "review.publish");
  if (reviewComment && !reviewPublish) throw new ConfigError("review.comment is on while review.publish is off: with review.publish: false nothing of a review goes on a pull request. Take one of the two out");
  const maxRounds = Number(review.maxRounds ?? 3);
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 10) throw new ConfigError("review.maxRounds must be a whole number from 1 to 10");
  const significantLines = Number(review.significantLines ?? 400);
  const significantFiles = Number(review.significantFiles ?? 15);
  if (!Number.isInteger(significantLines) || significantLines < 1) throw new ConfigError("review.significantLines must be a whole number of at least 1");
  if (!Number.isInteger(significantFiles) || significantFiles < 1) throw new ConfigError("review.significantFiles must be a whole number of at least 1");
  const reviewerMinutes = minutesOfReview(review.minutes ?? 20, "review.minutes");
  const reviewModel = optStr(review.model, "review.model");
  if (reviewModel !== undefined && !MODEL.test(reviewModel)) throw new ConfigError("review.model must be a model id such as gpt-5, or auto");

  const model = optStr(sessions.model, "sessions.model") ?? "auto";
  if (!MODEL.test(model)) throw new ConfigError("sessions.model must be a model id such as gpt-5, or auto");
  const branchPattern = optStr(sessions.branchName, "sessions.branchName") ?? DEFAULT_BRANCH_NAME;
  const patternProblem = branchPatternProblem(branchPattern);
  if (patternProblem) throw new ConfigError(`sessions.branchName: ${patternProblem}`);
  const listed = sessions.models ?? [];
  if (!Array.isArray(listed) || listed.some((m) => typeof m !== "string" || !MODEL.test(m))) {
    throw new ConfigError("sessions.models must be a list of model ids, such as [gpt-5, claude-sonnet-4.5]");
  }

  return {
    azureDevOps: {
      organization, auth, organizationName, packagesUrl,
      tickets: { ...(ticketProject ? { project: ticketProject } : {}), query, timeZone, startTasks: tickets.startTasks === true, taskTypes: (taskTypes as string[]).map((t) => t.trim()), ...(intake ? { intake } : {}), ...(writeBack ? { writeBack } : {}), ...(create ? { create } : {}) }, repos: adoRepos, feeds: feedList,
    },
    github: { url: githubUrl, apiUrl: githubApiUrl, git: githubGit, ssh: { host: sshHost, port: sshPort }, repos: githubRepos },
    sessions: {
      maxConcurrent,
      maxOpenPullRequests,
      pauseAfterFailures,
      docker: sessions.docker === undefined ? false : flag(sessions.docker, "sessions.docker"),
      maxFollowUps,
      testsFirst,
      timeoutMinutes,
      branchName: branchPattern,
      model,
      models: [...new Set(listed as string[])],
      commitName: optStr(sessions.commitName, "sessions.commitName") ?? "Copilot Factory",
      commitEmail: optStr(sessions.commitEmail, "sessions.commitEmail") ?? "copilot-factory@localhost",
    },
    review: {
      enabled: review.enabled === undefined ? false : flag(review.enabled, "review.enabled"),
      maxRounds, significantLines, significantFiles, minutes: reviewerMinutes,
      ...(reviewModel ? { model: reviewModel } : {}),
      // A review stays on the board unless asked for: what goes on a pull request is read by everyone who follows it.
      comment: reviewComment,
      publish: reviewPublish,
    },
    openspec: openspecSettings(root.openspec),
    plan: {
      enabled: plan.enabled === undefined ? false : flag(plan.enabled, "plan.enabled"),
      gate: planGate, maxRounds: planRounds, minutes: planMinutes, ...(planModel ? { model: planModel } : {}), workItems: planWorkItems,
    },
    goalBudget,
    ...(sonarqube ? { sonarqube } : {}),
    pullRequests: { footer },
    chat: { idleMinutes: chatIdle, maxMinutes: chatMax, retro: chat.retro === undefined ? true : flag(chat.retro, "chat.retro"), ...(retroModel ? { retroModel } : {}) },
    questions: { enabled: questions.enabled === undefined ? false : flag(questions.enabled, "questions.enabled"), max: questionsMax, waitMinutes: questionsWait },
    feedback: {
      builds: feedback.builds === undefined ? false : flag(feedback.builds, "feedback.builds"),
      comments: feedbackComments as "off" | "ask" | "auto",
      maxSessions: feedbackSessions,
    },
  };
}

const FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const QUANTITY = /^\d+(\.\d+)?(Ki|Mi|Gi|m)?$/;

/** The workspace layout and run settings of one repository. */
function openspecSettings(value: unknown): FactoryConfig["openspec"] {
  const raw = value === undefined || value === null ? {} : obj(value, "openspec");
  // Both were lists of tiers. There is one mode now: a repository's goals are built from a change or they are not.
  if (raw.tiers !== undefined) throw new ConfigError("openspec.tiers is no longer a setting: with openspec.enabled (or a repository's own openspec) every goal is built from a change, unless a task is started without one on the board. Remove it.");
  if (Array.isArray(raw.approve)) throw new ConfigError("openspec.approve is true or false now, not a list of tiers: true makes every proposal wait until you accept it.");
  const tasksPerSession = Number(raw.tasksPerSession ?? 0);
  if (!Number.isInteger(tasksPerSession) || tasksPerSession < 0 || tasksPerSession > 50) throw new ConfigError("openspec.tasksPerSession must be a whole number from 0 (all tasks in one session) to 50");
  const maxSessions = Number(raw.maxSessions ?? 5);
  if (!Number.isInteger(maxSessions) || maxSessions < 0 || maxSessions > 30) throw new ConfigError("openspec.maxSessions must be a whole number from 0 to 30");
  return {
    enabled: raw.enabled === undefined ? false : flag(raw.enabled, "openspec.enabled"),
    approve: raw.approve === undefined || raw.approve === null ? false : flag(raw.approve, "openspec.approve"), tasksPerSession, maxSessions,
  };
}

const INSIDE = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._\/ -]{1,200}$/;

/** `sonarqube: { url }`: the server, over https only, since the broker sends its token there. */
function sonarServer(value: unknown): { url: string } | undefined {
  if (value === undefined || value === null) return undefined;
  const text = str(obj(value, "sonarqube").url, "sonarqube.url").replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ConfigError(`sonarqube.url must be an address like https://sonarqube.example.com, not "${text}"`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new ConfigError("sonarqube.url must be an https address without a user name, query or fragment");
  return { url: text };
}

/** `repos[].sonarqube`: the repository's project key, as a string or as `{ project }`. */
function sonarProject(value: unknown, where: string, server: boolean): { sonarqube?: { project: string } } {
  if (value === undefined || value === null) return {};
  if (!server) throw new ConfigError(`${where} is set, but there is no sonarqube.url to ask`);
  const project = typeof value === "string" ? str(value, where) : str(obj(value, where).project, `${where}.project`);
  if (!/^[A-Za-z0-9_.:-]{1,400}$/.test(project)) throw new ConfigError(`${where} must be the project's key in SonarQube (letters, digits, "-", "_", "." and ":")`);
  return { sonarqube: { project } };
}

/** `dotnetFormat: true`, or its settings. The .editorconfig may come from a repository alongside, named by its path. */
function dotnetFormat(value: unknown, where: string, workspace: Pick<RepoConfig, "alongside">): { dotnetFormat?: DotnetFormat } {
  if (value === undefined || value === null || value === false) return {};
  if (value === true) return { dotnetFormat: { whitespaceOnly: false } };
  const raw = obj(value, where);
  let editorconfig: DotnetFormat["editorconfig"];
  if (raw.editorconfig !== undefined && raw.editorconfig !== null) {
    const ec = obj(raw.editorconfig, `${where}.editorconfig`);
    const repo = optStr(ec.repo, `${where}.editorconfig.repo`);
    if (repo !== undefined && !workspace.alongside.some((a) => a.path === repo)) {
      throw new ConfigError(`${where}.editorconfig.repo must be the path of a repository alongside this one (${workspace.alongside.map((a) => a.path).join(", ") || "there is none: add it under alongside"})`);
    }
    const path = optStr(ec.path, `${where}.editorconfig.path`) ?? ".editorconfig";
    if (!INSIDE.test(path)) throw new ConfigError(`${where}.editorconfig.path must be a path inside the repository, without ".."`);
    if (repo === undefined && path === ".editorconfig") throw new ConfigError(`${where}.editorconfig names the repository's own .editorconfig in its root, which is used anyway: leave it out`);
    editorconfig = { ...(repo ? { repo } : {}), path };
  }
  const project = optStr(raw.project, `${where}.project`);
  if (project !== undefined && !INSIDE.test(project)) throw new ConfigError(`${where}.project must be a path inside the repository, without ".."`);
  const whitespaceOnly = raw.whitespaceOnly === undefined ? false : flag(raw.whitespaceOnly, `${where}.whitespaceOnly`);
  if (whitespaceOnly && project) throw new ConfigError(`${where} has both project and whitespaceOnly: whitespace formatting takes no project`);
  return { dotnetFormat: { ...(editorconfig ? { editorconfig } : {}), ...(project ? { project } : {}), whitespaceOnly } };
}

/** A GitHub owner (a person or an organization) and a repository name, as they stand in an address. */
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

function adoProject(repo: Record<string, unknown>, where: string): string {
  if (repo.owner !== undefined) throw new ConfigError(`${where}.owner is for a repository on GitHub: list it under github.repos, or name its Azure DevOps project with project`);
  return str(repo.project, `${where}.project`);
}

function githubName(raw: Record<string, unknown>, where: string): { project: string; repository: string } {
  if (raw.project !== undefined) throw new ConfigError(`${where}.project is for a repository in Azure DevOps: on GitHub, name its owner with owner`);
  const owner = str(raw.owner, `${where}.owner`);
  if (!GITHUB_OWNER.test(owner)) throw new ConfigError(`${where}.owner must be a GitHub user or organization name (letters, digits and dashes)`);
  const repository = str(raw.repository, `${where}.repository`);
  if (!GITHUB_NAME.test(repository)) throw new ConfigError(`${where}.repository must be the repository's name on GitHub (letters, digits, dot, dash, underscore), without its owner`);
  return { project: owner, repository };
}

/** What a repository on GitHub says of itself: owner and name, and where the builds of its pull requests are read. */
function githubRepo(raw: Record<string, unknown>, where: string, hasAdo: boolean): Pick<RepoConfig, "project" | "repository" | "ci" | "pipelines"> {
  const asked = raw.ci === undefined || raw.ci === null ? ["github-actions"] : raw.ci === false ? [] : Array.isArray(raw.ci) ? raw.ci : [raw.ci];
  const ci = [...new Set(asked.map((kind) => {
    if (!CI_KINDS.includes(kind as CiKind)) throw new ConfigError(`${where}.ci must be github-actions, azure-pipelines, a list of both, or false for none`);
    return kind as CiKind;
  }))];
  let pipelines: { project: string } | undefined;
  if (ci.includes("azure-pipelines")) {
    if (!hasAdo) throw new ConfigError(`${where}.ci has azure-pipelines, which needs the azureDevOps section: its organization is where the pipelines run`);
    const project = typeof raw.pipelines === "string" ? raw.pipelines.trim() : raw.pipelines === undefined || raw.pipelines === null ? "" : (optStr(obj(raw.pipelines, `${where}.pipelines`).project, `${where}.pipelines.project`) ?? "");
    if (!project) throw new ConfigError(`${where}.ci has azure-pipelines, so ${where}.pipelines must name the Azure DevOps project whose pipelines build this repository`);
    pipelines = { project };
  } else if (raw.pipelines !== undefined && raw.pipelines !== null) {
    throw new ConfigError(`${where}.pipelines goes with azure-pipelines in ${where}.ci. Add it there, or take pipelines out`);
  }
  return { ...githubName(raw, where), ci, ...(pipelines ? { pipelines } : {}) };
}

function workspaceSettings(repo: Record<string, unknown>, where: string, hosts: { ado: boolean; github: boolean }): Pick<RepoConfig, "path" | "alongside" | "run" | "session"> {
  const path = optStr(repo.path, `${where}.path`) ?? "repo";
  if (!FOLDER.test(path)) throw new ConfigError(`${where}.path must be one folder name (letters, digits, dot, dash, underscore)`);

  const list = repo.alongside === undefined || repo.alongside === null ? [] : repo.alongside;
  if (!Array.isArray(list)) throw new ConfigError(`${where}.alongside must be a list`);
  const folders = new Set([path]);
  const alongside = list.map((entry, i): AlongsideRepo => {
    const at = `${where}.alongside[${i}]`;
    const item = obj(entry, at);
    const folder = str(item.path, `${at}.path`);
    if (!FOLDER.test(folder)) throw new ConfigError(`${at}.path must be one folder name (letters, digits, dot, dash, underscore)`);
    if (folders.has(folder)) throw new ConfigError(`${at}.path "${folder}" is already used in this workspace`);
    folders.add(folder);
    const branch = optStr(item.branch, `${at}.branch`) ?? "main";
    const local = optStr(item.local, `${at}.local`);
    if (local === undefined && item.owner !== undefined) {
      if (!hosts.github) throw new ConfigError(`${at} names a repository on GitHub (owner), which needs the github section in factory.yaml`);
      return { ...githubName(item, at), host: "github", branch, path: folder };
    }
    if (local === undefined) {
      if (!hosts.ado) throw new ConfigError(`${at} names a repository in Azure DevOps (project), which needs the azureDevOps section in factory.yaml. For one on GitHub, use owner and repository`);
      return { project: str(item.project, `${at}.project`), repository: str(item.repository, `${at}.repository`), branch, path: folder };
    }
    if (item.project !== undefined || item.repository !== undefined || item.owner !== undefined) throw new ConfigError(`${at} has both local and project/repository: use local for a clone in the local-repos folder, project and repository for one in Azure DevOps, or owner and repository for one on GitHub`);
    if (!FOLDER.test(local)) throw new ConfigError(`${at}.local must be one folder name in the local-repos folder (letters, digits, dot, dash, underscore)`);
    return { local, branch, path: folder };
  });

  let run: RunConfig | undefined;
  if (repo.run !== undefined && repo.run !== null) {
    const r = obj(repo.run, `${where}.run`);
    const cwd = optStr(r.cwd, `${where}.run.cwd`) ?? path;
    if (cwd !== "." && !folders.has(cwd)) throw new ConfigError(`${where}.run.cwd must be "." or the path of this repository or one alongside it (${[...folders].join(", ")})`);
    const readyTimeout = Number(r.readyTimeout ?? 300);
    if (!(readyTimeout > 0)) throw new ConfigError(`${where}.run.readyTimeout must be a number of seconds`);
    run = {
      command: str(r.command, `${where}.run.command`),
      cwd,
      ready: optStr(r.ready, `${where}.run.ready`) ?? "Distributed application started",
      readyTimeout,
      docker: r.docker === true,
    };
  }

  const session = repo.session === undefined || repo.session === null ? {} : obj(repo.session, `${where}.session`);
  const memory = optStr(session.memory, `${where}.session.memory`);
  const cpu = optStr(session.cpu, `${where}.session.cpu`);
  for (const [name, value] of [["memory", memory], ["cpu", cpu]] as const) {
    if (value !== undefined && !QUANTITY.test(value)) throw new ConfigError(`${where}.session.${name} must be a Kubernetes quantity, like 8Gi or 4`);
  }
  const docker = repo.docker === undefined || repo.docker === null ? undefined : flag(repo.docker, `${where}.docker`);
  if (docker === false && run?.docker) throw new ConfigError(`${where}.docker is false, but ${where}.run.docker is true: the product's containers need the engine. Take one of the two out`);
  return { path, alongside, ...(run ? { run } : {}), session: { ...(memory ? { memory } : {}), ...(cpu ? { cpu } : {}) }, ...(docker === undefined ? {} : { docker }) };
}

/** A base branch the same as the default branch is no base branch. */
function branchSetting(baseBranch: string | undefined, defaultBranch: string): { baseBranch?: string } {
  return baseBranch && baseBranch !== defaultBranch ? { baseBranch } : {};
}

/** The organization's name from https://dev.azure.com/<org> or https://<org>.visualstudio.com. */
function orgName(organization: string): string {
  const url = new URL(organization);
  const legacy = /^([a-z0-9][a-z0-9-]*)\.visualstudio\.com$/i.exec(url.hostname);
  const name = legacy ? legacy[1] : url.pathname.split("/").filter(Boolean)[0];
  if (!name) throw new ConfigError("azureDevOps.organization must name the organization, as in https://dev.azure.com/<org>");
  return decodeURIComponent(name);
}

export function loadConfig(path = process.env.FACTORY_CONFIG ?? "/etc/factory/factory.yaml"): FactoryConfig {
  return parseConfig(readFileSync(path, "utf8"));
}

/**
 * Whether a repository's build sessions get a Docker engine: its own setting,
 * otherwise the factory's, and always where its product starts containers.
 */
export function dockerFor(config: FactoryConfig, repo: Pick<RepoConfig, "docker" | "run"> | undefined): boolean {
  return repo?.docker ?? (repo?.run?.docker === true || config.sessions.docker);
}

/** How long a reviewer may take to correct an answer that could not be used, in the session that gave it. */
export const REVIEW_REPAIR_MINUTES = 5;

/** The longest one reviewer may take on a change to a repository: its own setting, otherwise review.minutes. */
export function reviewMinutes(config: FactoryConfig, repo: Pick<RepoConfig, "reviewMinutes"> | undefined): number {
  return repo?.reviewMinutes ?? config.review.minutes;
}

/**
 * How long a whole review session may last: two reviewers, each asked twice
 * at most and each time with room to correct its answer, the design reviewer
 * when there is one, and the clone before them.
 */
export function reviewSessionMinutes(minutes: number, design: boolean): number {
  return 4 * (minutes + REVIEW_REPAIR_MINUTES) + (design ? minutes : 0) + 10;
}

/** Whether a repository's changes are reviewed by a separate session: its own setting, otherwise review.enabled. */
export function reviewOn(config: FactoryConfig, repo: Pick<RepoConfig, "review"> | undefined): boolean {
  return repo?.review ?? config.review.enabled;
}

/** Whether goals in this repository are built from an OpenSpec change. A person can start one task without (`noChange` on the goal). */
export function openspecFor(config: FactoryConfig, repo: Pick<RepoConfig, "openspec"> | undefined): boolean {
  return repo?.openspec ?? config.openspec.enabled;
}

export function planOn(config: FactoryConfig, repo: Pick<RepoConfig, "plan"> | undefined): boolean {
  return repo?.plan ?? config.plan.enabled;
}

/** Every repository the factory works on: those in Azure DevOps, then those on GitHub. */
export function allRepos(config: Pick<FactoryConfig, "azureDevOps" | "github">): RepoConfig[] {
  return [...config.azureDevOps.repos, ...config.github.repos];
}

/** Whether factory.yaml has an azureDevOps section: work items, feeds and the repositories there. */
export function usesAzureDevOps(config: Pick<FactoryConfig, "azureDevOps">): boolean {
  return config.azureDevOps.organization !== "";
}

/** Whether any repository is on GitHub, so that the broker needs a token for it. */
export function usesGitHub(config: Pick<FactoryConfig, "github">): boolean {
  return config.github.repos.length > 0;
}

export function findRepo(config: FactoryConfig, repoId: string): RepoConfig | undefined {
  return allRepos(config).find((repo) => repo.id === repoId);
}
