import { execFile } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DotnetFormat } from "@cf/shared";
import { git } from "./git.ts";

/**
 * `dotnet format` on the files a goal changed, by the runner, after the
 * agent is done: formatting is not something to spend a model on, and not
 * something a review should find. Only the goal's own files are touched, so
 * a repository that was never formatted does not turn up in the pull request.
 */

/** What dotnet format can format. */
const FORMATTABLE = /\.(cs|vb)$/i;

/** The files of a change that dotnet format takes, from `git diff --name-only`. */
export function formattable(changed: string): string[] {
  return changed.split("\n").map((line) => line.trim()).filter((path) => path && FORMATTABLE.test(path));
}

/** The arguments for one run. Whitespace only works on the folder; otherwise on the project or solution. */
export function formatArgs(format: DotnetFormat, files: string[]): string[] {
  return format.whitespaceOnly
    ? ["format", "whitespace", "--folder", ".", "--include", ...files]
    : ["format", ...(format.project ? [format.project] : []), "--include", ...files];
}

/** Where the .editorconfig to format by is, when it is not the repository's own in its root. */
export function editorconfigSource(format: DotnetFormat, workRoot: string, workspace: string): string | undefined {
  if (!format.editorconfig) return undefined;
  return join(format.editorconfig.repo ? join(workRoot, format.editorconfig.repo) : workspace, format.editorconfig.path);
}

/**
 * The configured .editorconfig, put in the folder above the repository for
 * the whole session. Tools look for an .editorconfig in every folder above a
 * source file, so the agent's own builds and formatting follow the shared
 * rules too, and a file outside the repository cannot be committed. Where the
 * repository's own .editorconfig says `root = true` the tools stop there and
 * this one is not read; the runner's formatting at the end does not depend on it.
 * Returns where it was put, or why it was not.
 */
export function shareEditorconfig(format: DotnetFormat, workRoot: string, workspace: string): { path: string } | { problem: string } | undefined {
  const source = editorconfigSource(format, workRoot, workspace);
  if (!source) return undefined;
  const label = `${format.editorconfig!.repo ? `${format.editorconfig!.repo}/` : ""}${format.editorconfig!.path}`;
  if (!existsSync(source)) return { problem: `the .editorconfig to format by was not found (${label})` };
  const path = join(workRoot, ".editorconfig");
  if (source !== path) copyFileSync(source, path);
  return { path };
}

/** What a build session is told about the shared rules, when there are any. */
export function editorconfigSection(format: DotnetFormat | undefined, workRoot = process.env.WORK_DIR ?? "/work"): string[] {
  if (!format?.editorconfig) return [];
  return [
    "", "# Code style", "",
    `The code style for this work is the .editorconfig at ${join(workRoot, ".editorconfig")}, in the folder above the repository, where dotnet build and dotnet format find it by themselves. Do not copy it into the repository and do not commit one. When you are done, the runner formats the files you changed by it.`,
  ];
}

export interface Formatted {
  /** Files that were given to dotnet format. */
  files: number;
  /** Files it changed, which the runner committed. */
  changed: string[];
  /** Why formatting did not happen or did not finish; the session's work is delivered as it is. */
  problem?: string;
}

export type RunDotnet = (args: string[], cwd: string) => Promise<{ code: number | "missing"; output: string }>;

const dotnet: RunDotnet = (args, cwd) => new Promise((resolve) => {
  execFile("dotnet", args, { cwd, timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error && (error as NodeJS.ErrnoException).code === "ENOENT") return resolve({ code: "missing", output: "" });
    resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, output: `${stdout}${stderr}`.trim() });
  });
});

/**
 * What to do when dotnet says that the repository's global.json asks for an
 * SDK the session image does not have, from what dotnet wrote; undefined for
 * any other failure. The SDKs of the image are chosen when it is built.
 */
export function sdkMissing(output: string): string | undefined {
  if (!/compatible \.NET SDK was not found|aka\.ms\/dotnet\/sdk-not-found/i.test(output)) return undefined;
  const version = /Requested SDK version:\s*(\d+\.\d+\.\d+[\w.-]*)/.exec(output)?.[1] ?? /Install the \[(\d+\.\d+\.\d+[\w.-]*)\] \.NET SDK/.exec(output)?.[1];
  const band = version && /^(\d+\.\d+\.\d)\d\d/.exec(version)?.[1];
  const asked = version ? `the .NET SDK ${version}` : "a .NET SDK";
  const how = band
    ? `Build the session image with it and start the task again, for example: DOTNET_CHANNELS="${band}xx 10.0 10.0.1xx" bootstrap/build-images.sh`
    : "Build the session image with it (DOTNET_CHANNELS, see bootstrap/build-images.sh) and start the task again";
  return `this repository's global.json asks for ${asked}, and the session image has none that it accepts. That holds for a build or a test run in the session too. ${how}`;
}

/**
 * Formats the goal's changed files and commits what that changed. `since` is
 * what the goal's commits are counted from (the branch the session started
 * on). A configured .editorconfig is put in the repository's root for the
 * run and taken away again, so it is never part of a commit.
 */
export async function runDotnetFormat(format: DotnetFormat, workRoot: string, workspace: string, since: string, run: RunDotnet = dotnet): Promise<Formatted> {
  const files = formattable((await git(workspace, ["diff", "--name-only", "--diff-filter=AMR", `${since}...HEAD`])).stdout).filter((path) => existsSync(join(workspace, path)));
  if (files.length === 0) return { files: 0, changed: [] };
  const source = editorconfigSource(format, workRoot, workspace);
  if (source && !existsSync(source)) return { files: files.length, changed: [], problem: `the .editorconfig to format by was not found (${format.editorconfig!.repo ? `${format.editorconfig!.repo}/` : ""}${format.editorconfig!.path})` };
  const root = join(workspace, ".editorconfig");
  const own = source && existsSync(root) ? readFileSync(root) : undefined;
  let result: Awaited<ReturnType<RunDotnet>>;
  try {
    // Fresh from where it is kept: what the session did to its copy above the repository does not count.
    shareEditorconfig(format, workRoot, workspace);
    if (source) copyFileSync(source, root);
    result = await run(formatArgs(format, files), workspace);
  } finally {
    if (source) {
      if (own) writeFileSync(root, own);
      else rmSync(root, { force: true });
    }
  }
  if (result.code === "missing") return { files: files.length, changed: [], problem: "this session image has no dotnet command" };
  if (result.code !== 0) {
    // Half a formatting run is not kept.
    await git(workspace, ["checkout", "--", ...files]).catch(() => {});
    return { files: files.length, changed: [], problem: sdkMissing(result.output) ?? `dotnet format ended with code ${result.code}: ${result.output.split("\n").slice(-6).join("\n").slice(0, 800)}` };
  }
  const changed = (await git(workspace, ["diff", "--name-only", "--", ...files])).stdout.split("\n").filter(Boolean);
  if (changed.length === 0) return { files: files.length, changed };
  await git(workspace, ["add", "--", ...changed]);
  await git(workspace, ["commit", "-m", `Apply dotnet format\n\nBy the factory runner, on the files this goal changed.`]);
  return { files: files.length, changed };
}
