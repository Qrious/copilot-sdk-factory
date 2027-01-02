import type { Metrics } from "@cf/shared/metrics";
import type { McpServerView, Skill } from "@cf/shared/types";
import type { Learning } from "@cf/shared/learning";
import type { FactoryStatus, Goal, SavedInstruction, SessionEvent, TicketDetail, TicketList } from "@cf/shared/types";

export interface FactoryInfo {
  /** Empty for a factory on GitHub alone. */
  organization: string;
  /** Whether the factory has work items at all (an azureDevOps section in factory.yaml). */
  workItems: boolean;
  /** Where GitHub is, when any repository is there. */
  github?: { url: string };
  /** `project` is the Azure DevOps project, or on GitHub the owner. */
  repos: Array<{ id: string; host: "azure-devops" | "github"; project: string; repository: string; defaultBranch: string; baseBranch?: string; review: boolean; plan: boolean; openspec: boolean }>;
  /** Which goals from a work item get the readiness check first where it is off for the repository (plan.workItems). */
  plan: { workItems: "off" | "unready" | "always" };
  /** The review of a change by a separate session (review in factory.yaml). */
  review: { maxRounds: number; significantLines: number; significantFiles: number; model?: string; comment: boolean; publish: boolean };
  feeds: Array<{ project?: string; name: string }>;
  /** What sessions run with unless a task picks another, and what the picker offers (sessions.model and sessions.models). */
  models: { default: string; offered: string[] };
  /** How goals' branches are named: the pattern in use, factory.yaml's, and the placeholders a pattern may hold. */
  branchName: { pattern: string; default: string; placeholders: Array<{ name: string; meaning: string }> };
  /** `create`: drafting work items is on, and where they go. */
  /** `ask`: you may send what the readiness check left open to a goal's work item (tickets.writeBack.questions). */
  tickets: { query: string; timeZone: string; startTasks: boolean; taskTypes: string[]; create?: { project: string; type: string }; ask?: boolean };
  status: FactoryStatus;
}

export type Change = { kind: "goal"; goal: Goal } | { kind: "event"; event: SessionEvent } | { kind: "factory"; status: FactoryStatus };

const post = <T,>(path: string, body: unknown = {}) =>
  call<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** The kill switch. With `stopRunning`, running sessions are stopped too. */
export const pauseFactory = async (stopRunning: boolean) => (await post<{ status: FactoryStatus }>("/api/factory/pause", { stopRunning })).status;
export const resumeFactory = async () => (await post<{ status: FactoryStatus }>("/api/factory/resume")).status;
export const setBranchName = async (branchName: string) => (await post<{ branchName: FactoryInfo["branchName"] }>("/api/factory/branch-name", { branchName })).branchName;
/** Takes one thing off Needs you, with your reason; `key` names it (needs.ts). And puts it back. */
export const dismissNeed = async (id: string, key: string, reason: string) => (await post<{ goal: Goal }>(`/api/goals/${id}/needs/dismiss`, { key, reason })).goal;
export const restoreNeed = async (id: string) => (await post<{ goal: Goal }>(`/api/goals/${id}/needs/restore`)).goal;
export const removeGoal = async (id: string) => (await post<{ goal: Goal }>(`/api/goals/${id}/remove`)).goal;
export const stopGoal = async (id: string) => (await post<{ goal: Goal }>(`/api/goals/${id}/stop`)).goal;

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? `The factory answered ${response.status}`);
  return body as T;
}

export const getFactory = () => call<FactoryInfo>("/api/factory");
export const getGoals = async () => (await call<{ goals: Goal[] }>("/api/goals")).goals;
export const getGoal = (id: string) => call<{ goal: Goal; events: SessionEvent[] }>(`/api/goals/${id}`);

export interface NewTask {
  title: string;
  description: string;
  repoId: string;
  /** False to start it without an OpenSpec change, where the repository asks for one. */
  openspec?: boolean;
  model?: string;
  startBranch?: string;
  sameBranch?: boolean;
  createFrom?: string;
  branchName?: string;
  targetBranch?: string;
  autoFix?: boolean;
  /** false: no AI review of this task by itself. Left out: as the repository has it. */
  review?: boolean;
  interactive?: boolean;
}

export const createTask = async (task: NewTask) =>
  (await call<{ goal: Goal }>("/api/goals", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(task) })).goal;

/** Live changes. The browser reconnects on its own; `onState` says whether the stream is up. */
export function subscribe(onChange: (change: Change) => void, onState: (live: boolean) => void): () => void {
  const source = new EventSource("/api/stream");
  source.onopen = () => onState(true);
  source.onerror = () => onState(false);
  source.onmessage = (message) => onChange(JSON.parse(message.data as string) as Change);
  return () => source.close();
}

export const getTickets = () => call<TicketList>("/api/tickets");
export const refreshTickets = () => post<TicketList>("/api/tickets/refresh");
export const getTicket = async (id: number) => (await call<{ ticket: TicketDetail }>(`/api/tickets/${id}`)).ticket;

/** What the factory can learn from your corrections. */
export const getLearning = () => call<Learning>("/api/learning");
export const dismissSuggestion = (key: string) => post<{ ok: true }>("/api/learning/dismiss", { key });
export const saveInstruction = (repoId: string, text: string) => post<{ instruction: SavedInstruction }>("/api/instructions", { repoId, text });

/** A goal that reached its budget: allow it one more, or leave it as it is. */
export const decideBudget = async (id: string, allow: boolean) => (await post<{ goal: Goal }>(`/api/goals/${id}/budget`, { allow })).goal;

/** Build a waiting plan as it stands. */
export const createDraft = async (body: { repoId: string; request: string; model?: string }) => (await post<{ goal: Goal }>("/api/drafts", body)).goal;
export const approveDraft = async (id: string, body: { item: { title: string; description: string; acceptanceCriteria: string[]; outOfScope: string[] }; start: boolean }) =>
  (await post<{ goal: Goal }>(`/api/goals/${id}/draft/approve`, body)).goal;
/** Accepts the criteria the author could not fully meet, as the change has them. */
export const acceptUnmet = async (id: string) => (await post<{ goal: Goal }>(`/api/goals/${id}/criteria/accept`, {})).goal;
/** Builds a waiting plan; `newTests` is the choice where it asks about a large new set of tests. */
export const acceptPlan = async (id: string, newTests?: boolean) => (await post<{ goal: Goal }>(`/api/goals/${id}/plan/accept`, newTests === undefined ? {} : { newTests })).goal;
/** Corrects what kind of task a waiting plan is for. */
export const setPlanKind = async (id: string, kind: { scope: string; dependency: string; contract: boolean; data: boolean }) => (await post<{ goal: Goal }>(`/api/goals/${id}/plan/kind`, kind)).goal;
/** Sends your text to the goal's work item as a comment, and has the item read again once somebody answered there. */
export const askOnWorkItem = async (id: string, text: string) => (await post<{ goal: Goal }>(`/api/goals/${id}/work-item/ask`, { text })).goal;
export const rereadWorkItem = async (id: string) => (await post<{ goal: Goal }>(`/api/goals/${id}/work-item/reread`, {})).goal;

/** The comments waiting from a goal's pull request: send them to the author's next session, or put them aside. */
export const reviewPullRequest = async (body: { repoId: string; pullRequest: string; model?: string }) => (await post<{ goal: Goal }>("/api/reviews", body)).goal;
export const publishReview = async (id: string, body: { findings: string[] } | { nothing: true }) => (await post<{ goal: Goal }>(`/api/goals/${id}/review/publish`, body)).goal;
/** Stops the turn an interactive session is in, or finishes the chat: the session then delivers its work and ends. */
export const chatControl = async (id: string, action: "stop" | "finish") => (await post<{ goal: Goal }>(`/api/goals/${id}/chat`, { action })).goal;
/** Opens a conversation on a goal that ran by itself, with why you step in and, if you like, a first message. */
export const openChat = async (id: string, body: { reason: string; text?: string; model?: string }) => (await post<{ goal: Goal }>(`/api/goals/${id}/chat/open`, body)).goal;
export const setAutoFix = async (id: string, on: boolean) => (await post<{ goal: Goal }>(`/api/goals/${id}/auto-fix`, { on })).goal;
export const requestReview = async (id: string) => (await post<{ goal: Goal }>(`/api/goals/${id}/review`, {})).goal;
export const sendFeedback = async (id: string, dismiss = false) => (await post<{ goal: Goal }>(`/api/goals/${id}/feedback`, dismiss ? { dismiss: true } : {})).goal;

/** A reply to a goal whose session has ended; it starts a follow-up session. */
export const replyToGoal = async (id: string, text: string, saveAsInstruction?: string, model?: string) =>
  (await post<{ goal: Goal }>(`/api/goals/${id}/reply`, { text, ...(saveAsInstruction ? { saveAsInstruction } : {}), ...(model ? { model } : {}) })).goal;

export const getInstructions = async () => (await call<{ instructions: SavedInstruction[] }>("/api/instructions")).instructions;
export const deleteInstruction = (id: string) => post<{ ok: true }>(`/api/instructions/${id}/delete`);

export const getMetrics = (weeks: number) => call<Metrics>(`/api/metrics?weeks=${weeks}`);

/** Starts a goal from a work item (a backlog item, or a task when tickets.startTasks allows it). */
export const startTicket = async (id: number, body: { repoId: string; openspec?: boolean; note?: string; model?: string; startBranch?: string; sameBranch?: boolean; createFrom?: string; branchName?: string; targetBranch?: string; autoFix?: boolean; review?: boolean; interactive?: boolean }) =>
  (await post<{ goal: Goal }>(`/api/tickets/${id}/start`, body)).goal;

// Skills and MCP servers, managed on the board. Saving with an id updates that one.
export const getSkills = async () => (await call<{ skills: Skill[] }>("/api/skills")).skills;
export const saveSkill = async (input: Record<string, unknown>, id?: string) => (await post<{ skill: Skill }>(id ? `/api/skills/${id}` : "/api/skills", input)).skill;
export const deleteSkill = (id: string) => post<{ ok: true }>(`/api/skills/${id}/delete`);
export const getMcpServers = async () => (await call<{ servers: McpServerView[] }>("/api/mcp-servers")).servers;
export const saveMcpServer = async (input: Record<string, unknown>, id?: string) => (await post<{ server: McpServerView }>(id ? `/api/mcp-servers/${id}` : "/api/mcp-servers", input)).server;
export const deleteMcpServer = (id: string) => post<{ ok: true }>(`/api/mcp-servers/${id}/delete`);

// OAuth sign-in for a remote MCP server. The tokens stay in the factory; the board only learns whether it is signed in.
export const probeMcpServer = (url: string) => post<{ oauth: boolean; issuer?: string; reason?: string }>("/api/mcp-servers/probe", { url });
export const startMcpSignIn = async (id: string) => (await post<{ url: string }>(`/api/mcp-servers/${id}/oauth/start`)).url;
export const signOutMcpServer = async (id: string) => (await post<{ server: McpServerView }>(`/api/mcp-servers/${id}/oauth/signout`)).server;
