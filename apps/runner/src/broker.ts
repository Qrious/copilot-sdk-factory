import type { Assignment, ChatTake, NewSessionEvent, PlanReport, ReviewReport, SessionResult } from "@cf/shared";

/** The runner's side of the broker's session endpoints. */
export class Broker {
  private queue: NewSessionEvent[] = [];
  private flushing: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private url: string;
  private token: string;

  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Broker ${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  assignment(): Promise<Assignment> {
    return this.call("GET", "/session");
  }

  async copilotToken(): Promise<string> {
    return (await this.call<{ token: string }>("GET", "/session/copilot-token")).token;
  }

  result(result: SessionResult): Promise<{ prUrl?: string }> {
    return this.call("POST", "/session/result", result);
  }

  /**
   * An interactive session asks about the person it works with. Between two
   * turns (`waiting`) the answer holds their next message, or that they are
   * done; in a turn, only whether to stop it.
   */
  chat(waiting: boolean): Promise<ChatTake> {
    return this.call("GET", `/session/chat?waiting=${waiting ? "1" : "0"}`);
  }

  /** Parks a question for a person on the board. */
  ask(text: string): Promise<unknown> {
    return this.call("POST", "/session/question", { text });
  }

  /** The person's answer, once there is one. */
  async answer(): Promise<string | undefined> {
    return (await this.call<{ answer?: string }>("GET", "/session/question")).answer;
  }

  /** A plan session's report: the planner's answer as it gave it. The factory reads and decides. */
  plan(report: PlanReport): Promise<{ state?: string }> {
    return this.call("POST", "/session/plan", report);
  }

  /** A review session's report. The answer says what the factory decided from it. */
  review(report: ReviewReport): Promise<{ state?: string; reason?: string }> {
    return this.call("POST", "/session/review", report);
  }

  /** Queues an event for the UI. Events are sent in batches and never block the session. */
  event(type: string, text: string, data?: Record<string, unknown>): void {
    console.log(`[${type}] ${text}`);
    this.queue.push({ at: new Date().toISOString(), type, text: text.slice(0, 4000), data });
    this.timer ??= setTimeout(() => void this.flush(), 1000);
  }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.flushing = this.flushing.then(async () => {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, 100);
        try {
          await this.call("POST", "/session/events", { events: batch });
        } catch (error) {
          // The session's work matters more than its event stream.
          console.error(`Could not send ${batch.length} events: ${error instanceof Error ? error.message : error}`);
        }
      }
    });
    return this.flushing;
  }
}
