import { isAbsolute, relative, resolve } from "node:path";
import { protectedPath, type RepoCommands, type Tier } from "@cf/shared";

// Tests and the review import it from here, where the write rule uses it.
export { protectedPath };

/**
 * The first rungs of the design's decision ladder: hard deny, rule allow, tier
 * policy. The classifier and the ask-a-person rung arrive in Phase 3; until
 * then a request that would be asked is denied, and the agent is told why.
 *
 * This is not the security boundary. The pod, its network policy and the
 * egress gateway are. A shell command can be written in more ways than these
 * patterns can read, so the rules here keep the work sensible and the record
 * useful; they do not contain a hostile agent.
 */

export type Ask =
  | { kind: "shell"; command: string }
  | { kind: "read"; path: string }
  | { kind: "write"; path: string }
  | { kind: "url"; url: string }
  | { kind: "mcp"; server: string; tool: string; readOnly: boolean }
  | { kind: "other"; what: string };

export interface Policy {
  workspace: string;
  tier: Tier;
  commands: RepoCommands;
  /** Directories outside the workspace that may be read and written (temp space). */
  scratch: string[];
  /** False when the runner pushes at the end instead (a repository with a base branch). */
  pushAllowed?: boolean;
  /** The branch holds other people's commits (a goal that continues on a branch a person named): a push that replaces them is refused. */
  keepHistory?: boolean;
  /** The MCP servers the session was configured with (from the board). */
  mcpServers?: string[];
  /** Those of them that are the session image's own browser (factory-browser). */
  browsers?: string[];
  /**
   * A review or plan session. Read only toward everything outside its pod:
   * it pushes and fetches nothing, and uses no MCP server. Inside the pod it
   * may run commands and write files, since its checkout is thrown away. The
   * boundary is the broker, which forwards only git fetch for its token.
   */
  readOnly?: boolean;
  /** What a read-only session is called in a refusal: "a review session" unless said otherwise. */
  role?: string;
}

export interface Decision {
  verdict: "allow" | "deny";
  rung: "hard-deny" | "rule" | "tier";
  reason: string;
}

const allow = (rung: Decision["rung"], reason: string): Decision => ({ verdict: "allow", rung, reason });
const deny = (rung: Decision["rung"], reason: string): Decision => ({ verdict: "deny", rung, reason });

const NEVER: Array<[RegExp, string]> = [
  [/^git\s+(.*\s)?remote\s+(add|set-url|remove|rm|rename)\b/, "changing git remotes is never allowed; push to origin"],
  [/^git\s+(.*\s)?config\b.*\b(remote\.|url\.|http\.|credential\.)/, "changing git's remote, URL, HTTP or credential settings is never allowed"],
  [/^git\s+(.*\s)?push\b.*(:\/\/|\b[\w.-]+@[\w.-]+:)/, "pushing to an explicit address is never allowed; push to origin"],
  [/^(az|kubectl|helm|terraform|pulumi|gh|ssh|scp|sftp)\b/, "cloud, cluster and remote-shell tools are never allowed in a session"],
  [/^docker\s+(push|login)\b/, "publishing images is never allowed in a session"],
  [/^(npm|pnpm|yarn)\s+publish\b/, "publishing packages is never allowed in a session"],
  [/^(dotnet\s+nuget\s+push|nuget\s+push|twine\s+upload)\b/, "publishing packages is never allowed in a session"],
];

const READ_ONLY = /^(ls|cat|head|tail|wc|pwd|echo|grep|rg|find|fd|tree|stat|file|which|diff|sort|uniq|cut|true|test|\[|dotnet\s+(--info|--version|--list-sdks|--list-runtimes|(nuget\s+)?list\s+package|package\s+list|sln\s+list|workload\s+list)(\s|$))/;
/** Running and looking at the product inside the session: the factory-app helper, the containers it started, and requests to it on localhost. */
const PRODUCT = /^(factory-app(\s|$)|docker\s+(ps|logs|images|inspect|stats\s+--no-stream)(\s|$)|docker\s+compose\s+(ps|logs)(\s|$)|curl\s+(-[a-zA-Z]+\s+)*['"]?https?:\/\/(localhost|127\.0\.0\.1)[:/])/;
/** The session image's own read of SonarQube and of the pull request's builds, through the broker. They change nothing. */
const SONAR = /^factory-(sonar|ci)(\s|$)/;
const RESTORE = /^(dotnet\s+(restore|tool\s+restore)|npm\s+(ci|install)|pnpm\s+install|yarn(\s+install)?)(\s|$)/;

const CREDENTIAL_FILES = /(^|\/)(\.git-credentials|\.npmrc|\.netrc|nuget\.config|id_[a-z0-9]+|\.env(\.[^/]*)?)$/i;

/** Splits a command line into the commands it chains. Quoting is not understood; see the note at the top. */
export function segments(command: string): string[] {
  return command
    .split(/&&|\|\||[;|\n]/)
    .map((part) => part.trim().replace(/^(sudo\s+|env\s+|time\s+|nohup\s+)+/, "").replace(/^([A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, ""))
    .filter((part) => part.length > 0);
}

function inside(root: string, path: string): string | undefined {
  const rel = relative(root, resolve(root, path));
  if (rel === "") return ".";
  return rel.startsWith("..") || isAbsolute(rel) ? undefined : rel.split("\\").join("/");
}

function locate(policy: Policy, path: string): { area: "workspace"; rel: string } | { area: "scratch" } | undefined {
  const rel = inside(policy.workspace, path);
  if (rel !== undefined) return { area: "workspace", rel };
  if (policy.scratch.some((dir) => inside(dir, resolve(policy.workspace, path)) !== undefined)) return { area: "scratch" };
  return undefined;
}

function declared(policy: Policy, segment: string): boolean {
  return Object.values(policy.commands).some((command) => {
    if (!command) return false;
    const base = command.trim();
    return segment === base || segment.startsWith(`${base} `);
  });
}

function byTier(policy: Policy, what: string): Decision {
  if (policy.tier === "exploration") return allow("tier", `${what}: allowed in the exploration tier`);
  return deny("tier", `${what}: not covered by a rule, and asking a person is not available yet in the ${policy.tier} tier. Use the repository's declared commands or another approach.`);
}

const who = (policy: Policy) => policy.role ?? "a review session";

export function decide(ask: Ask, policy: Policy): Decision {
  switch (ask.kind) {
    case "shell": {
      const parts = segments(ask.command);
      if (parts.length === 0) return deny("hard-deny", "empty command");
      for (const part of parts) {
        for (const [pattern, reason] of NEVER) if (pattern.test(part)) return deny("hard-deny", reason);
        if (policy.keepHistory && /^git\s+(.*\s)?push\b.*(\s(--force\S*|-[A-Za-z]*f[A-Za-z]*|--mirror|--delete|-d)(\s|$)|\s\+\S|\s:\S)/.test(part)) {
          return deny("hard-deny", "this branch was there before the task and holds other people's commits; add commits on top and push without force");
        }
        if (policy.readOnly && /^git\s+(.*\s)?push\b/.test(part)) {
          return deny("hard-deny", `${who(policy)} pushes nothing (the broker would refuse it); put what you found in your answer`);
        }
        if (policy.pushAllowed === false && /^git\s+(.*\s)?push\b/.test(part)) {
          return deny("hard-deny", "commit only; the factory pushes when the session ends, because only your commits (not the base branch's) go into the pull request");
        }
      }
      if (policy.readOnly) {
        // Its checkout is a copy that is thrown away with the pod, and its token can only fetch: what it runs here
        // changes nothing anywhere else. So it may look at the change however it likes (cd, a build, the tests).
        // It still works from the repository and the task alone, so nothing is downloaded by hand.
        const fetches = parts.find((part) => /^(curl|wget)\b/.test(part) && !PRODUCT.test(part));
        if (fetches) return deny("hard-deny", `${who(policy)} fetches nothing; work from the repository and the task`);
        return allow("rule", "a command in a session whose copy of the repository is thrown away");
      }
      const unknown = parts.filter((part) => !(/^git(\s|$)/.test(part) || READ_ONLY.test(part) || RESTORE.test(part) || PRODUCT.test(part) || SONAR.test(part) || declared(policy, part)));
      if (unknown.length === 0) return allow("rule", "git, read-only, package restore, running the product, or a declared repository command");
      return byTier(policy, `command "${unknown[0]!.slice(0, 80)}"`);
    }
    case "read": {
      const where = locate(policy, ask.path);
      // The pod is the fence: what lies outside the repository in it is the image, the session's own temp files and the
      // repositories alongside. Reading those is as harmless as a `cat` of them. Credential files stay refused anywhere.
      if (!where) return CREDENTIAL_FILES.test(ask.path) ? deny("hard-deny", "credential files are never read") : allow("rule", "read inside the session's pod, outside the repository");
      if (where.area === "workspace" && CREDENTIAL_FILES.test(where.rel)) return deny("hard-deny", "credential files are never read");
      return allow("rule", "read inside the workspace");
    }
    case "write": {
      const where = locate(policy, ask.path);
      // A file outside the repository never reaches a commit, and the pod is thrown away. Not the files git and the
      // package tools take their credentials and remotes from.
      if (!where) return CREDENTIAL_FILES.test(ask.path) || /(^|\/)\.gitconfig$|(^|\/)\.git\/config$/.test(ask.path) ? deny("hard-deny", "credential and git settings files are never written") : allow("rule", "a file inside the session's pod, outside the repository");
      // Nothing such a session writes leaves its pod: its findings go in its answer.
      if (policy.readOnly) return allow("rule", "a file in a copy of the repository that is thrown away");
      if (where.area === "scratch") return allow("rule", "write in temp space");
      if (CREDENTIAL_FILES.test(where.rel)) return deny("hard-deny", "credential files are never written");
      const guarded = protectedPath(where.rel);
      if (guarded) return deny("hard-deny", guarded);
      return allow("rule", "write inside the workspace");
    }
    case "url":
      if (policy.readOnly) return deny("hard-deny", `${who(policy)} fetches nothing; work from the repository and the task`);
      // The egress gateway decides what is reachable; this decides whether to try.
      return byTier(policy, `fetching ${ask.url.slice(0, 120)}`);
    case "mcp":
      // Only servers the factory configured (on the board) are used at all.
      if (!(policy.mcpServers ?? []).includes(ask.server)) return deny("hard-deny", `the MCP server "${ask.server.slice(0, 60)}" is not one the factory configured`);
      // A tool that says it only reads is allowed; one that changes something depends on the tier.
      if (ask.readOnly) return allow("rule", `read-only tool of the MCP server ${ask.server}`);
      // The image's own browser acts inside the pod, on pages the fence lets it reach: usable in every tier.
      // It is baked in, so installing one is never the answer (and would be a download).
      if ((policy.browsers ?? []).includes(ask.server)) {
        if (/install/i.test(ask.tool)) return deny("hard-deny", "the browser is already in the session image; nothing is installed in a session");
        return allow("rule", `the session's own browser (${ask.tool.slice(0, 60)})`);
      }
      return byTier(policy, `MCP tool ${ask.server}-${ask.tool.slice(0, 60)}`);
    case "other":
      if (policy.readOnly) return deny("hard-deny", `${who(policy)} only reads the repository (${ask.what.slice(0, 60)})`);
      return byTier(policy, ask.what);
  }
}
