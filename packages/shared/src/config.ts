import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { TIERS, type RepoCommands, type Tier } from "./types.ts";

export interface RepoConfig {
  id: string;
  project: string;
  repository: string;
  /** Where pull requests go. */
  defaultBranch: string;
  /**
   * Where sessions start, when it is not defaultBranch: a branch that carries
   * what the code needs to build and run in a session (for example Linux
   * support). Only the agent's own commits go into the pull request.
   */
  baseBranch?: string;
  commands: RepoCommands;
  tier: { default: Tier; critical: string[] };
}

/** Which work items the board lists. */
export interface TicketsConfig {
  /** Where tickets are created later (Phase 2 write-back). Not used to filter the list. */
  project?: string;
  /** The WHERE clause of a WIQL query, run across every project in the organization. */
  query: string;
  /** The time zone whose date decides which sprint is current. */
  timeZone: string;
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
    /** For example https://dev.azure.com/contoso, without a trailing slash. */
    organization: string;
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
     * Replies a goal may have (each starts a follow-up session). Replies are a
     * stopgap: a correction that keeps coming back belongs in an instruction.
     */
    maxFollowUps: number;
    model: string;
    timeoutMinutes: number;
    /** Who the session's commits are from. */
    commitName: string;
    commitEmail: string;
  };
}

export class ConfigError extends Error {}

function str(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new ConfigError(`${where} must be a non-empty string`);
  return value.trim();
}

function obj(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(`${where} must be a mapping`);
  return value as Record<string, unknown>;
}

function optStr(value: unknown, where: string): string | undefined {
  return value === undefined || value === null ? undefined : str(value, where);
}

export function parseConfig(text: string): FactoryConfig {
  const root = obj(parse(text), "factory.yaml");
  const ado = obj(root.azureDevOps, "azureDevOps");
  const organization = str(ado.organization, "azureDevOps.organization").replace(/\/+$/, "");
  if (!/^https:\/\//.test(organization)) throw new ConfigError("azureDevOps.organization must be an https URL");
  const organizationName = orgName(organization);
  const packagesUrl = (optStr(ado.packagesUrl, "azureDevOps.packagesUrl") ?? `https://pkgs.dev.azure.com/${organizationName}`).replace(/\/+$/, "");
  if (!/^https:\/\//.test(packagesUrl)) throw new ConfigError("azureDevOps.packagesUrl must be an https URL");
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
  if (!Array.isArray(ado.repos) || ado.repos.length === 0) throw new ConfigError("azureDevOps.repos must list at least one repository");

  const seen = new Set<string>();
  const repos = ado.repos.map((entry, i): RepoConfig => {
    const where = `azureDevOps.repos[${i}]`;
    const repo = obj(entry, where);
    const id = str(repo.id, `${where}.id`);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new ConfigError(`${where}.id must be lowercase letters, digits and dashes`);
    if (seen.has(id)) throw new ConfigError(`${where}.id "${id}" is used twice`);
    seen.add(id);
    const commands = repo.commands === undefined ? {} : obj(repo.commands, `${where}.commands`);
    const tier = repo.tier === undefined ? {} : obj(repo.tier, `${where}.tier`);
    const defaultTier = (tier.default ?? "routine") as Tier;
    if (!TIERS.includes(defaultTier)) throw new ConfigError(`${where}.tier.default must be one of ${TIERS.join(", ")}`);
    return {
      id,
      project: str(repo.project, `${where}.project`),
      repository: str(repo.repository, `${where}.repository`),
      defaultBranch: optStr(repo.defaultBranch, `${where}.defaultBranch`) ?? "main",
      ...branchSetting(optStr(repo.baseBranch, `${where}.baseBranch`), optStr(repo.defaultBranch, `${where}.defaultBranch`) ?? "main"),
      commands: {
        build: optStr(commands.build, `${where}.commands.build`),
        test: optStr(commands.test, `${where}.commands.test`),
        lint: optStr(commands.lint, `${where}.commands.lint`),
      },
      tier: { default: defaultTier, critical: Array.isArray(tier.critical) ? tier.critical.map(String) : [] },
    };
  });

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

  return {
    azureDevOps: {
      organization, organizationName, packagesUrl,
      tickets: { ...(ticketProject ? { project: ticketProject } : {}), query, timeZone }, repos, feeds: feedList,
    },
    sessions: {
      maxConcurrent,
      maxOpenPullRequests,
      pauseAfterFailures,
      maxFollowUps,
      timeoutMinutes,
      model: optStr(sessions.model, "sessions.model") ?? "auto",
      commitName: optStr(sessions.commitName, "sessions.commitName") ?? "Copilot Factory",
      commitEmail: optStr(sessions.commitEmail, "sessions.commitEmail") ?? "copilot-factory@localhost",
    },
  };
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

export function findRepo(config: FactoryConfig, repoId: string): RepoConfig | undefined {
  return config.azureDevOps.repos.find((repo) => repo.id === repoId);
}
