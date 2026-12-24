import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "@cf/shared";
import { childrenQuery, getTicket, isCurrent, iterationDates, listTickets, today, wiql } from "../../../apps/broker/src/tickets.ts";

const config = parseConfig(`
azureDevOps:
  organization: https://dev.azure.com/contoso
  tickets: { timeZone: Europe/Amsterdam }
  repos: [{ id: orders-api, project: Source A, repository: orders-api }]
`);

const tree = {
  name: "Orders", path: "\\Orders\\Iteration",
  children: [
    { name: "Sprint 41", path: "\\Orders\\Iteration\\Sprint 41", attributes: { startDate: "2026-12-01T00:00:00Z", finishDate: "2026-12-14T00:00:00Z" } },
    {
      name: "Release 2", path: "\\Orders\\Iteration\\Release 2",
      children: [{ name: "Sprint 42", path: "\\Orders\\Iteration\\Release 2\\Sprint 42", attributes: { startDate: "2026-12-15T00:00:00Z", finishDate: "2026-12-28T00:00:00Z" } }],
    },
  ],
};

test("tickets: iteration paths match what work items carry, and undated iterations are left out", () => {
  const map = iterationDates(tree);
  assert.deepEqual([...map.keys()], ["orders\\sprint 41", "orders\\release 2\\sprint 42"]);
  assert.equal(map.get("orders\\release 2\\sprint 42")?.name, "Sprint 42");
});

test("tickets: the current sprint includes its first and last day, in the configured time zone", () => {
  const sprint = { name: "Sprint 42", start: "2026-12-15T00:00:00Z", finish: "2026-12-28T00:00:00Z" };
  assert.equal(isCurrent(sprint, "2026-12-15"), true);
  assert.equal(isCurrent(sprint, "2026-12-28"), true);
  assert.equal(isCurrent(sprint, "2026-12-29"), false);
  assert.equal(isCurrent(sprint, "2026-12-14"), false);
  // 23:30 UTC on the 14th is already the 15th in Amsterdam.
  assert.equal(today("Europe/Amsterdam", new Date("2026-12-14T23:30:00Z")), "2026-12-15");
  assert.equal(today("UTC", new Date("2026-12-14T23:30:00Z")), "2026-12-14");
});

test("tickets: the configured WHERE clause becomes a WIQL statement", () => {
  assert.equal(wiql("[System.AssignedTo] = @Me"), "SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = @Me ORDER BY [System.ChangedDate] DESC");
});

test("tickets: one query across the organization, fields in batches, sprint dates per project", async () => {
  const calls: Array<{ url: string; body?: unknown }> = [];
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    assert.match(String((init?.headers as Record<string, string>).authorization), /^Basic /);
    if (url.includes("/_apis/wit/wiql")) return reply({ workItems: [{ id: 7 }, { id: 3 }, { id: 9 }] });
    if (url.includes("/_apis/wit/workitemsbatch")) {
      return reply({
        value: [
          { id: 3, fields: { "System.Title": "Fix login", "System.WorkItemType": "Bug", "System.State": "Active", "System.TeamProject": "Portal", "System.IterationPath": "Portal", "System.Tags": "" } },
          { id: 7, fields: { "System.Title": "Export CSV", "System.WorkItemType": "Product Backlog Item", "System.State": "Committed", "System.TeamProject": "Orders", "System.IterationPath": "Orders\\Release 2\\Sprint 42", "System.Tags": "factory:ready; ui", "System.AssignedTo": { displayName: "Ada" } } },
          { id: 9, fields: { "System.Title": "Old one", "System.WorkItemType": "Bug", "System.State": "New", "System.TeamProject": "Orders", "System.IterationPath": "Orders\\Sprint 41" } },
        ],
      });
    }
    if (url.includes("/Orders/_apis/wit/classificationnodes/Iterations")) return reply(tree);
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const tickets = await listTickets(config, "pat", fakeFetch, new Date("2026-12-21T10:00:00Z"));
  assert.match(calls[0]!.url, /^https:\/\/dev\.azure\.com\/contoso\/_apis\/wit\/wiql\?/, "the query is not tied to a project");
  assert.match((calls[0]!.body as { query: string }).query, /@Me/);
  assert.deepEqual(tickets.map((t) => t.id), [7, 3, 9], "in the query's order");
  const [csv, login, old] = tickets;
  assert.deepEqual(csv!.sprint, { name: "Sprint 42", start: "2026-12-15T00:00:00Z", finish: "2026-12-28T00:00:00Z", current: true });
  assert.deepEqual(csv!.tags, ["factory:ready", "ui"]);
  assert.equal(csv!.assignedTo, "Ada");
  assert.equal(csv!.url, "https://dev.azure.com/contoso/Orders/_workitems/edit/7");
  assert.equal(login!.sprint, undefined, "a project whose iterations cannot be read still lists its tickets");
  assert.equal(old!.sprint?.current, false);
  // What each item says about building from it comes with the list, from its own fields.
  assert.ok((calls[1]!.body as { fields: string[] }).fields.includes("Microsoft.VSTS.Common.AcceptanceCriteria"));
  assert.deepEqual(login!.readiness, { level: "vague", criteria: 0, notes: ["no description", "no steps to reproduce"] });
});

test("tickets: one work item with its long fields and comments; comments are optional", async () => {
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  let commentsFail = false;
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/_apis/wit/workitems/7?")) {
      return reply({ id: 7, fields: {
        "System.Title": "Export CSV", "System.WorkItemType": "Product Backlog Item", "System.State": "Committed", "System.TeamProject": "Orders",
        "System.IterationPath": "Orders\\Release 2\\Sprint 42", "System.Description": "<p>As a user</p>", "Microsoft.VSTS.Common.AcceptanceCriteria": "<ol><li>A button</li></ol>",
        "Microsoft.VSTS.Common.Priority": 2, "Microsoft.VSTS.Scheduling.Effort": 5, "System.CreatedBy": { displayName: "Ada" }, "System.CreatedDate": "2026-12-10T09:00:00Z",
      } });
    }
    if (url.includes("/_apis/wit/workitems/8?")) return reply({ message: "TF401232: Work item 8 does not exist" }, 404);
    if (url.includes("/Orders/_apis/wit/workItems/7/comments")) {
      return commentsFail ? reply({}, 500) : reply({ comments: [{ text: "<div>Archived too?</div>", createdBy: { displayName: "Bo" }, createdDate: "2026-12-20T10:00:00Z" }, { text: "gone", isDeleted: true }] });
    }
    if (url.includes("/Orders/_apis/wit/classificationnodes/Iterations")) return reply(tree);
    return reply({}, 404);
  }) as typeof fetch;

  const detail = await getTicket(config, "pat", 7, fakeFetch, new Date("2026-12-21T10:00:00Z"));
  assert.equal(detail.descriptionHtml, "<p>As a user</p>");
  assert.equal(detail.acceptanceCriteriaHtml, "<ol><li>A button</li></ol>");
  assert.equal(detail.reproStepsHtml, undefined);
  assert.deepEqual([detail.priority, detail.effort, detail.createdBy], [2, 5, "Ada"]);
  assert.equal(detail.sprint?.current, true);
  assert.deepEqual(detail.comments, [{ author: "Bo", at: "2026-12-20T10:00:00Z", html: "<div>Archived too?</div>" }], "deleted comments are left out");

  commentsFail = true;
  assert.deepEqual((await getTicket(config, "pat", 7, fakeFetch)).comments, []);
  await assert.rejects(getTicket(config, "pat", 8, fakeFetch), /answered 404/);
});

test("tickets: parents of my tasks and the other tasks of my items come along as context", async () => {
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fields = (title: string, extra: Record<string, unknown> = {}) => ({ "System.Title": title, "System.TeamProject": "Orders", "System.IterationPath": "Orders", "System.State": "Active", ...extra });
  const all: Record<number, Record<string, unknown>> = {
    1: fields("My PBI", { "System.WorkItemType": "Product Backlog Item" }),
    2: fields("My task", { "System.WorkItemType": "Task", "System.Parent": 9 }),
    3: fields("Their task", { "System.WorkItemType": "Task", "System.Parent": 1, "System.State": "Done" }),
    9: fields("Their PBI", { "System.WorkItemType": "Product Backlog Item" }),
  };
  const queries: string[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as { query?: string; ids?: number[] } : {};
    if (url.includes("/_apis/wit/wiql")) {
      queries.push(body.query ?? "");
      if (/WorkItemLinks/.test(body.query ?? "")) return reply({ workItemRelations: [{ source: null, target: { id: 1 } }, { source: { id: 1 }, target: { id: 3 } }, { source: { id: 9 }, target: { id: 2 } }] });
      return reply({ workItems: [{ id: 1 }, { id: 2 }] });
    }
    if (url.includes("/workitemsbatch")) return reply({ value: (body.ids ?? []).map((id) => ({ id, fields: all[id] })) });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const tickets = await listTickets(config, "pat", fakeFetch);
  assert.deepEqual(tickets.map((t) => [t.id, t.matched, t.parentId ?? null, t.done]), [[1, true, null, false], [2, true, 9, false], [3, false, 1, true], [9, false, null, false]]);
  assert.equal(queries[1], childrenQuery([1, 2, 9]), "children of everything fetched, one level down");
});
