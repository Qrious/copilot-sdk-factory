import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket } from "@cf/shared";
import { ticketGroups } from "../../../apps/web/src/groups.ts";

const current = { name: "S2", start: "", finish: "", current: true };
const old = { name: "S1", start: "", finish: "", current: false };
const t = (id: number, extra: Partial<Ticket> = {}): Ticket => ({
  id, title: `#${id}`, type: "Task", state: "To Do", project: "P", areaPath: "P", iterationPath: "P", tags: [], changedAt: "",
  url: "https://x", matched: true, done: false, ...extra,
});

test("groups: tasks under their item, context parents for your tasks, others' tasks counted", () => {
  const tickets = [
    t(1, { type: "Product Backlog Item", sprint: current }),
    t(2, { parentId: 1, sprint: current }),
    t(5, { parentId: 4, sprint: current }),
    t(6, { type: "Bug", sprint: old }),
    t(3, { parentId: 1, matched: false, done: true }),
    t(4, { type: "Product Backlog Item", matched: false, sprint: current }),
    t(7, { type: "Product Backlog Item", matched: false }),
    t(8, { parentId: 7, matched: false }),
  ];
  const all = ticketGroups(tickets, false);
  assert.deepEqual(all.map((g) => [g.item.id, g.tasks.map((x) => x.id), g.mine, g.done]), [
    [1, [2, 3], 1, 1],
    [4, [5], 1, 0],
    [6, [], 0, 0],
  ], "no group without anything of yours (7)");
  assert.deepEqual(ticketGroups(tickets, true).map((g) => g.item.id), [1, 4], "the bug is in an old sprint");
  const orphan = ticketGroups([t(9, { parentId: 99 })], false);
  assert.deepEqual(orphan.map((g) => g.item.id), [9], "a task whose parent could not be fetched stands on its own");
});
