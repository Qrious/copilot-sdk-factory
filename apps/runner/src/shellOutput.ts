/**
 * What the shell commands of a session print, for the board: collected per
 * tool call from the SDK's live `tool.shell_output` events and sent on in
 * pieces as `tool.output` events, with the session's own secrets taken out.
 *
 * A command can print without end, and every event is stored, so one command
 * sends at most LIMIT characters live; when it ends, the last TAIL characters
 * of what was left out follow, since the end is where a failure says why.
 */

export interface OutputEvent {
  type: "tool.output" | "tool.execution_complete";
  text: string;
  data: Record<string, unknown>;
}

/** One event's worth of output. */
export const CHUNK = 4000;
/** What one command may send while it runs. */
export const LIMIT = 100_000;
/** What is kept of the output past the limit. */
export const TAIL = 4000;

interface Call {
  shell: boolean;
  /** Output not sent yet. */
  pending: string;
  sent: number;
  /** Characters past the limit, and the last of them. */
  dropped: number;
  tail: string;
  /** Whether output arrived while the command ran. */
  live: boolean;
}

export class ShellOutput {
  private calls = new Map<string, Call>();
  private secrets: string[];
  /** Kept back between flushes, so a secret printed across two pieces is still found. */
  private hold: number;

  constructor(secrets: string[]) {
    this.secrets = secrets.filter((secret) => secret.length >= 8);
    this.hold = Math.max(0, ...this.secrets.map((secret) => secret.length - 1));
  }

  private scrub(text: string): string {
    return this.secrets.reduce((out, secret) => out.split(secret).join("[secret]"), text);
  }

  private call(toolCallId: string): Call {
    let call = this.calls.get(toolCallId);
    if (!call) {
      call = { shell: false, pending: "", sent: 0, dropped: 0, tail: "", live: false };
      this.calls.set(toolCallId, call);
    }
    return call;
  }

  /** A tool call began. Returns what the start event carries, so the board can put the output under it. */
  start(toolCallId: string, toolName: string, args: unknown): Record<string, unknown> {
    const command = typeof args === "object" && args !== null ? (args as Record<string, unknown>).command : undefined;
    const shell = typeof command === "string";
    this.call(toolCallId).shell = shell;
    return { toolCallId, toolName, ...(shell ? { shell: true } : {}) };
  }

  /** New output of a running command. */
  chunk(toolCallId: string, text: string): void {
    const call = this.call(toolCallId);
    call.shell = true;
    call.live = true;
    call.pending += text;
  }

  private drain(toolCallId: string, call: Call, final: boolean): OutputEvent[] {
    const clean = this.scrub(call.pending);
    const keep = final ? 0 : Math.min(this.hold, clean.length);
    const ready = clean.slice(0, clean.length - keep);
    call.pending = clean.slice(clean.length - keep);
    const now = ready.slice(0, Math.max(0, LIMIT - call.sent));
    const over = ready.slice(now.length);
    call.sent += now.length;
    call.dropped += over.length;
    call.tail = (call.tail + over).slice(-TAIL);
    const events: OutputEvent[] = [];
    for (let at = 0; at < now.length; at += CHUNK) events.push({ type: "tool.output", text: now.slice(at, at + CHUNK), data: { toolCallId } });
    return events;
  }

  /** The output gathered since the last call, for every running command. Call it about once a second. */
  flush(): OutputEvent[] {
    return [...this.calls].flatMap(([toolCallId, call]) => this.drain(toolCallId, call, false));
  }

  /**
   * A tool call ended. Returns the rest of its output and a closing event.
   * `result` is the command's whole output as the SDK reports it at the end:
   * used only when nothing arrived while it ran.
   */
  complete(toolCallId: string, outcome: { success: boolean; exitCode?: number; result?: string }): OutputEvent[] {
    const call = this.calls.get(toolCallId);
    this.calls.delete(toolCallId);
    if (!call?.shell) return [];
    if (!call.live && outcome.result) call.pending = outcome.result;
    const events = this.drain(toolCallId, call, true);
    if (call.dropped > 0) {
      const left = call.dropped - call.tail.length;
      events.push({ type: "tool.output", text: `\n[${left > 0 ? `${left} characters left out; ` : ""}the end of the output follows]\n${call.tail}`.slice(0, CHUNK + 200), data: { toolCallId } });
    }
    events.push({ type: "tool.execution_complete", text: "", data: { toolCallId, success: outcome.success, ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }) } });
    return events;
  }
}
