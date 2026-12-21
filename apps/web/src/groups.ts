import type { Ticket } from "@cf/shared/types";

/** A backlog item (PBI, Bug, ...) with its tasks, as the Plan column shows it. */
export interface TicketGroup {
  item: Ticket;
  tasks: Ticket[];
  /** Tasks assigned to you. */
  mine: number;
  done: number;
}

/**
 * Groups tasks under their parent item. A group shows when the item is yours
 * or at least one of its tasks is; an item that is not yours is there only as
 * context for your tasks. Other people's tasks are kept for the progress
 * count. With `sprintOnly`, a group shows when the item, or one of your tasks
 * in it, is in the current sprint.
 */
export function ticketGroups(tickets: Ticket[], sprintOnly: boolean): TicketGroup[] {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const tasksOf = new Map<number, Ticket[]>();
  for (const t of tickets) {
    if (t.parentId !== undefined && byId.has(t.parentId)) tasksOf.set(t.parentId, [...(tasksOf.get(t.parentId) ?? []), t]);
  }
  const groups: TicketGroup[] = [];
  for (const t of tickets) {
    // Only items without a known parent head a group.
    if (t.parentId !== undefined && byId.has(t.parentId)) continue;
    const tasks = (tasksOf.get(t.id) ?? []).sort((a, b) => Number(b.matched) - Number(a.matched) || Number(a.done) - Number(b.done) || a.id - b.id);
    const mine = tasks.filter((task) => task.matched).length;
    if (!t.matched && mine === 0) continue;
    if (sprintOnly && !t.sprint?.current && !tasks.some((task) => task.matched && task.sprint?.current)) continue;
    groups.push({ item: t, tasks, mine, done: tasks.filter((task) => task.done).length });
  }
  // Groups in the order of the first ticket of yours in them (the query's order).
  const firstMine = (g: TicketGroup) => tickets.findIndex((t) => t.matched && (t.id === g.item.id || t.parentId === g.item.id));
  return groups.sort((a, b) => firstMine(a) - firstMine(b));
}
