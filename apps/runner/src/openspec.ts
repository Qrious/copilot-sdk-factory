import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { changeFolder, type Assignment, type SessionOpenSpec } from "@cf/shared";
import { git } from "./git.ts";

/**
 * The runner's part of the OpenSpec flow: it writes the change the planner
 * drafted into the branch (the agent does not author its own proposal), tells
 * the agent how to work through the tasks, and has the OpenSpec CLI check the
 * change before anything is delivered.
 */

/** Writes the change's files where they are not there yet, and commits them. Returns the paths it wrote. */
export async function writeChange(workspace: string, spec: SessionOpenSpec): Promise<string[]> {
  const written: string[] = [];
  for (const [path, content] of Object.entries(spec.files ?? {})) {
    // Only inside the change's own folder, whatever the paths say.
    if (!path.startsWith(`${changeFolder(spec.changeId)}/`) || path.includes("..")) continue;
    const target = join(workspace, path);
    if (existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    written.push(path);
  }
  if (written.length === 0) return written;
  await git(workspace, ["add", "--", ...written]);
  await git(workspace, ["commit", "-m", `OpenSpec change ${spec.changeId}: proposal, tasks and spec deltas\n\nWritten by the factory runner from the accepted proposal.`]);
  return written;
}

export type Validation = { state: "valid" } | { state: "invalid"; output: string } | { state: "unchecked"; detail: string };

/** Runs a command and gives its exit code and output; injectable for tests. */
export type Run = (command: string, args: string[], cwd: string) => Promise<{ code: number | "missing"; output: string }>;

const exec: Run = (command, args, cwd) => new Promise((resolve) => {
  execFile(command, args, { cwd, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, OPENSPEC_TELEMETRY: "0", OPENSPEC_NO_UPDATE_CHECK: "1", NO_COLOR: "1" } }, (error, stdout, stderr) => {
    if (error && (error as NodeJS.ErrnoException).code === "ENOENT") return resolve({ code: "missing", output: "" });
    resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, output: `${stdout}${stderr}`.trim() });
  });
});

/** `openspec validate <id> --strict`: the deterministic check before a change is delivered. */
export async function validateChange(workspace: string, changeId: string, run: Run = exec): Promise<Validation> {
  const result = await run("openspec", ["validate", changeId, "--strict", "--no-interactive"], workspace);
  if (result.code === "missing") return { state: "unchecked", detail: "this session image has no openspec command" };
  if (result.code === 0) return { state: "valid" };
  return { state: "invalid", output: result.output.slice(0, 3000) || `openspec validate ended with code ${result.code}` };
}

/** What a build session is told about its change. */
export function openspecSection(assignment: Assignment): string[] {
  const spec = assignment.openspec!;
  const folder = changeFolder(spec.changeId);
  const some = spec.tasksPerSession > 0;
  return [
    "", "# The OpenSpec change", "",
    `This task is built from an OpenSpec change, in \`${folder}/\`. A planner drafted it and it was accepted before this session: \`proposal.md\` says why and what, \`tasks.md\` lists the tasks, and the files under \`specs/\` say how the behaviour changes.`,
    "",
    `1. Read \`${folder}/proposal.md\`, the spec deltas and \`tasks.md\` first. The deltas are the behaviour to build; the task text above is where it came from.`,
    some
      ? `2. Take the open tasks in \`tasks.md\` in order (the ones with \`- [ ]\`), at most ${spec.tasksPerSession} in this session. Stop after those, even when more are open: another session takes the next ones, from the branch.`
      : "2. Take the open tasks in `tasks.md` in order (the ones with `- [ ]`).",
    "3. When a task is done and what it changed builds and passes its tests, tick it (`- [x]`) and commit the tick with the work. Tick nothing that is not done: the factory counts the ticks to decide what happens next.",
    `4. Where the code turns out different from what the change assumed, change the delta or the tasks in \`${folder}/\` so that they say what was built, and say so in your summary. Do not change \`openspec/specs/\`: the main specs change only when a person archives the change.`,
    "5. End your summary with which tasks you did and which are still open.",
  ];
}

/** What the agent is asked when the change does not pass the check. */
export function fixPrompt(changeId: string, output: string): string {
  return [
    `Before your work is delivered, the factory ran \`openspec validate ${changeId} --strict\`, and the change does not pass:`, "",
    "```", output, "```", "",
    `Fix the files in \`${changeFolder(changeId)}/\` so that it passes (a requirement says SHALL or MUST and has at least one \`#### Scenario:\`; a delta starts with \`## ADDED Requirements\`, \`## MODIFIED Requirements\` or \`## REMOVED Requirements\`), commit, and say in one line what you changed.`,
  ].join("\n");
}
