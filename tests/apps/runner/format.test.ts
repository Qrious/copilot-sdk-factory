import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { editorconfigSection, editorconfigSource, formatArgs, formattable, runDotnetFormat, sdkMissing, shareEditorconfig, type RunDotnet } from "../../../apps/runner/src/format.ts";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A work folder with the repository in `repo`, a start commit on main and one more commit on a branch that adds and changes files. */
function workFolder(ownEditorconfig?: string): { root: string; workspace: string; git: (...args: string[]) => string } {
  const root = mkdtempSync(join(tmpdir(), "cf-format-"));
  dirs.push(root);
  const workspace = join(root, "repo");
  mkdirSync(join(workspace, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.invalid");
  writeFileSync(join(workspace, "src/Old.cs"), "class Old {}\n");
  if (ownEditorconfig) writeFileSync(join(workspace, ".editorconfig"), ownEditorconfig);
  git("add", "-A");
  git("commit", "--quiet", "-m", "start");
  git("checkout", "--quiet", "-b", "factory/g1");
  writeFileSync(join(workspace, "src/New.cs"), "class  New {}\n");
  writeFileSync(join(workspace, "notes.md"), "not for dotnet format\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "the goal's change");
  return { root, workspace, git };
}

test("dotnet format: only C# and Visual Basic files, by folder for whitespace and by project otherwise", () => {
  assert.deepEqual(formattable("src/A.cs\nREADME.md\nsrc/B.VB\n\nsrc/c.csproj\n"), ["src/A.cs", "src/B.VB"]);
  assert.deepEqual(formatArgs({ whitespaceOnly: true }, ["src/A.cs"]), ["format", "whitespace", "--folder", ".", "--include", "src/A.cs"]);
  assert.deepEqual(formatArgs({ whitespaceOnly: false, project: "Orders.sln" }, ["a.cs", "b.cs"]), ["format", "Orders.sln", "--include", "a.cs", "b.cs"]);
  assert.deepEqual(formatArgs({ whitespaceOnly: false }, ["a.cs"]), ["format", "--include", "a.cs"]);
  assert.equal(editorconfigSource({ whitespaceOnly: false }, "/work", "/work/repo"), undefined);
  assert.equal(editorconfigSource({ whitespaceOnly: false, editorconfig: { path: "build/shared.editorconfig" } }, "/work", "/work/repo"), "/work/repo/build/shared.editorconfig");
  assert.equal(editorconfigSource({ whitespaceOnly: false, editorconfig: { repo: "Style", path: ".editorconfig" } }, "/work", "/work/repo"), "/work/Style/.editorconfig");
});

test("dotnet format: runs on the files the goal changed, with the configured .editorconfig in the root for the run only, and commits what changed", async () => {
  const { root, workspace, git } = workFolder("root = true\n# the repository's own\n");
  mkdirSync(join(root, "Style"));
  writeFileSync(join(root, "Style/.editorconfig"), "root = true\n# shared\n");
  let seen = "";
  const run: RunDotnet = async (args, cwd) => {
    assert.deepEqual(args, ["format", "whitespace", "--folder", ".", "--include", "src/New.cs"], "the file from before the goal is left alone");
    seen = readFileSync(join(cwd, ".editorconfig"), "utf8");
    writeFileSync(join(cwd, "src/New.cs"), "class New { }\n");
    return { code: 0, output: "" };
  };
  const formatted = await runDotnetFormat({ whitespaceOnly: true, editorconfig: { repo: "Style", path: ".editorconfig" } }, root, workspace, "main", run);
  assert.deepEqual(formatted, { files: 1, changed: ["src/New.cs"] });
  assert.match(seen, /# shared/, "the run saw the shared file");
  assert.match(readFileSync(join(workspace, ".editorconfig"), "utf8"), /# the repository's own/, "and the repository's own is back afterwards");
  assert.equal(git("log", "-1", "--format=%s"), "Apply dotnet format");
  assert.equal(git("show", "--name-only", "--format=", "HEAD"), "src/New.cs", "nothing but the formatted file is in the commit");
  assert.equal(git("status", "--porcelain"), "");
});

test("dotnet format: a shared .editorconfig is taken away again where the repository has none; nothing to do and failures leave the work as it was", async () => {
  const { root, workspace, git } = workFolder();
  mkdirSync(join(workspace, "build"));
  writeFileSync(join(workspace, "build/shared.editorconfig"), "root = true\n");
  const unchanged: RunDotnet = async (_args, cwd) => {
    assert.ok(existsSync(join(cwd, ".editorconfig")));
    return { code: 0, output: "" };
  };
  assert.deepEqual(await runDotnetFormat({ whitespaceOnly: false, editorconfig: { path: "build/shared.editorconfig" } }, root, workspace, "main", unchanged), { files: 1, changed: [] });
  assert.ok(!existsSync(join(workspace, ".editorconfig")));
  assert.equal(git("log", "-1", "--format=%s"), "the goal's change", "no commit when nothing changed");

  const failing: RunDotnet = async (_args, cwd) => { writeFileSync(join(cwd, "src/New.cs"), "half done\n"); return { code: 2, output: "error MSB1011: more than one project file" }; };
  const failed = await runDotnetFormat({ whitespaceOnly: false }, root, workspace, "main", failing);
  assert.match(failed.problem!, /ended with code 2: error MSB1011/);
  assert.equal(readFileSync(join(workspace, "src/New.cs"), "utf8"), "class  New {}\n", "half a run is not kept");
  assert.match((await runDotnetFormat({ whitespaceOnly: false }, root, workspace, "main", async () => ({ code: "missing", output: "" }))).problem!, /no dotnet command/);
  assert.match((await runDotnetFormat({ whitespaceOnly: false, editorconfig: { repo: "Nope", path: ".editorconfig" } }, root, workspace, "main", unchanged)).problem!, /was not found \(Nope\/\.editorconfig\)/);
});

test("the shared .editorconfig is put above the repository for the session, where tools find it and git does not", async () => {
  const { root, workspace, git } = workFolder();
  mkdirSync(join(root, "Style/dotnet"), { recursive: true });
  writeFileSync(join(root, "Style/dotnet/.editorconfig"), "root = true\n# shared\n");
  const format = { whitespaceOnly: true, editorconfig: { repo: "Style", path: "dotnet/.editorconfig" } };
  assert.deepEqual(shareEditorconfig(format, root, workspace), { path: join(root, ".editorconfig") });
  assert.match(readFileSync(join(root, ".editorconfig"), "utf8"), /# shared/);
  assert.ok(!existsSync(join(workspace, ".editorconfig")), "nothing is put in the repository");
  assert.equal(git("status", "--porcelain"), "", "and git sees nothing of it");
  // What the session did to its copy does not count when the runner formats at the end.
  writeFileSync(join(root, ".editorconfig"), "# changed by the agent\n");
  let above = "";
  const run: RunDotnet = async () => {
    above = readFileSync(join(root, ".editorconfig"), "utf8");
    return { code: 0, output: "" };
  };
  await runDotnetFormat(format, root, workspace, "main", run);
  assert.match(above, /# shared/);
  // From a path in the repository itself it works the same; nothing configured, or a file that is not there, puts nothing.
  mkdirSync(join(workspace, "build"));
  writeFileSync(join(workspace, "build/shared.editorconfig"), "# from the repository\n");
  assert.deepEqual(shareEditorconfig({ whitespaceOnly: false, editorconfig: { path: "build/shared.editorconfig" } }, root, workspace), { path: join(root, ".editorconfig") });
  assert.match(readFileSync(join(root, ".editorconfig"), "utf8"), /# from the repository/);
  assert.equal(shareEditorconfig({ whitespaceOnly: false }, root, workspace), undefined);
  assert.deepEqual(shareEditorconfig({ whitespaceOnly: false, editorconfig: { repo: "Nope", path: ".editorconfig" } }, root, workspace), { problem: "the .editorconfig to format by was not found (Nope/.editorconfig)" });
});

test("a session is told where the shared code style is, and only when there is one", () => {
  assert.deepEqual(editorconfigSection(undefined, "/work"), []);
  assert.deepEqual(editorconfigSection({ whitespaceOnly: false }, "/work"), []);
  const told = editorconfigSection({ whitespaceOnly: false, editorconfig: { repo: "Style", path: ".editorconfig" } }, "/work").join("\n");
  assert.match(told, /# Code style/);
  assert.match(told, /the \.editorconfig at \/work\/\.editorconfig, in the folder above the repository/);
  assert.match(told, /Do not copy it into the repository/);
});

/** What dotnet writes when global.json asks for an SDK that is not installed (the list of installed ones comes last, as dotnet prints it). */
const NO_SDK = [
  "The command could not be loaded, possibly because:",
  "  * You intended to execute a .NET application:",
  "      The application 'format' does not exist or is not a managed .dll or .exe.",
  "  * You intended to execute a .NET SDK command:",
  "      A compatible .NET SDK was not found.",
  "",
  "Requested SDK version: 9.0.306",
  "global.json file: /work/orders/global.json",
  "",
  "Installed SDKs:",
  "",
  "Install the [9.0.306] .NET SDK or update [/work/orders/global.json] to match an installed SDK.",
  "",
  "Learn about SDK resolution:",
  "https://aka.ms/dotnet/sdk-not-found",
  "10.0.101 [/usr/share/dotnet/sdk]",
].join("\n");

test("an SDK that global.json asks for and the image lacks is said with the version and how to get it into the image", () => {
  const said = sdkMissing(NO_SDK)!;
  assert.match(said, /global\.json asks for the \.NET SDK 9\.0\.306, and the session image has none that it accepts/);
  // Its feature band, beside the ones the image has by itself.
  assert.match(said, /DOTNET_CHANNELS="9\.0\.3xx 10\.0 10\.0\.1xx" bootstrap\/build-images\.sh/);
  // From the last lines alone, which is all an older runner kept.
  assert.match(sdkMissing("Installed SDKs:\nInstall the [8.0.404] .NET SDK or update [/work/orders/global.json] to match an installed SDK.\nLearn about SDK resolution: https://aka.ms/dotnet/sdk-not-found")!, /the \.NET SDK 8\.0\.404.*DOTNET_CHANNELS="8\.0\.4xx /);
  // Without a version it still says where the SDKs are chosen.
  assert.match(sdkMissing("A compatible .NET SDK was not found.")!, /asks for a \.NET SDK.*DOTNET_CHANNELS, see bootstrap\/build-images\.sh/);
  // Any other failure is not this one.
  assert.equal(sdkMissing("error MSB1011: more than one project file"), undefined);
});

test("dotnet format: a missing SDK is reported as that, in place of the end of dotnet's output", async () => {
  const { root, workspace } = workFolder();
  const formatted = await runDotnetFormat({ whitespaceOnly: false }, root, workspace, "main", async () => ({ code: 155, output: NO_SDK }));
  assert.match(formatted.problem!, /asks for the \.NET SDK 9\.0\.306/);
  assert.ok(!formatted.problem!.includes("ended with code"));
});
