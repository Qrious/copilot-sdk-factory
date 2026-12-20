import type { Goal, SessionEvent, Tier } from "@cf/shared/types";

export interface FactoryInfo {
  organization: string;
  maxConcurrent: number;
  repos: Array<{ id: string; project: string; repository: string; defaultTier: Tier }>;
}

export type Change = { kind: "goal"; goal: Goal } | { kind: "event"; event: SessionEvent };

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
  tier: Tier;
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
