import type { FactoryConfig, Ticket } from "@cf/shared";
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
  "System.AreaPath", "System.IterationPath", "System.Tags", "System.AssignedTo", "System.ChangedDate",
];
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

export async function listTickets(config: FactoryConfig, pat: string, doFetch: Fetch = fetch, now = new Date()): Promise<Ticket[]> {
  const org = config.azureDevOps.organization;
  const found = await call<{ workItems: Array<{ id: number }> }>(doFetch, `${org}/_apis/wit/wiql?api-version=7.1&$top=${MAX_TICKETS}`, pat, {
    query: wiql(config.azureDevOps.tickets.query),
  });
  const ids = found.workItems.map((item) => item.id).slice(0, MAX_TICKETS);

  const items: WorkItem[] = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = await call<{ value: WorkItem[] }>(doFetch, `${org}/_apis/wit/workitemsbatch?api-version=7.1`, pat, { ids: ids.slice(i, i + BATCH), fields: FIELDS });
    items.push(...batch.value);
  }

  // One iteration tree per project the tickets are in. A project whose tree
  // cannot be read still lists its tickets, without sprint dates.
  const projects = [...new Set(items.map((item) => String(item.fields["System.TeamProject"] ?? "")))].filter(Boolean);
  const iterations = new Map<string, IterationDates>();
  await Promise.all(projects.map(async (project) => {
    try {
      const root = await call<IterationNode>(doFetch, `${org}/${encodeURIComponent(project)}/_apis/wit/classificationnodes/Iterations?$depth=10&api-version=7.1`, pat);
      for (const [path, dates] of iterationDates(root)) iterations.set(path, dates);
    } catch {
      // Left without dates.
    }
  }));

  const day = today(config.azureDevOps.tickets.timeZone, now);
  const order = new Map(ids.map((id, i) => [id, i]));
  return items
    .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    .map((item): Ticket => {
      const f = item.fields;
      const project = String(f["System.TeamProject"] ?? "");
      const iterationPath = String(f["System.IterationPath"] ?? "");
      const dates = iterations.get(iterationPath.toLowerCase());
      const assigned = f["System.AssignedTo"] as { displayName?: string } | string | undefined;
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
        ...(assigned ? { assignedTo: typeof assigned === "string" ? assigned : assigned.displayName } : {}),
        changedAt: String(f["System.ChangedDate"] ?? ""),
        url: `${org}/${encodeURIComponent(project)}/_workitems/edit/${item.id}`,
      };
    });
}
