import { fixLine, readRetro, retroLabel } from "@cf/shared/retro";
import type { SessionEvent } from "@cf/shared/types";

/**
 * What a session did between two messages, as steps a person can read at a
 * glance: "Read src/export.ts", "Ran npm test", not a tool's name and its
 * arguments as JSON. No drawing here.
 */
export type StepKind = "read" | "edit" | "shell" | "search" | "web" | "tool" | "allowed" | "refused" | "problem" | "probe" | "factory";

export interface Step {
  kind: StepKind;
  /** What happened, in a few words. */
  title: string;
  /** What it happened to: a path, a command, a pattern. Shown in the code font. */
  detail?: string;
  bad: boolean;
}

const READ = /^(view|read|read_file|cat|open|ls|list|list_dir|glob)$/i;
const EDIT = /^(edit|write|create|str_replace|str_replace_editor|apply_patch|write_file|edit_file|multi_edit|delete)$/i;
const SHELL = /^(bash|shell|sh|powershell|run|run_command|execute|terminal)$/i;
const SEARCH = /^(grep|search|rg|find|search_files|codebase_search)$/i;
const WEB = /^(fetch|web_fetch|web_search|browser|navigate)/i;

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** A tool call as the runner reports it: the tool's name, then its arguments as JSON. */
function toolStep(line: string): Step {
  const space = line.indexOf(" ");
  const name = space < 0 ? line : line.slice(0, space);
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = space < 0 ? {} : JSON.parse(line.slice(space + 1));
    if (typeof parsed === "object" && parsed !== null) args = parsed as Record<string, unknown>;
  } catch {
    // Not JSON (cut short, or a tool that reports otherwise): shown as it came.
    return { kind: "tool", title: name, detail: line.slice(space + 1).trim() || undefined, bad: false };
  }
  const path = text(args.path) ?? text(args.file_path) ?? text(args.filePath) ?? text(args.file);
  if (SHELL.test(name)) return { kind: "shell", title: "Ran", detail: text(args.command) ?? text(args.cmd) ?? text(args.script), bad: false };
  if (READ.test(name)) return { kind: "read", title: "Read", detail: path ?? text(args.pattern), bad: false };
  if (EDIT.test(name)) return { kind: "edit", title: /^(create|write|write_file)$/i.test(name) ? "Wrote" : /^delete$/i.test(name) ? "Deleted" : "Edited", detail: path, bad: false };
  if (SEARCH.test(name)) {
    const what = text(args.pattern) ?? text(args.query) ?? text(args.regex);
    return { kind: "search", title: "Searched", detail: [what, path ? `in ${path}` : ""].filter(Boolean).join(" ") || undefined, bad: false };
  }
  if (WEB.test(name)) return { kind: "web", title: "Opened", detail: text(args.url) ?? text(args.query), bad: false };
  const first = Object.values(args).map(text).find(Boolean);
  return { kind: "tool", title: name.replace(/[_-]+/g, " "), detail: first, bad: false };
}

export function stepOf(event: Pick<SessionEvent, "type" | "text" | "data">): Step {
  if (event.type === "tool.execution_start") return toolStep(event.text);
  if (event.type === "tool.execution_failed") return { kind: "problem", title: "Tool failed", detail: event.text || undefined, bad: true };
  if (event.type === "permission.deny") return { kind: "refused", title: "Refused", detail: event.text, bad: true };
  if (event.type === "permission.allow") return { kind: "allowed", title: "Allowed", detail: event.text, bad: false };
  if (event.type.startsWith("tool.")) return { kind: "tool", title: "Tool", detail: event.text || undefined, bad: false };
  if (event.type.startsWith("probe.")) return { kind: "probe", title: event.data?.pass === false ? "Probe failed" : "Probe", detail: event.text, bad: event.data?.pass === false };
  if (/error|timeout|conflict/.test(event.type)) return { kind: "problem", title: event.text, bad: true };
  // What a conversation left for the factory to learn from (the Learning view): a line each, not the diff or the answer as it came.
  if (event.type === "runner.fix") {
    const files = Array.isArray(event.data?.files) ? event.data.files.length : 0;
    const total = typeof event.data?.fileCount === "number" ? event.data.fileCount : files;
    return { kind: "factory", title: `Kept what was changed in this conversation: ${fixLine({ files: Array.from({ length: total }, () => ({ path: "", added: 0, removed: 0 })), added: Number(event.data?.added) || 0, removed: Number(event.data?.removed) || 0 })}`, bad: false };
  }
  if (event.type === "runner.retro") {
    const retro = readRetro(event.text);
    if (retro) return { kind: "factory", title: `What this conversation says the factory was missing: ${retroLabel(retro.category).toLowerCase()}`, detail: retro.wentWrong, bad: false };
    return { kind: "factory", title: event.text.startsWith("Not classified") ? `This conversation was not read for what the factory was missing${event.text.slice("Not classified".length)}` : "This conversation was read for what the factory was missing, but the answer could not be used", bad: false };
  }
  return { kind: "factory", title: event.text, bad: false };
}

const COUNTED: Array<[StepKind, string, string]> = [
  ["read", "read 1 file", "read # files"],
  ["edit", "edited 1 file", "edited # files"],
  ["shell", "ran 1 command", "ran # commands"],
  ["search", "searched once", "searched # times"],
  ["web", "opened 1 page", "opened # pages"],
  ["tool", "used 1 tool", "used # tools"],
];

/** A run of steps in one line: "Read 2 files, ran 1 command". With nothing a tool did, the last thing the factory said. */
export function summarize(steps: Step[]): string {
  const parts = COUNTED.map(([kind, one, many]) => {
    const count = steps.filter((step) => step.kind === kind).length;
    return count === 0 ? "" : count === 1 ? one : many.replace("#", String(count));
  }).filter(Boolean);
  if (parts.length === 0) return steps.findLast((step) => step.kind === "factory" || step.kind === "problem" || step.kind === "probe")?.title ?? `${steps.length} step${steps.length === 1 ? "" : "s"}`;
  const line = parts.join(", ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}
