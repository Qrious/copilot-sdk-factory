/**
 * What kind of task a goal is: how far it reaches in the code, and whether it
 * moves a dependency. The planner says it with its plan and a person may
 * correct it; which kinds wait for a person is decided here. All pure.
 */

export const TASK_SCOPES = ["single", "multiple", "architecture"] as const;
export const TASK_DEPENDENCIES = ["none", "bump", "breaking"] as const;
export type TaskScope = (typeof TASK_SCOPES)[number];
export type TaskDependency = (typeof TASK_DEPENDENCIES)[number];

export interface TaskKind {
  /** One component, several, or the way they fit together. */
  scope: TaskScope;
  /** No dependency moves, one moves and the code stays as it is, or one moves and the code has to follow. */
  dependency: TaskDependency;
  /** Whether something another system or team relies on changes: a public API, a message, a file format. */
  contract: boolean;
  /** Whether the database changes: its schema, or the data in it. */
  data: boolean;
  /** Why, in the planner's words; empty when a person set it. */
  reason: string;
  /** Who said so. What a person set stays, whatever a later check answers. */
  by: "planner" | "person";
}

export const SCOPE_LABEL: Record<TaskScope, string> = { single: "Single component", multiple: "Multiple components", architecture: "Architecture" };
export const DEPENDENCY_LABEL: Record<TaskDependency, string> = { none: "No dependency change", bump: "Dependency bump", breaking: "Dependency bump with breaking changes" };

/** Reads a kind as a planner or the board sent it; undefined when it is not one. */
export function readKind(value: unknown, by: TaskKind["by"]): TaskKind | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { scope, dependency, contract, data, reason } = value as Record<string, unknown>;
  if (!TASK_SCOPES.includes(scope as TaskScope) || !TASK_DEPENDENCIES.includes(dependency as TaskDependency)) return undefined;
  if (typeof contract !== "boolean" || typeof data !== "boolean") return undefined;
  return { scope: scope as TaskScope, dependency: dependency as TaskDependency, contract, data, reason: by === "planner" && typeof reason === "string" ? reason.trim().slice(0, 500) : "", by };
}

/** Why a plan of this kind is never built before a person accepted it, whatever plan.gate says; undefined when it may be. A kind nobody stated waits too. */
export function kindWaits(kind: TaskKind | undefined): string | undefined {
  if (!kind) return "the planner did not say what kind of task it is";
  if (kind.scope === "architecture") return "it changes the architecture";
  if (kind.dependency === "breaking") return "it moves a dependency with breaking changes";
  if (kind.contract) return "it changes a contract others rely on";
  return undefined;
}

/** Why a change of this kind gets a second reviewer however small it is and whatever the first one says; undefined when size and effect decide. */
export function kindSecond(kind: TaskKind | undefined): string | undefined {
  if (kind?.scope === "architecture") return "it changes the architecture";
  if (kind?.dependency === "breaking") return "it moves a dependency with breaking changes";
  return undefined;
}

/** A kind in one line. */
export function kindText(kind: TaskKind): string {
  return [
    SCOPE_LABEL[kind.scope],
    ...(kind.dependency === "none" ? [] : [DEPENDENCY_LABEL[kind.dependency]]),
    ...(kind.contract ? ["Contract change"] : []),
    ...(kind.data ? ["Database change"] : []),
  ].join(", ");
}

/** The shape a planner is asked to give it in. */
export const KIND_SHAPE = {
  scope: "single, multiple or architecture",
  dependency: "none, bump or breaking",
  contract: false,
  data: false,
  reason: "one sentence: what in the code makes it this kind",
};
