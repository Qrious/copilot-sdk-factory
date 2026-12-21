import type { SessionEvent } from "@cf/shared/types";

/**
 * The output of the shell commands in a session, from its events: the runner
 * sends a command's output as `tool.output` events under the tool call's id
 * (apps/runner/src/shellOutput.ts), and the chat shows it under the command.
 */

/** What one shell command printed, as far as it has come. */
export interface ToolOutput {
  text: string;
  /** The command has ended. */
  done: boolean;
  success?: boolean;
  exitCode?: number;
}

/**
 * Terminal output as plain text: colour and cursor codes go, and a line a
 * progress bar kept redrawing (carriage returns) shows only its last state.
 */
export function plainOutput(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.slice(line.lastIndexOf("\r") + 1))
    .join("\n");
}

/** The output of each shell command in the event stream, by its tool call. */
export function toolOutputs(events: SessionEvent[]): Map<string, ToolOutput> {
  const raw = new Map<string, ToolOutput>();
  const id = (event: SessionEvent) => (typeof event.data?.toolCallId === "string" ? event.data.toolCallId : undefined);
  for (const event of events) {
    const call = id(event);
    if (!call) continue;
    if (event.type === "tool.execution_start" && event.data?.shell === true) raw.set(call, { text: "", done: false });
    else if (event.type === "tool.output") {
      const output = raw.get(call) ?? { text: "", done: false };
      raw.set(call, { ...output, text: output.text + event.text });
    } else if (event.type === "tool.execution_complete" && raw.has(call)) {
      raw.set(call, { ...raw.get(call)!, done: true, ...(typeof event.data?.success === "boolean" ? { success: event.data.success } : {}), ...(typeof event.data?.exitCode === "number" ? { exitCode: event.data.exitCode } : {}) });
    }
  }
  for (const [call, output] of raw) raw.set(call, { ...output, text: plainOutput(output.text) });
  return raw;
}
