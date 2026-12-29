import { HttpError, log, readiness, type DraftItem, type Ticket, type TicketDetail, type TicketList } from "@cf/shared";

export interface TicketSource {
  list(): Promise<Ticket[]>;
  get(id: number): Promise<TicketDetail>;
}

/** Asks the broker, which holds the Azure DevOps credential. */
export class BrokerTickets implements TicketSource {
  private url: string;
  private internalKey: string;

  constructor(url: string, internalKey: string) {
    this.url = url.replace(/\/+$/, "");
    this.internalKey = internalKey;
  }

  async list(): Promise<Ticket[]> {
    const response = await fetch(`${this.url}/internal/tickets`, {
      headers: { authorization: `Bearer ${this.internalKey}` },
      signal: AbortSignal.timeout(90_000),
    });
    const text = await response.text();
    let body: { tickets?: Ticket[]; error?: string } = {};
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      // Not JSON: reported below.
    }
    if (!response.ok || !body.tickets) throw new Error(body.error ?? `The broker answered ${response.status}: ${text.slice(0, 200)}`);
    return body.tickets;
  }

  async get(id: number): Promise<TicketDetail> {
    const response = await fetch(`${this.url}/internal/tickets/${id}`, {
      headers: { authorization: `Bearer ${this.internalKey}` },
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await response.json().catch(() => ({}))) as { ticket?: TicketDetail; error?: string };
    if (response.status === 404) throw new HttpError(404, `Work item ${id} was not found`);
    if (!response.ok || !body.ticket) throw new HttpError(502, body.error ?? `The broker answered ${response.status}`);
    return body.ticket;
  }
}

/** Writes on a work item through the broker. */
export class BrokerWorkItems {
  private url: string;
  private internalKey: string;

  constructor(url: string, internalKey: string) {
    this.url = url.replace(/\/+$/, "");
    this.internalKey = internalKey;
  }

  async update(id: number, change: { state?: string; comment?: string; question?: string }): Promise<void> {
    const response = await fetch(`${this.url}/internal/work-items/${id}`, {
      method: "POST", headers: { authorization: `Bearer ${this.internalKey}`, "content-type": "application/json" }, body: JSON.stringify(change), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `the broker answered ${response.status}`);
    }
  }

  async create(item: DraftItem): Promise<{ id: number; url: string; assigned: boolean; area?: string; iteration?: string }> {
    const response = await fetch(`${this.url}/internal/work-items`, {
      method: "POST", headers: { authorization: `Bearer ${this.internalKey}`, "content-type": "application/json" }, body: JSON.stringify({ item }), signal: AbortSignal.timeout(60_000),
    });
    const body = (await response.json().catch(() => ({}))) as { id?: number; url?: string; assigned?: boolean; area?: unknown; iteration?: unknown; error?: string };
    if (!response.ok || !Number.isInteger(body.id) || typeof body.url !== "string") throw new Error(body.error ?? `the broker answered ${response.status}`);
    return { id: body.id!, url: body.url, assigned: body.assigned === true, ...(typeof body.area === "string" ? { area: body.area.slice(0, 400) } : {}), ...(typeof body.iteration === "string" ? { iteration: body.iteration.slice(0, 400) } : {}) };
  }
}

/** Dev mode's stand-in: nothing is written anywhere, and a made-up number comes back. */
/** Branches in a repository, through the broker (see BranchMaker in factory.ts). */
export class BrokerBranches {
  private url: string;
  private internalKey: string;

  constructor(url: string, internalKey: string) {
    this.url = url.replace(/\/+$/, "");
    this.internalKey = internalKey;
  }

  private async ask(body: { repoId: string; branch: string; from?: string }): Promise<string | undefined> {
    const response = await fetch(`${this.url}/internal/branches`, {
      method: "POST", headers: { authorization: `Bearer ${this.internalKey}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000),
    });
    const answer = (await response.json().catch(() => ({}))) as { commit?: unknown; error?: string };
    if (!response.ok) throw new Error(answer.error ?? `the broker answered ${response.status}`);
    return typeof answer.commit === "string" && /^[0-9a-f]{40}$/.test(answer.commit) ? answer.commit : undefined;
  }

  async create(repoId: string, branch: string, from: string): Promise<{ commit: string }> {
    const commit = await this.ask({ repoId, branch, from });
    if (!commit) throw new Error(`the broker did not say where ${branch} was created`);
    return { commit };
  }

  tip(repoId: string, branch: string): Promise<string | undefined> {
    return this.ask({ repoId, branch });
  }
}

/** The simulated factory has no repository: a branch is "made" at a made-up commit, and none is looked up. */
export class SimulatedBranches {
  async create(): Promise<{ commit: string }> {
    return { commit: "5d1f0c2e9a7b4c3d8e6f1a2b3c4d5e6f7a8b9c0d" };
  }
}

export class SimulatedWorkItems {
  private next = 9001;
  async update(): Promise<void> {}
  async create(): Promise<{ id: number; url: string; assigned: boolean }> {
    const id = this.next++;
    return { id, url: `https://dev.azure.com/your-org/Tickets/_workitems/edit/${id}`, assigned: true };
  }
}

/**
 * The board's list of tickets: fetched now and then, kept in memory, and
 * served from there. A failed fetch keeps the previous list and says why.
 */
export class TicketBoard {
  private source: TicketSource;
  private state: TicketList = { tickets: [] };
  private pending: Promise<TicketList> | undefined;

  constructor(source: TicketSource) {
    this.source = source;
  }

  get(): TicketList {
    return this.state;
  }

  /** One work item's details, fetched when asked: they are only needed when someone opens it. */
  detail(id: number): Promise<TicketDetail> {
    return this.source.get(id);
  }

  /** Fetches again. Calls made while a fetch is running share it. */
  refresh(): Promise<TicketList> {
    this.pending ??= (async () => {
      try {
        const tickets = await this.source.list();
        this.state = { tickets, fetchedAt: new Date().toISOString() };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        log("ticket fetch failed", { reason });
        this.state = { ...this.state, error: reason };
      } finally {
        this.pending = undefined;
      }
      return this.state;
    })();
    return this.pending;
  }
}

/** The long fields of the made-up tickets: one that says when it is done, a bug that does not, and the rest with next to nothing. */
function longFields(id: number): Pick<TicketDetail, "descriptionHtml" | "acceptanceCriteriaHtml" | "reproStepsHtml"> {
  if (id === 4821) {
    return {
      descriptionHtml: "<p>As a <b>sales manager</b> I want to download the orders I see as a CSV file, so I can work on them in a spreadsheet.</p><ul><li>Uses the filters on screen</li><li>One row per order</li></ul><script>alert('not run')</script>",
      acceptanceCriteriaHtml: "<ol><li>A <i>Download CSV</i> button sits above the order list.</li><li>The file opens in Excel with the right columns.</li></ol>",
    };
  }
  if (id === 4830) {
    return { descriptionHtml: "<p>After saving an order the list goes back to showing every order, and the filter I had set is gone. It happens every time, for every filter, and it makes working through a filtered list very slow.</p>" };
  }
  return id === 5102 ? { descriptionHtml: "<p>Customers should see when we can deliver.</p>" } : {};
}

/** For `npm run dev:api` with a factory.yaml that has no azureDevOps section: no work items, as in the cluster. */
export class NoTickets implements TicketSource {
  async list(): Promise<Ticket[]> {
    return [];
  }
  async get(id: number): Promise<TicketDetail> {
    throw new HttpError(404, `Work item ${id} was not found: this factory has no azureDevOps section in factory.yaml, so it has no work items`);
  }
}

/** For `npm run dev:api`: made-up tickets in two projects, some in the current sprint. */
export class SimulatedTickets implements TicketSource {
  async get(id: number): Promise<TicketDetail> {
    const ticket = (await this.list()).find((t) => t.id === id);
    if (!ticket) throw new HttpError(404, `Work item ${id} was not found`);
    return {
      ...ticket,
      ...longFields(ticket.id),
      priority: 2,
      effort: 5,
      createdBy: "A Colleague",
      createdAt: new Date(Date.now() - 6 * 86_400_000).toISOString(),
      comments: [
        { author: "A Colleague", at: new Date(Date.now() - 86_400_000).toISOString(), html: "<div>Should archived orders be in the export too? See <a href=\"https://example.invalid/spec\">the spec</a>.</div>" },
      ],
    };
  }

  async list(): Promise<Ticket[]> {
    const day = 86_400_000;
    const iso = (offset: number) => new Date(Date.now() + offset * day).toISOString().slice(0, 10) + "T00:00:00Z";
    const current = { name: "Sprint 42", start: iso(-5), finish: iso(8), current: true };
    const next = { name: "Sprint 43", start: iso(9), finish: iso(22), current: false };
    const make = (id: number, title: string, type: string, state: string, project: string, sprint?: Ticket["sprint"], extra: Partial<Ticket> = {}): Ticket => ({
      id, title, type, state, project, areaPath: project, iterationPath: sprint ? `${project}\\${sprint.name}` : project,
      ...(sprint ? { sprint } : {}), tags: [], assignedTo: "You", changedAt: new Date().toISOString(),
      url: `https://example.invalid/${project}/_workitems/edit/${id}`, matched: true, done: state === "Done", ...extra,
    });
    return [
      make(4821, "Export orders as CSV", "Product Backlog Item", "Committed", "Orders", current),
      make(4830, "Order list loses its filter after saving", "Bug", "Approved", "Orders", current),
      make(4822, "Build the CSV writer", "Task", "In Progress", "Orders", current, { parentId: 4821 }),
      make(4824, "Add the Download button", "Task", "To Do", "Orders", current, { parentId: 4821 }),
      make(5103, "Delivery window API endpoint", "Task", "To Do", "Portal", current, { parentId: 5102 }),
      make(5110, "Tidy up the portal's date formatting", "Product Backlog Item", "New", "Portal"),
      // Context: not yours, shown to group and count.
      make(4823, "Agree the CSV columns with sales", "Task", "Done", "Orders", current, { parentId: 4821, assignedTo: "A Colleague", matched: false }),
      make(5102, "Show delivery windows in the portal", "Product Backlog Item", "Committed", "Portal", current, { assignedTo: "A Colleague", matched: false }),
      make(5104, "Delivery window component", "Task", "In Progress", "Portal", current, { parentId: 5102, assignedTo: "A Colleague", matched: false }),
      make(5200, "Old idea", "Product Backlog Item", "New", "Portal", next),
    ].map((ticket, _, all) => {
      // As the broker does: said of your items and their parents, from the item's own fields.
      if (!ticket.matched && !all.some((other) => other.matched && other.parentId === ticket.id)) return ticket;
      const { level, criteria, notes } = readiness({ type: ticket.type, ...longFields(ticket.id) }, ticket.parentId !== undefined ? { type: all.find((other) => other.id === ticket.parentId)?.type ?? "", ...longFields(ticket.parentId) } : undefined);
      return { ...ticket, readiness: { level, criteria: criteria.length, notes } };
    });
  }
}
