import { readiness, type FactoryConfig, type ReadinessItem, type Ticket, type TicketDetail } from "@cf/shared";
import { basicAuthHeader } from "./ado.ts";

/**
 * The work items the board lists: one WIQL query across every project in the
 * organization (so tickets can live in any project), then their fields in
 * batches, then each project's iteration dates to tell which sprint is
 * current.
 *
 * "Current sprint" is decided by dates, not by a team: Azure DevOps ties
 * @CurrentIteration to a team, and the tickets may span projects and teams.
 * A ticket is in the current sprint when today falls between the start and
 * finish dates of its own iteration.
 */

const FIELDS = [
  "System.Id", "System.Title", "System.WorkItemType", "System.State", "System.TeamProject",
  "System.AreaPath", "System.IterationPath", "System.Tags", "System.AssignedTo", "System.ChangedDate", "System.Parent",
];
/** What says whether an item can be built from as it reads: asked for the matched items and their parents only, since these are long. */
const LONG_FIELDS = ["System.Description", "Microsoft.VSTS.Common.AcceptanceCriteria", "Microsoft.VSTS.TCM.ReproSteps"];
/** States that count as finished, for a parent's progress. */
const DONE_STATES = new Set(["done", "closed", "removed", "resolved", "completed"]);
const MAX_TICKETS = 500;
const BATCH = 200;

export interface IterationNode {
  name: string;
  path: string;
  attributes?: { startDate?: string; finishDate?: string };
  children?: IterationNode[];
}

export interface IterationDates {
  name: string;
  start: string;
  finish: string;
}

/**
 * Maps a project's iteration tree to the paths work items carry. A node's path
 * is "\Project\Iteration\Sprint 1"; the same iteration on a work item is
 * "Project\Sprint 1". Iterations without both dates are left out.
 */
export function iterationDates(root: IterationNode): Map<string, IterationDates> {
  const map = new Map<string, IterationDates>();
  const walk = (node: IterationNode): void => {
    const parts = node.path.replace(/^\\+/, "").split("\\");
    if (parts[1]?.toLowerCase() === "iteration") parts.splice(1, 1);
    const start = node.attributes?.startDate;
    const finish = node.attributes?.finishDate;
    if (start && finish) map.set(parts.join("\\").toLowerCase(), { name: node.name, start, finish });
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return map;
}

/** Today's date (YYYY-MM-DD) in the given time zone. */
export function today(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** Whether a day falls inside an iteration. Azure DevOps stores the first and last day as midnight UTC. */
export function isCurrent(dates: IterationDates, day: string): boolean {
  return dates.start.slice(0, 10) <= day && day <= dates.finish.slice(0, 10);
}

/** The full WIQL statement for the configured WHERE clause. */
export function wiql(where: string): string {
  return `SELECT [System.Id] FROM WorkItems WHERE ${where} ORDER BY [System.ChangedDate] DESC`;
}

type Fetch = typeof fetch;

async function call<T>(doFetch: Fetch, url: string, pat: string, body?: unknown): Promise<T> {
  const response = await doFetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: basicAuthHeader(pat), accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
    // The request carries the PAT: it goes where it was sent and nowhere a redirect points.
    redirect: "error",
  });
  const text = await response.text();
  if (response.status === 203 || response.status === 401) throw new Error("Azure DevOps rejected the access token (expired, revoked, or missing the Work Items read scope)");
  if (!response.ok) {
    let detail = text.slice(0, 300);
    try {
      detail = (JSON.parse(text) as { message?: string }).message ?? detail;
    } catch {
      // Not JSON: keep the text.
    }
    throw new Error(`Azure DevOps answered ${response.status}: ${detail}`);
  }
  return JSON.parse(text) as T;
}

interface WorkItem {
  id: number;
  fields: Record<string, unknown>;
}

/** The WIQL query for the children (one level down) of the given work items. */
export function childrenQuery(ids: number[]): string {
  return `SELECT [System.Id] FROM WorkItemLinks WHERE ([Source].[System.Id] IN (${ids.join(", ")})) AND ([System.Links.LinkType] = 'System.LinkTypes.Hierarchy-Forward') MODE (MustContain)`;
}

async function fetchItems(doFetch: Fetch, org: string, pat: string, ids: number[], fields = FIELDS): Promise<WorkItem[]> {
  const items: WorkItem[] = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = await call<{ value: WorkItem[] }>(doFetch, `${org}/_apis/wit/workitemsbatch?api-version=7.1`, pat, { ids: ids.slice(i, i + BATCH), fields });
    items.push(...batch.value);
  }
  return items;
}

/**
 * The tickets the query finds, with what they need around them: the parent
 * of each task (a PBI or Bug), and the other tasks of each item, so the board
 * can group tasks under their item and show its progress. Context that cannot
 * be fetched is left out; the matched tickets still come back.
 */
export async function listTickets(config: FactoryConfig, pat: string, doFetch: Fetch = fetch, now = new Date()): Promise<Ticket[]> {
  const org = config.azureDevOps.organization;
  const found = await call<{ workItems: Array<{ id: number }> }>(doFetch, `${org}/_apis/wit/wiql?api-version=7.1&$top=${MAX_TICKETS}`, pat, {
    query: wiql(config.azureDevOps.tickets.query),
  });
  const ids = found.workItems.map((item) => item.id).slice(0, MAX_TICKETS);
  const matched = new Set(ids);
  const items = await fetchItems(doFetch, org, pat, ids, [...FIELDS, ...LONG_FIELDS]);
  const have = new Set(items.map((item) => item.id));

  // Up: the parents of matched tasks.
  const parentIds = [...new Set(items.map((item) => Number(item.fields["System.Parent"])).filter((id) => Number.isInteger(id) && id > 0 && !have.has(id)))];
  try {
    for (const item of await fetchItems(doFetch, org, pat, parentIds.slice(0, MAX_TICKETS), [...FIELDS, ...LONG_FIELDS])) {
      items.push(item);
      have.add(item.id);
    }
  } catch {
    // Tasks are shown without their parent.
  }

  // Down: every child of every item, for grouping and progress.
  try {
    const sources = [...have].slice(0, MAX_TICKETS);
    if (sources.length > 0) {
      const links = await call<{ workItemRelations?: Array<{ source?: { id: number } | null; target?: { id: number } }> }>(
        doFetch, `${org}/_apis/wit/wiql?api-version=7.1`, pat, { query: childrenQuery(sources) },
      );
      const childIds = [...new Set((links.workItemRelations ?? []).filter((r) => r.source && r.target).map((r) => r.target!.id).filter((id) => !have.has(id)))];
      for (const item of await fetchItems(doFetch, org, pat, childIds.slice(0, MAX_TICKETS))) {
        items.push(item);
        have.add(item.id);
      }
    }
  } catch {
    // Items are shown without their other tasks.
  }

  const projects = [...new Set(items.map((item) => String(item.fields["System.TeamProject"] ?? "")))].filter(Boolean);
  const iterations = await iterationsOf(config, pat, doFetch, projects);
  const day = today(config.azureDevOps.tickets.timeZone, now);
  const order = new Map(ids.map((id, i) => [id, i]));
  const byId = new Map(items.map((item) => [item.id, item]));
  // The other tasks of an item are there to be counted: nothing is said about building from them.
  const judged = new Set([...ids, ...parentIds]);
  return items
    .sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER) || a.id - b.id)
    .map((item) => {
      const ticket = toTicket(item, org, iterations, day, matched.has(item.id));
      if (!judged.has(item.id)) return ticket;
      const parent = byId.get(Number(item.fields["System.Parent"]));
      const { level, criteria, notes } = readiness(readinessItem(item), parent ? readinessItem(parent) : undefined);
      return { ...ticket, readiness: { level, criteria: criteria.length, notes } };
    });
}

/** The fields the readiness rule reads, from a work item as Azure DevOps gave it. */
const readinessItem = (item: WorkItem): ReadinessItem => ({
  type: String(item.fields["System.WorkItemType"] ?? ""),
  ...(text(item.fields["System.Description"]) ? { descriptionHtml: text(item.fields["System.Description"]) } : {}),
  ...(text(item.fields["Microsoft.VSTS.Common.AcceptanceCriteria"]) ? { acceptanceCriteriaHtml: text(item.fields["Microsoft.VSTS.Common.AcceptanceCriteria"]) } : {}),
  ...(text(item.fields["Microsoft.VSTS.TCM.ReproSteps"]) ? { reproStepsHtml: text(item.fields["Microsoft.VSTS.TCM.ReproSteps"]) } : {}),
});

/**
 * One iteration tree per project. A project whose tree cannot be read still
 * lists its tickets, without sprint dates.
 */
async function iterationsOf(config: FactoryConfig, pat: string, doFetch: Fetch, projects: string[]): Promise<Map<string, IterationDates>> {
  const org = config.azureDevOps.organization;
  const iterations = new Map<string, IterationDates>();
  await Promise.all(projects.map(async (project) => {
    try {
      const root = await call<IterationNode>(doFetch, `${org}/${encodeURIComponent(project)}/_apis/wit/classificationnodes/Iterations?$depth=10&api-version=7.1`, pat);
      for (const [path, dates] of iterationDates(root)) iterations.set(path, dates);
    } catch {
      // Left without dates.
    }
  }));
  return iterations;
}

const identity = (value: unknown): string | undefined => {
  const who = value as { displayName?: string } | string | undefined;
  return who ? (typeof who === "string" ? who : who.displayName) : undefined;
};

function toTicket(item: WorkItem, org: string, iterations: Map<string, IterationDates>, day: string, matched = true): Ticket {
  const f = item.fields;
  const project = String(f["System.TeamProject"] ?? "");
  const iterationPath = String(f["System.IterationPath"] ?? "");
  const dates = iterations.get(iterationPath.toLowerCase());
  const assignedTo = identity(f["System.AssignedTo"]);
  return {
    id: item.id,
    title: String(f["System.Title"] ?? ""),
    type: String(f["System.WorkItemType"] ?? ""),
    state: String(f["System.State"] ?? ""),
    project,
    areaPath: String(f["System.AreaPath"] ?? ""),
    iterationPath,
    ...(dates ? { sprint: { ...dates, current: isCurrent(dates, day) } } : {}),
    tags: String(f["System.Tags"] ?? "").split(";").map((tag) => tag.trim()).filter(Boolean),
    ...(assignedTo ? { assignedTo } : {}),
    changedAt: String(f["System.ChangedDate"] ?? ""),
    url: `${org}/${encodeURIComponent(project)}/_workitems/edit/${item.id}`,
    ...(Number(f["System.Parent"]) > 0 ? { parentId: Number(f["System.Parent"]) } : {}),
    matched,
    done: DONE_STATES.has(String(f["System.State"] ?? "").toLowerCase()),
  };
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
const number = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** One work item with its long fields and latest comments, for the board's detail view. */
export async function getTicket(config: FactoryConfig, pat: string, id: number, doFetch: Fetch = fetch, now = new Date()): Promise<TicketDetail> {
  const org = config.azureDevOps.organization;
  const item = await call<WorkItem>(doFetch, `${org}/_apis/wit/workitems/${id}?api-version=7.1`, pat);
  const f = item.fields;
  const project = String(f["System.TeamProject"] ?? "");
  const iterations = await iterationsOf(config, pat, doFetch, project ? [project] : []);
  let comments: TicketDetail["comments"] = [];
  try {
    const reply = await call<{ comments?: Array<{ text?: string; createdBy?: unknown; createdDate?: string; isDeleted?: boolean }> }>(
      doFetch, `${org}/${encodeURIComponent(project)}/_apis/wit/workItems/${id}/comments?$top=20&order=desc&api-version=7.1-preview.4`, pat,
    );
    comments = (reply.comments ?? []).filter((c) => !c.isDeleted && c.text).map((c) => ({ author: identity(c.createdBy) ?? "", at: c.createdDate ?? "", html: c.text! }));
  } catch {
    // The detail view works without comments.
  }
  const effort = number(f["Microsoft.VSTS.Scheduling.Effort"]) ?? number(f["Microsoft.VSTS.Scheduling.StoryPoints"]);
  return {
    ...toTicket(item, org, iterations, today(config.azureDevOps.tickets.timeZone, now)),
    ...(text(f["System.Description"]) ? { descriptionHtml: text(f["System.Description"]) } : {}),
    ...(text(f["Microsoft.VSTS.Common.AcceptanceCriteria"]) ? { acceptanceCriteriaHtml: text(f["Microsoft.VSTS.Common.AcceptanceCriteria"]) } : {}),
    ...(text(f["Microsoft.VSTS.TCM.ReproSteps"]) ? { reproStepsHtml: text(f["Microsoft.VSTS.TCM.ReproSteps"]) } : {}),
    ...(number(f["Microsoft.VSTS.Common.Priority"]) !== undefined ? { priority: number(f["Microsoft.VSTS.Common.Priority"]) } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(identity(f["System.CreatedBy"]) ? { createdBy: identity(f["System.CreatedBy"]) } : {}),
    ...(text(f["System.CreatedDate"]) ? { createdAt: text(f["System.CreatedDate"]) } : {}),
    comments,
  };
}

