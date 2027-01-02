// Types shared by the API, the broker, the runner and the web app.
import type { DesignAssignment } from "./design.ts";
import type { GoalFeedback } from "./feedback.ts";
import type { GoalOpenSpec, SessionOpenSpec } from "./openspec.ts";
import type { GoalDraft } from "./draft.ts";
import type { Plan } from "./plan.ts";
import type { ReadinessLevel } from "./readiness.ts";
import type { Question } from "./question.ts";
import type { Unmet } from "./unmet.ts";
import type { FindingAnswer, Review, ReviewFinding } from "./review.ts";

export const STAGES = ["plan", "design", "build", "test", "review"] as const;
export type Stage = (typeof STAGES)[number];

/**
 * Where a goal stands. `waiting` means no session runs and a person is asked
 * something first (`Goal.waitingFor` says what). `merged` and `abandoned` are
 * what became of the pull request in Azure DevOps; `stopped` means a person
 * stopped the session.
 */
/** `drafted`: the goal was to draft a work item, the item was created, and nothing was started from it here. */
export type GoalStatus = "queued" | "running" | "waiting" | "pr_open" | "merged" | "abandoned" | "no_changes" | "stopped" | "failed" | "drafted";

/** What a waiting goal waits for: a plan to accept or questions about the task, a question the agent parked, or more budget. */
export type WaitingFor = "plan" | "question" | "budget" | "draft";

/**
 * Where an open pull request stands with people: whether it is still a draft,
 * and how its reviewers voted. Counts only; no names are kept.
 */
export interface PrStanding {
  /** Still a draft: nobody has been asked to review it yet. */
  draft: boolean;
  /** Reviewers on it, people and groups. */
  reviewers: number;
  /** Votes "approved" and "approved with suggestions". */
  approved: number;
  /** Votes "waiting for the author" and "rejected". */
  changesAsked: number;
  /** Required reviewers that have not approved. */
  requiredOpen: number;
}

/** Statuses a goal does not leave. */
export const FINAL_STATUSES: readonly GoalStatus[] = ["merged", "abandoned", "no_changes", "stopped", "failed", "drafted"];

export interface Goal {
  id: string;
  title: string;
  description: string;
  /** `adhoc` until ticket intake exists (Phase 2). */
  /** `request`: a request someone sent, of which a work item is being drafted (see draft.ts). */
  source: "adhoc" | "ticket" | "request" | "review";
  /**
   * The goal is a review of a pull request the factory did not open. Its only
   * sessions are review sessions: nothing is built, and nothing is pushed to
   * that branch, whatever the review finds.
   */
  reviewOnly?: boolean;
  /** The work item this goal drafts, until it is created. */
  draft?: GoalDraft;
  /** The work item the goal was started from. */
  workItemId?: number;
  /** Its type (Product Backlog Item, Bug, Task, ...). */
  workItemType?: string;
  /** For a task: the item it belongs to. Tasks of one item run one after another. */
  parentWorkItemId?: number;
  /** The work item's page in Azure DevOps. */
  workItemUrl?: string;
  /** What the person wrote when they started the goal from the work item; kept so that it stays when the item is read again. */
  startNote?: string;
  /** The last time a person asked on the work item from the board (tickets.writeBack.questions), and what they sent. */
  asked?: { at: string; text: string };
  /** What the work item's own fields said when the goal started: whether it states what done is (readiness.ts). */
  readiness?: { level: ReadinessLevel; notes: string[] };
  /** The acceptance criteria the work item states itself. A plan's own take their place (`acceptanceCriteria`). */
  criteria?: string[];
  repoId: string;
  stage: Stage;
  status: GoalStatus;
  branch: string;
  /** The branch a person picked to start from, when not the repository's own (see startBranch.ts). */
  startBranch?: string;
  /** The work goes onto `startBranch` itself, and into its pull request, instead of a branch of the goal's own. */
  sameBranch?: boolean;
  /** `startBranch` did not exist: the control side made it for this task, at this commit or this branch's tip. */
  createFrom?: string;
  /** The commit `startBranch` was made at. */
  createdCommit?: string;
  /** The pull request goes into this branch, when a person named one that is not where the task started. */
  targetBranch?: string;
  /**
   * Auto-fix, chosen when the task was started: the factory keeps the pull
   * request mergeable and green by itself. A conflict with the target is
   * rebased away by the runner (an agent only when that stops), and a failed
   * build starts a session, whatever `feedback.builds` says.
   */
  autoFix?: boolean;
  /**
   * Chosen when the task was started, on a repository with review on: no AI
   * review follows this task's sessions by itself. A person can still ask
   * for one. It only ever switches a review off.
   */
  noReview?: boolean;
  /** A person started this task without an OpenSpec change, in a repository whose goals are built from one. */
  noChange?: boolean;
  /**
   * Chosen when the task was started: its sessions stay open after each turn
   * and wait for the person's next message, instead of ending with one answer.
   */
  interactive?: boolean;
  /** While an interactive session runs: what the person sent that it has not taken yet, and what they asked of it. */
  chat?: GoalChat;
  /** The model this goal's sessions run with. Absent: the factory's default (sessions.model). */
  model?: string;
  prUrl?: string;
  /** The pull request's number in its repository, to follow what becomes of it. */
  prId?: number;
  /** Where the open pull request stands with people, as the broker last read it from Azure DevOps. */
  pullRequest?: PrStanding;
  /** What a person took off Needs you, and why. It counts for the thing they took off only (`key`); something new on the goal shows again. */
  dismissed?: { key: string; reason: string; at: string };
  /** A reply waiting for the next session on this goal (a follow-up). */
  followUp?: string;
  /** How many sessions have run for this goal. */
  sessions?: number;
  /** How many of them the factory started by itself: reviews, and the author answering a review. They are not follow-ups. */
  autoSessions?: number;
  /** Set while the goal is `waiting`: what a person is asked. */
  waitingFor?: WaitingFor;
  /** Which moments were already written on the goal's work item (write-back), so that each is written once. */
  wroteBack?: string[];
  /** Set when the goal is built from an OpenSpec change: which one, and how far its tasks are. */
  openspec?: GoalOpenSpec;
  /** Set once the goal's budget was reached: how many more budgets a person allowed, and why it was held last. */
  budget?: { extra: number; reason?: string };
  /** What the agent asked a person in the middle of its work, until it is answered and the session has ended. */
  question?: Question;
  /** The readiness check before building, when it is on for the goal's repository. */
  plan?: Plan;
  /** Where the goal stands with what its pull request says back: failed builds and people's comments. */
  feedback?: GoalFeedback;
  /** Where the review of this goal's change by a separate session stands, when review is on for its repository. */
  review?: Review;
  /** Why the goal failed, or what the session reported when it ended. */
  summary?: string;
  /** What this goal's sessions have used so far, added up from their model calls. */
  usage?: Usage;
  /** When a person took the finished goal off the board. It stays in the store, for Metrics. */
  removedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Model usage: tokens in and out, and the cost the model calls reported (premium requests or credits, as the subscription counts them). */
export interface Usage {
  tokens: number;
  /** Absent until a call reports one. */
  cost?: number;
}

/** What the Copilot subscription has left, as a session last reported it. */
export interface Budget {
  /** When a session reported it. */
  at: string;
  unit?: "ai_credits" | "requests" | "tokens";
  unlimited?: boolean;
  /** The share of the budget that is left, 0 to 100. */
  remainingPercent?: number;
  available?: number;
  entitled?: number;
  /** When the budget starts again, in epoch milliseconds. */
  resetAt?: number;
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
  repoId: string;
  /** Where the pull request goes. */
  defaultBranch: string;
  /** Where the session starts, when not defaultBranch; only the agent's commits are moved onto defaultBranch. */
  baseBranch?: string;
  branch: string;
  /** The goal's branch was there before the goal: the first session checks it out instead of making it. */
  existingBranch?: boolean;
  /** The repository's real default branch, when `defaultBranch` is a start branch a person picked. A reviewer takes the repository's own rules from here. */
  rulesBranch?: string;
  /** Path on the broker that proxies this session's repository. */
  gitPath: string;
  /** The folder the repository is cloned into, under the work folder. */
  path: string;
  /** Repositories cloned next to it, read only (fetch, no push). */
  alongside: Array<{ name: string; gitPath: string; branch: string; path: string }>;
  /** How the session starts the product with `factory-app`. */
  run?: { command: string; cwd: string; ready: string; readyTimeout: number; docker: boolean };
  /** This session has a Docker engine of its own, for the product's containers or for tests that start some. */
  docker?: boolean;
  commands: RepoCommands;
  model: string;
  timeoutMinutes: number;
  /** Skills and MCP servers managed on the board, for this session's repository. */
  catalog?: SessionCatalog;
  commitName: string;
  commitEmail: string;
  /** Private instructions from the factory's owner (instructions/), added to the agent's system instructions. */
  instructions?: string;
  /** Which instruction files were used, for the session log. */
  instructionFiles?: string[];
  /** Set when this session answers a person's reply to an earlier session on the same goal. */
  followUp?: FollowUp;
  /** Set when review is on: the rule this change will be reviewed against, for the author to read. */
  reviewRule?: string;
  /** Set when this session answers a review: the findings to fix or dispute, on the goal's existing branch. */
  fix?: { round: number; findings: ReviewFinding[] };
  /** The acceptance criteria the change is held to, for a session that builds it or answers a review. */
  criteria?: string[];
  /** A new set of tests for a dependency bump that a person chose to do without, for a session that changes the code. */
  waivedTests?: string;
  /** Set when the agent may park a question for a person: how often, and how long the session waits for an answer. */
  questions?: { max: number; waitMinutes: number };
  /** Auto-fix: before anything else the runner puts the branch on top of `defaultBranch`. With `only`, no agent is asked unless that stops on a conflict. */
  rebase?: { only: boolean };
  /** Set when this session is the readiness check: it reads the task and the code and reports a plan or questions; it changes nothing. */
  /** With `draft`, the session drafts a work item from a request instead of planning a task (see draft.ts). */
  plan?: { round: number; history: ChatTurn[]; openspec?: boolean; draft?: boolean };
  /** Set when a plan was accepted: what the session builds, in the planner's words, and what a person answered on the way. */
  planned?: { text: string; history: ChatTurn[]; /** The acceptance criteria the plan settled on, for a session that writes its tests first. */ criteria?: string[] };
  /** Set when the goal is built from an OpenSpec change. */
  openspec?: SessionOpenSpec;
  /** Set when `dotnet format` runs on what the session changed. */
  dotnetFormat?: DotnetFormat;
  /** Set when the session can ask for SonarQube's findings on its pull request, with `factory-sonar`. */
  sonarqube?: true;
  /** Set when the session stays open for a person: how long it waits for a message, and how long it may last in all. */
  interactive?: { idleMinutes: number; maxMinutes: number };
  /** Set when a build session writes a failing test for each acceptance criterion before it changes the code (sessions.testsFirst). */
  testsFirst?: boolean;
  /** Set for an interactive session when the factory learns from conversations: afterwards a session that only reads says what the factory was missing, on this model when one is named (retro.ts). */
  retro?: { model?: string };
  /** Set when this session is the reviewer. It reads the change and reports a verdict; it changes nothing. */
  review?: ReviewAssignment;
}

/** What a review session is given. Nothing of the author's conversation is in it, only what the author claimed at the end. */
export interface ReviewAssignment {
  /** This round's number, from 1. */
  round: number;
  rule: string;
  /** The findings still open from earlier rounds, with what the author answered. */
  findings: ReviewFinding[];
  /** The author's own summary of the change: a claim to check, not evidence. */
  authorSummary: string;
  maxRounds: number;
  significantLines: number;
  significantFiles: number;
  /** The longest one reviewer may take. */
  minutes: number;
  /** Why this change gets a second reviewer whatever its size and effect. */
  second?: string;
  /** Set when the design of the change is looked at too: the plan a person accepted. For the design reviewer only, never for the others. */
  design?: DesignAssignment;
  /** What done means for this task, one statement each: the reviewer says of each whether the change meets it. */
  criteria?: string[];
  /** A new set of tests a person chose to do without: that it is missing is no gap. Put there by the API only. */
  waivedTests?: string;
  /** The commit the round before looked at. */
  since?: string;
  /** Missing tests that are already listed for a person, so that a later round does not list them again. */
  minorGaps?: string[];
}

/** One turn of the conversation on a goal, as the next session reads it. */
export interface ChatTurn {
  role: "person" | "agent";
  text: string;
}

export interface FollowUp {
  /** What the person wrote. */
  message: string;
  /** The conversation so far, oldest first, without the original task. */
  history: ChatTurn[];
  /** Whether the goal's branch already exists, so the session continues on it. */
  branchExists: boolean;
}

export interface RepoCommands {
  build?: string;
  test?: string;
  lint?: string;
}

export interface SessionResult {
  outcome: "pushed" | "no_changes" | "failed";
  summary: string;
  /** From a session that answered a review: what it says about each finding. */
  answers?: Array<{ id: string } & Omit<FindingAnswer, "round">>;
  /** The acceptance criteria the author says it could not fully meet. A person decides about them before a review. */
  unmet?: Unmet[];
}

/** How `dotnet format` runs on what a session changed (repos[].dotnetFormat). */
export interface DotnetFormat {
  /**
   * The .editorconfig to format by, when it is not the one in the
   * repository's root: a path in the repository itself, or, with `repo`, in
   * a repository alongside (its `path`). It is put in the root for the run
   * and taken away again; it is never committed.
   */
  editorconfig?: { repo?: string; path: string };
  /** The solution or project to format, from the repository's root. Absent: the one `dotnet format` finds there. */
  project?: string;
  /** Only whitespace (`dotnet format whitespace --folder`): needs no project and no restore. */
  whitespaceOnly: boolean;
}

/** An interactive session's side of the conversation with a person, kept on the goal while it runs. */
export interface GoalChat {
  /** The session has finished a turn and waits for the next message. */
  waiting: boolean;
  /** Since when it waits, or works. */
  since: string;
  /** While it waits: when it ends by itself without a message (about; the session keeps its own clock). */
  until?: string;
  /** Messages the person sent that the session has not taken yet, oldest first. */
  inbox: string[];
  /** The person asked for the running turn to be stopped. */
  stop?: boolean;
  /** The person is done: the session delivers what it has and ends. */
  finish?: boolean;
}

/** What an interactive session is told when it asks: the next message, or that it should stop its turn or finish. */
export interface ChatTake {
  message?: string;
  stop?: boolean;
  finish?: boolean;
}

/** What the API tells the broker about a goal when a session asks for its assignment. */
export type GoalForSession = Pick<Goal, "id" | "title" | "description" | "repoId" | "branch" | "startBranch" | "sameBranch" | "targetBranch" | "prUrl" | "prId" | "workItemId" | "parentWorkItemId" | "model" | "interactive"> & {
  followUp?: FollowUp;
  /** The number of the session that is running for the goal now, when one is. A token for another session is refused. */
  session?: number;
  /** Review is on for this goal's repository. */
  reviewed?: boolean;
  fix?: Assignment["fix"];
  /** The acceptance criteria, for a session that changes the code. */
  criteria?: string[];
  /** New tests a person chose to do without, for a session that changes the code. */
  waivedTests?: string;
  /** Auto-fix: this session starts with the runner's rebase (see Assignment.rebase). */
  rebase?: Assignment["rebase"];
  /** This session is the readiness check. */
  plan?: Assignment["plan"];
  /** The accepted plan, for the session that builds it. */
  planned?: Assignment["planned"];
  /** The goal's OpenSpec change, for a session that builds it. */
  openspec?: SessionOpenSpec;
  /** This session is the reviewer: the round, the open findings and the author's summary. */
  review?: Pick<ReviewAssignment, "round" | "findings" | "authorSummary" | "second" | "design" | "criteria" | "since" | "minorGaps" | "waivedTests">;
};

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
  /** What the subscription had left when a session last reported it. Kept here so it is still known after a restart. */
  budget?: Budget;
}

/** What the board shows about the factory as a whole. */
export interface FactoryStatus extends FactoryState {
  running: number;
  maxConcurrent: number;
  openPullRequests: number;
  maxOpenPullRequests: number;
  /** Why queued goals are not starting, when they are not. */
  held?: string;
  /** Follow-up sessions across all goals: replies a person had to give. A dark factory drives this to zero. */
  followUps: number;
  maxFollowUps: number;
  /** The subscription's budget, once a session has reported one since the API started. */
  budget?: Budget;
}

/** What a person set on the board (the Settings view) in place of factory.yaml's value. */
export interface Settings {
  /** How a goal's branch is named; absent: sessions.branchName from factory.yaml. */
  branchName?: string;
  /** Suggested instructions a person put aside (their keys), so that they are not offered again. */
  dismissedSuggestions?: string[];
}

/** An instruction a person saved from the board; every later session in the repository gets it. */
export interface SavedInstruction {
  id: string;
  repoId: string;
  text: string;
  /** The goal whose reply it came from. */
  goalId?: string;
  createdAt: string;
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
  /** The parent work item, for a task under a PBI or Bug. */
  parentId?: number;
  /**
   * True when the ticket matched the query (assigned to you). False for what
   * is fetched only to show it in context: the parent of a task of yours, and
   * the other tasks of an item of yours.
   */
  matched: boolean;
  /** Whether its state counts as finished (Done, Closed, Removed, Resolved). */
  done: boolean;
  /**
   * What the item's own fields say about building from it (readiness.ts), for
   * the items the query matched and their parents: the level, how many
   * acceptance criteria it states, and what it has and lacks.
   */
  readiness?: { level: ReadinessLevel; criteria: number; notes: string[] };
}

/** One work item with its long fields, for the board's detail view. The HTML fields come from Azure DevOps as they are; the board cleans them before showing them. */
export interface TicketDetail extends Ticket {
  descriptionHtml?: string;
  acceptanceCriteriaHtml?: string;
  reproStepsHtml?: string;
  priority?: number;
  effort?: number;
  createdBy?: string;
  createdAt?: string;
  comments: Array<{ author: string; at: string; html: string }>;
}

export interface TicketList {
  tickets: Ticket[];
  /** When the list was last fetched; undefined before the first fetch. */
  fetchedAt?: string;
  /** Why the last fetch failed, if it did. The list is then the previous one. */
  error?: string;
}

/** Which repositories a skill or MCP server applies to. */
export type RepoScope = "all" | string[];

/** A skill managed on the board: a SKILL.md the agent can load when it fits the task. */
export interface Skill {
  id: string;
  /** Lowercase letters, digits and dashes; the skill's name in the session. */
  name: string;
  /** When to use it. The agent sees this to decide whether to load the skill. */
  description: string;
  /** The instructions (Markdown), without frontmatter. */
  body: string;
  enabled: boolean;
  repos: RepoScope;
  createdAt: string;
  updatedAt: string;
}

/**
 * An MCP server managed on the board. A remote one is reached through the
 * broker, which adds its headers (which may hold secrets) on the way; a local
 * one runs as a command inside the session pod and gets no secrets.
 */
export interface McpServer {
  id: string;
  /** Lowercase letters, digits and dashes; its tools appear as <name>-<tool>. */
  name: string;
  transport: "http" | "stdio";
  /** http: the server's address. */
  url?: string;
  /** http: how the server knows who is calling. Absent on older records: headers when there are any, else none. */
  auth?: McpAuth;
  /** http: headers the broker adds, such as Authorization. Kept on the control side; never sent to the board or a session. */
  headers?: Record<string, string>;
  /** http with OAuth: the sign-in setup and its tokens. Kept by the API only; the broker gets a ready header. */
  oauth?: McpOAuth;
  /** stdio: the command and its arguments, run in the session pod. */
  command?: string;
  args?: string[];
  /** stdio: environment for the command. Visible to the agent, so never a secret. */
  env?: Record<string, string>;
  /** The tools sessions may use; empty or absent means all. */
  tools?: string[];
  enabled: boolean;
  repos: RepoScope;
  createdAt: string;
  updatedAt: string;
}

/** How a remote MCP server is told who is calling: nothing, stored headers (an API key), or an OAuth sign-in. */
export type McpAuth = "none" | "headers" | "oauth";

/**
 * A remote MCP server's OAuth setup and tokens. All of it stays in the API:
 * the board sees McpOAuthView, the broker gets an Authorization header, and
 * a session pod gets neither.
 */
export interface McpOAuth {
  /** The authorization server, from the MCP server's own metadata. */
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** Where the factory can register itself as a client, when the server allows that. */
  registrationEndpoint?: string;
  /** The MCP server's address, named in every token request so the token is for it alone. */
  resource: string;
  scopes?: string[];
  clientId?: string;
  clientSecret?: string;
  /** True when the factory registered the client itself, for redirectUri. */
  registered?: boolean;
  redirectUri?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  signedInAt?: string;
  /** A sign-in a person has started and not finished. */
  pending?: { state: string; verifier: string; redirectUri: string; startedAt: string };
  /** Why the sign-in ended, in words for the board. */
  problem?: string;
}

/** What the board sees of an OAuth setup: no tokens, no secret. */
export interface McpOAuthView {
  /** The host a person signs in at. */
  issuer: string;
  status: "signed_in" | "needed";
  signedInAt?: string;
  problem?: string;
  scopes?: string[];
  /** A client ID a person filled in; one the factory registered itself is not shown. */
  clientId?: string;
  hasClientSecret: boolean;
}

/** An MCP server as the board sees it: header names, never their values, and no tokens. */
export type McpServerView = Omit<McpServer, "headers" | "oauth" | "auth"> & { headerNames: string[]; auth: McpAuth; oauth?: McpOAuthView };

/** What a session gets from the board's catalog. */
export interface SessionCatalog {
  skills: Array<Pick<Skill, "name" | "description" | "body">>;
  mcpServers: SessionMcpServer[];
}

/** An MCP server as a session gets it. A remote one is a path on the broker, not the server's own address. */
export type SessionMcpServer =
  | { name: string; transport: "http"; brokerPath: string; tools?: string[] }
  | { name: string; transport: "stdio"; command: string; args: string[]; env: Record<string, string>; tools?: string[] };
