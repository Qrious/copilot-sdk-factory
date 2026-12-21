// Types shared by the API, the broker, the runner and the web app.

export const STAGES = ["plan", "design", "build", "test", "review"] as const;
export type Stage = (typeof STAGES)[number];

export const TIERS = ["exploration", "routine", "critical"] as const;
export type Tier = (typeof TIERS)[number];

/**
 * Where a goal stands. `waiting` and gate states arrive with the Phase 2 flow.
 * `merged` and `abandoned` are what became of the pull request in Azure DevOps;
 * `stopped` means a person stopped the session.
 */
export type GoalStatus = "queued" | "running" | "pr_open" | "merged" | "abandoned" | "no_changes" | "stopped" | "failed";

/** Statuses a goal does not leave. */
export const FINAL_STATUSES: readonly GoalStatus[] = ["merged", "abandoned", "no_changes", "stopped", "failed"];

export interface Goal {
  id: string;
  title: string;
  description: string;
  /** `adhoc` until ticket intake exists (Phase 2). */
  source: "adhoc" | "ticket";
  workItemId?: number;
  repoId: string;
  tier: Tier;
  stage: Stage;
  status: GoalStatus;
  branch: string;
  prUrl?: string;
  /** The pull request's number in its repository, to follow what becomes of it. */
  prId?: number;
  /** Why the goal failed, or what the session reported when it ended. */
  summary?: string;
  createdAt: string;
  updatedAt: string;
}

/** One thing that happened in a session, as the UI shows it. */
export interface SessionEvent {
  goalId: string;
  seq: number;
  at: string;
  /** `runner.*` for the runner's own steps, `permission.*` for decisions, otherwise the SDK's event type. */
  type: string;
  text: string;
  data?: Record<string, unknown>;
}

export type NewSessionEvent = Omit<SessionEvent, "goalId" | "seq">;

/** What the broker tells a session pod to do. */
export interface Assignment {
  goalId: string;
  title: string;
  description: string;
  tier: Tier;
  repoId: string;
  defaultBranch: string;
  branch: string;
  /** Path on the broker that proxies this session's repository. */
  gitPath: string;
  commands: RepoCommands;
  model: string;
  timeoutMinutes: number;
  commitName: string;
  commitEmail: string;
}

export interface RepoCommands {
  build?: string;
  test?: string;
  lint?: string;
}

export interface SessionResult {
  outcome: "pushed" | "no_changes" | "failed";
  summary: string;
}

/** What the API tells the broker about a goal when a session asks for its assignment. */
export type GoalForSession = Pick<Goal, "id" | "title" | "description" | "tier" | "repoId" | "branch">;

/**
 * Whether the factory starts sessions. A person can pause it (the kill
 * switch), and it pauses itself when a stop trigger fires.
 */
export interface FactoryState {
  paused: boolean;
  /** Why it is paused, in words for the board. */
  reason?: string;
  /** `person` for the pause button, `trigger` for a stop trigger. */
  by?: "person" | "trigger";
  since?: string;
  /** Sessions that failed in a row, for the stop trigger. Reset by a good run and by resuming. */
  failuresInRow?: number;
}

/** What the board shows about the factory as a whole. */
export interface FactoryStatus extends FactoryState {
  running: number;
  maxConcurrent: number;
  openPullRequests: number;
  maxOpenPullRequests: number;
  /** Why queued goals are not starting, when they are not. */
  held?: string;
}

/** What the API asks the broker about a pull request. */
export type PullRequestState = "active" | "completed" | "abandoned";

/** A work item from Azure DevOps, as the board lists it. Read only in this phase. */
export interface Ticket {
  id: number;
  title: string;
  type: string;
  state: string;
  project: string;
  areaPath: string;
  iterationPath: string;
  /** The ticket's iteration, when it has dates. `current` when today falls inside them. */
  sprint?: { name: string; start: string; finish: string; current: boolean };
  tags: string[];
  assignedTo?: string;
  changedAt: string;
  /** The work item's page in Azure DevOps. */
  url: string;
}

export interface TicketList {
  tickets: Ticket[];
  /** When the list was last fetched; undefined before the first fetch. */
  fetchedAt?: string;
  /** Why the last fetch failed, if it did. The list is then the previous one. */
  error?: string;
}
