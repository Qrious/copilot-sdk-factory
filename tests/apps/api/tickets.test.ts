import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket, TicketDetail } from "@cf/shared";
import { TicketBoard, type TicketSource } from "../../../apps/api/src/tickets.ts";

test("ticket board: keeps the last good list when a fetch fails, and shares a fetch in progress", async () => {
  let calls = 0;
  let fail = false;
  const source: TicketSource = {
    async get(): Promise<TicketDetail> {
      throw new Error("not used");
    },
    async list(): Promise<Ticket[]> {
      calls += 1;
      if (fail) throw new Error("Azure DevOps rejected the access token");
      return [{ id: calls, title: "T", type: "Bug", state: "New", project: "P", areaPath: "P", iterationPath: "P", tags: [], changedAt: "", url: "https://x", matched: true, done: false }];
    },
  };
  const board = new TicketBoard(source);
  assert.equal(board.get().fetchedAt, undefined);
  const [a, b] = await Promise.all([board.refresh(), board.refresh()]);
  assert.equal(calls, 1, "two refreshes at once make one fetch");
  assert.equal(a, b);
  assert.equal(board.get().tickets[0]?.id, 1);

  fail = true;
  const failed = await board.refresh();
  assert.equal(failed.tickets[0]?.id, 1, "the previous list stays");
  assert.match(failed.error ?? "", /rejected the access token/);

  fail = false;
  assert.equal((await board.refresh()).error, undefined, "a good fetch clears the error");
});
