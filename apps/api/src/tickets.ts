import { log, type Ticket, type TicketList } from "@cf/shared";

export interface TicketSource {
  list(): Promise<Ticket[]>;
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

/** For `npm run dev:api`: made-up tickets in two projects, some in the current sprint. */
export class SimulatedTickets implements TicketSource {
  async list(): Promise<Ticket[]> {
    const day = 86_400_000;
    const iso = (offset: number) => new Date(Date.now() + offset * day).toISOString().slice(0, 10) + "T00:00:00Z";
    const current = { name: "Sprint 42", start: iso(-5), finish: iso(8), current: true };
    const next = { name: "Sprint 43", start: iso(9), finish: iso(22), current: false };
    const make = (id: number, title: string, type: string, state: string, project: string, sprint?: Ticket["sprint"]): Ticket => ({
      id, title, type, state, project, areaPath: project, iterationPath: sprint ? `${project}\\${sprint.name}` : project,
      ...(sprint ? { sprint } : {}), tags: [], assignedTo: "You", changedAt: new Date().toISOString(),
      url: `https://example.invalid/${project}/_workitems/edit/${id}`,
    });
    return [
      make(4821, "Export orders as CSV", "Product Backlog Item", "Committed", "Orders", current),
      make(4830, "Order list loses its filter after saving", "Bug", "Approved", "Orders", current),
      make(5102, "Show delivery windows in the portal", "Product Backlog Item", "New", "Portal", next),
      make(5110, "Tidy up the portal's date formatting", "Product Backlog Item", "New", "Portal"),
    ];
  }
}
