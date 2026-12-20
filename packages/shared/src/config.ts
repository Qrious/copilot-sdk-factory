import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { TIERS, type RepoCommands, type Tier } from "./types.ts";

export interface RepoConfig {
  id: string;
  project: string;
  repository: string;
  defaultBranch: string;
  commands: RepoCommands;
  tier: { default: Tier; critical: string[] };
}

export interface FactoryConfig {
  azureDevOps: {
    /** For example https://dev.azure.com/contoso, without a trailing slash. */
    organization: string;
    tickets: { project: string };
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
  const tickets = obj(ado.tickets, "azureDevOps.tickets");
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
  if (!Number.isInteger(maxOpenPullRequests) || maxOpenPullRequests < 1) throw new ConfigError("sessions.maxOpenPullRequests must be a whole number of at least 1");
  if (!Number.isInteger(pauseAfterFailures) || pauseAfterFailures < 1) throw new ConfigError("sessions.pauseAfterFailures must be a whole number of at least 1");
  if (!(timeoutMinutes > 0)) throw new ConfigError("sessions.timeoutMinutes must be positive");

  return {
    azureDevOps: { organization, tickets: { project: str(tickets.project, "azureDevOps.tickets.project") }, repos },
    sessions: {
      maxConcurrent,
      maxOpenPullRequests,
      pauseAfterFailures,
      timeoutMinutes,
      model: optStr(sessions.model, "sessions.model") ?? "auto",
      commitName: optStr(sessions.commitName, "sessions.commitName") ?? "Copilot Factory",
      commitEmail: optStr(sessions.commitEmail, "sessions.commitEmail") ?? "copilot-factory@localhost",
    },
  };
}

export function loadConfig(path = process.env.FACTORY_CONFIG ?? "/etc/factory/factory.yaml"): FactoryConfig {
  return parseConfig(readFileSync(path, "utf8"));
}

export function findRepo(config: FactoryConfig, repoId: string): RepoConfig | undefined {
  return config.azureDevOps.repos.find((repo) => repo.id === repoId);
}
