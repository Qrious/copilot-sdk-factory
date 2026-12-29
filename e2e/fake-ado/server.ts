// A stand-in for Azure DevOps, for the end-to-end test. It serves git's smart
// HTTP protocol through `git http-backend` and the two pull request calls the
// broker makes, at the same paths Azure DevOps uses, and checks the PAT the
// same way (basic auth, any user name). Nothing here is used in a real
// deployment.
//
// It also serves Azure Artifacts NuGet feeds (the v3 service index and flat
// container) under /pkgs/<org>/<project>/_packaging/<feed>/nuget/v3/, which the
// broker's feed proxy forwards to in place of pkgs.dev.azure.com. Each feed
// holds one package, Factory.E2E.Internal 1.0.0. The seeded repository is a
// small .NET app that needs that package and one from nuget.org.
//
// Work items: the organization-wide WIQL query, the batch fetch and each
// project's iteration tree, with three tickets in two projects (one in the
// current sprint, one in a past sprint, one with no sprint).
//
// Test-only endpoints, under /_e2e/: list the pull requests, complete one as
// if a person had merged it, and show the last WIQL query received.
//
// It stands in for GitHub too, for the repositories factory.yaml lists under
// `github`: git under /github/<owner>/<repository>.git, and under /github-api
// the REST and GraphQL calls the broker makes (pull requests, branches,
// comments, the jobs of GitHub Actions with their logs). GitHub has its own
// token, which is not the PAT: each credential must reach its own host only.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { crc32 } from "node:zlib";

const ROOT = process.env.REPO_ROOT ?? "/tmp/repos";
const PAT = process.env.FAKE_PAT ?? "";
const ORG = process.env.FAKE_ORG ?? "e2e";
// "project/repository" pairs to create, each with one commit on main.
const REPOS = (process.env.FAKE_REPOS ?? "Source/orders-api").split(",").map((pair) => pair.trim()).filter(Boolean);
// "project/feed" pairs, and the address clients see in a service index (as Azure DevOps gives its public one).
const FEEDS = (process.env.FAKE_FEEDS ?? "Source/internal").split(",").map((pair) => pair.trim().toLowerCase()).filter(Boolean);
const PUBLIC_PKGS = (process.env.FAKE_PUBLIC_PKGS ?? `https://pkgs.dev.azure.com/${ORG}`).replace(/\/+$/, "");
if (!PAT) throw new Error("FAKE_PAT must be set");
// The stand-in for GitHub: its token, and "owner/repository" pairs to create.
const GITHUB_TOKEN = process.env.FAKE_GITHUB_TOKEN ?? "";
const GITHUB_REPOS = (process.env.FAKE_GITHUB_REPOS ?? "").split(",").map((pair) => pair.trim()).filter(Boolean);

const PACKAGE_ID = "Factory.E2E.Internal";
const PACKAGE_VERSION = "1.0.0";
const NUSPEC = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://schemas.microsoft.com/packaging/2013/05/nuspec.xsd">
  <metadata>
    <id>${PACKAGE_ID}</id>
    <version>${PACKAGE_VERSION}</version>
    <authors>copilot-factory e2e</authors>
    <description>A package that exists only in the fake private feed.</description>
    <dependencies><group targetFramework=".NETStandard2.0" /></dependencies>
  </metadata>
</package>
`;

/** A zip with stored (uncompressed) entries, which is all a .nupkg needs to be. */
function zip(entries: Array<[string, Buffer]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const NUPKG = zip([
  [`${PACKAGE_ID}.nuspec`, Buffer.from(NUSPEC)],
  ["lib/netstandard2.0/_._", Buffer.alloc(0)],
]);

/**
 * The stand-in for an Aspire AppHost: a script that starts a small web server
 * and prints Aspire's ready line, so factory-app can be tested end to end
 * without containers (the e2e cluster has no Sysbox, so no Docker in pods).
 */
const APPHOST_FILES: Record<string, string> = {
  // A shared code style, kept outside the repositories it is for: two spaces, where dotnet format's own default is four.
  "style/.editorconfig": "root = true\n\n[*.cs]\nindent_style = space\nindent_size = 2\n",
  "run.sh": `#!/usr/bin/env bash
# Stands in for: dotnet run --project AppHost --launch-profile http
set -e
echo "Starting the application host"
exec node -e '
const http = require("http");
http.createServer((req, res) => res.end("orders app is up")).listen(18888, () => {
  console.log("Now listening on: http://localhost:18888");
  console.log("Distributed application started. Press Ctrl+C to shut down.");
});'
`,
};

/** The seeded repository: a console app restoring from the private feed and from nuget.org. */
const SEED_FILES: Record<string, string> = {
  ".gitignore": "bin/\nobj/\n",
  "nuget.config": `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
    <add key="internal" value="https://pkgs.dev.azure.com/${ORG}/Source/_packaging/internal/nuget/v3/index.json" />
  </packageSources>
  <packageSourceMapping>
    <packageSource key="internal"><package pattern="Factory.*" /></packageSource>
    <packageSource key="nuget.org"><package pattern="*" /></packageSource>
  </packageSourceMapping>
</configuration>
`,
  "src/App/App.csproj": `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>enable</ImplicitUsings>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="${PACKAGE_ID}" Version="${PACKAGE_VERSION}" />
    <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />
  </ItemGroup>
</Project>
`,
  "src/App/Program.cs": `Console.WriteLine(Newtonsoft.Json.JsonConvert.SerializeObject(new { ok = true }));\n`,
};

interface PullRequest {
  pullRequestId: number;
  project: string;
  repository: string;
  sourceRefName: string;
  targetRefName: string;
  title: string;
  description: string;
  isDraft: boolean;
  status: "active" | "completed" | "abandoned";
  /** The source commit at which the merge was found to conflict (set by the test). */
  conflictsAt?: string;
  /** Comment threads, as the broker posts a review's outcome. */
  threads?: Array<{ status: string; content: string; author?: string; filePath?: string; line?: number }>;
}
const pullRequests: PullRequest[] = [];
/** Pipeline runs on pull requests, newest first. */
const builds: Array<{ id: number; project: string; pullRequestId: number; result: string; sourceSha: string; error: string; github?: string }> = [];

/** A pull request on the stand-in for GitHub. Numbered from 501, so that one is never taken for one in Azure DevOps. */
interface GitHubPull {
  number: number; owner: string; repo: string; head: string; base: string; title: string; body: string; draft: boolean;
  state: "open" | "closed"; merged: boolean;
  comments: Array<{ id: number; body: string; author: string; path?: string; line?: number }>;
}
const githubPulls: GitHubPull[] = [];
/** Runs of the one workflow ("CI", with the one job "test") on a pull request's commit, newest last. */
const actionRuns: Array<{ id: number; job: number; pull: number; sha: string; result: string; error: string; at: string }> = [];
/** What the test asks about afterwards: whether a credential went where it should not. */
const githubSeen = { logsWithCredential: 0, logs: 0, patOnGitHub: 0, gitOverHttps: 0 };
/** What the SSH server beside this one was asked (e2e/fake-ssh/serve.sh notes each call), one line a call. */
const gitOverSsh = () => (existsSync(`${ROOT}/ssh.log`) ? readFileSync(`${ROOT}/ssh.log`, "utf8").split("\n").filter(Boolean) : []);

// Sprint dates around today, as Azure DevOps stores them (midnight UTC).
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10) + "T00:00:00Z";
const ITERATIONS: Record<string, unknown> = {
  source: {
    name: "Source", path: "\\Source\\Iteration", children: [
      { name: "Sprint 1", path: "\\Source\\Iteration\\Sprint 1", attributes: { startDate: day(-30), finishDate: day(-17) } },
      { name: "Sprint 2", path: "\\Source\\Iteration\\Sprint 2", attributes: { startDate: day(-3), finishDate: day(10) } },
    ],
  },
  tickets: {
    name: "Tickets", path: "\\Tickets\\Iteration", children: [
      { name: "Sprint 9", path: "\\Tickets\\Iteration\\Sprint 9", attributes: { startDate: day(-20), finishDate: day(-7) } },
      // A team's own sprints, one of which holds today: where a work item made from a draft goes.
      { name: "Team E2E", path: "\\Tickets\\Iteration\\Team E2E", children: [
        { name: "Sprint 10", path: "\\Tickets\\Iteration\\Team E2E\\Sprint 10", attributes: { startDate: day(-3), finishDate: day(10) } },
      ] },
    ],
  },
};
const WORK_ITEMS: Record<number, Record<string, unknown>> = {
  101: { "System.Title": "Export orders as CSV", "System.WorkItemType": "Product Backlog Item", "System.State": "Committed", "System.TeamProject": "Source", "System.AreaPath": "Source", "System.IterationPath": "Source\\Sprint 2", "System.Tags": "factory:ready", "System.AssignedTo": { displayName: "E2E User" }, "System.ChangedDate": day(0) },
  102: { "System.Title": "Old bug from the last sprint", "System.WorkItemType": "Bug", "System.State": "Approved", "System.TeamProject": "Tickets", "System.AreaPath": "Tickets", "System.IterationPath": "Tickets\\Sprint 9", "System.AssignedTo": { displayName: "E2E User" }, "System.ChangedDate": day(-1) },
  104: { "System.Title": "Write the CSV writer", "System.WorkItemType": "Task", "System.State": "In Progress", "System.TeamProject": "Source", "System.AreaPath": "Source", "System.IterationPath": "Source\\Sprint 2", "System.AssignedTo": { displayName: "E2E User" }, "System.Parent": 101, "System.ChangedDate": day(0) },
  105: { "System.Title": "Agree the columns", "System.WorkItemType": "Task", "System.State": "Done", "System.TeamProject": "Source", "System.AreaPath": "Source", "System.IterationPath": "Source\\Sprint 2", "System.AssignedTo": { displayName: "A Colleague" }, "System.Parent": 101, "System.ChangedDate": day(-1) },
  106: { "System.Title": "Endpoint for delivery windows", "System.WorkItemType": "Task", "System.State": "To Do", "System.TeamProject": "Source", "System.AreaPath": "Source", "System.IterationPath": "Source\\Sprint 2", "System.AssignedTo": { displayName: "E2E User" }, "System.Parent": 107, "System.ChangedDate": day(0) },
  107: { "System.Title": "Delivery windows (a colleague's)", "System.WorkItemType": "Product Backlog Item", "System.State": "Committed", "System.TeamProject": "Source", "System.AreaPath": "Source", "System.IterationPath": "Source\\Sprint 2", "System.AssignedTo": { displayName: "A Colleague" }, "System.ChangedDate": day(-3) },
  103: { "System.Title": "Idea with no sprint yet", "System.WorkItemType": "Product Backlog Item", "System.State": "New", "System.TeamProject": "Tickets", "System.AreaPath": "Tickets", "System.IterationPath": "Tickets", "System.AssignedTo": { displayName: "E2E User" }, "System.ChangedDate": day(-2) },
};
let lastWiql = "";
/** Comments added to work items' history. */
const history: Record<number, string[]> = {};

const gitDir = (project: string, repository: string) => `${ROOT}/${project}/${repository}.git`;
const run = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString();

// The repositories the SSH server beside this one may answer for (e2e/fake-ssh/serve.sh).
mkdirSync(ROOT, { recursive: true });
writeFileSync(`${ROOT}/github-repos.txt`, GITHUB_REPOS.map((pair) => `${pair}\n`).join(""));
for (const pair of [...REPOS, ...GITHUB_REPOS]) {
  const [project, repository] = pair.split("/") as [string, string];
  const dir = gitDir(project, repository);
  if (existsSync(dir)) continue;
  mkdirSync(dir, { recursive: true });
  run(dir, ["init", "--bare", "--initial-branch=main"]);
  run(dir, ["config", "http.receivepack", "true"]);
  const seed = `/tmp/seed-${repository}`;
  mkdirSync(seed, { recursive: true });
  run(seed, ["init", "--initial-branch=main"]);
  writeFileSync(`${seed}/README.md`, `# ${repository}\n\nSeeded by the fake Azure DevOps.\n`);
  // A repository ending in -aspire stands in for an Aspire AppHost that runs the product.
  for (const [path, text] of Object.entries(repository.endsWith("-aspire") ? APPHOST_FILES : SEED_FILES)) {
    mkdirSync(`${seed}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true });
    writeFileSync(`${seed}/${path}`, text);
  }
  run(seed, ["add", "-A"]);
  run(seed, ["-c", "user.name=Seed", "-c", "user.email=seed@e2e.invalid", "commit", "-m", "Initial commit"]);
  run(seed, ["push", dir, "main"]);
  if (repository.endsWith("-aspire")) {
    console.log(`seeded ${project}/${repository}`);
    continue;
  }
  // A base branch that adds what the code needs here, and must not reach a pull request.
  run(seed, ["checkout", "-b", "linux"]);
  writeFileSync(`${seed}/LINUX_ONLY.md`, "Changes needed to build and run on Linux. Not for main.\n");
  run(seed, ["add", "LINUX_ONLY.md"]);
  run(seed, ["-c", "user.name=Seed", "-c", "user.email=seed@e2e.invalid", "commit", "-m", "Linux support"]);
  run(seed, ["push", dir, "linux"]);
  console.log(`seeded ${project}/${repository}`);
}

function authorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  return decoded.slice(decoded.indexOf(":") + 1) === PAT;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Runs git http-backend as a CGI program for one request. */
function gitBackend(req: IncomingMessage, res: ServerResponse, project: string, repository: string, rest: string, query: string): void {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_PROJECT_ROOT: ROOT,
    GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: `/${project}/${repository}.git/${rest}`,
    REQUEST_METHOD: req.method ?? "GET",
    QUERY_STRING: query,
    CONTENT_TYPE: req.headers["content-type"] ?? "",
    REMOTE_USER: "e2e",
    REMOTE_ADDR: req.socket.remoteAddress ?? "",
  };
  if (req.headers["content-length"]) env.CONTENT_LENGTH = req.headers["content-length"];
  if (req.headers["content-encoding"]) env.HTTP_CONTENT_ENCODING = req.headers["content-encoding"];
  if (req.headers["git-protocol"]) env.GIT_PROTOCOL = String(req.headers["git-protocol"]);
  const cgi = spawn("git", ["http-backend"], { env });
  req.pipe(cgi.stdin);
  let head = Buffer.alloc(0);
  let headersDone = false;
  cgi.stdout.on("data", (chunk: Buffer) => {
    if (headersDone) return void res.write(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    headersDone = true;
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of head.subarray(0, end).toString("utf8").split("\r\n")) {
      const colon = line.indexOf(":");
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
      else headers[name] = value;
    }
    res.writeHead(status, headers);
    res.write(head.subarray(end + 4));
  });
  cgi.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  cgi.on("close", () => res.end());
}

/** Calls the fake MCP server received, for e2e/check.ts. */
const mcpCalls: Array<{ method: string; authorization: string; body: string }> = [];

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "https://fake-ado");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

  if (parts[0] === "_e2e") {
    // A remote MCP server for the broker's MCP proxy: it wants a secret header
    // and answers initialize with an event stream, as streamable HTTP servers do.
    if (parts[1] === "mcp" && !parts[2]) {
      const body = await readBody(req);
      mcpCalls.push({ method: req.method ?? "", authorization: req.headers.authorization ?? "", body: body.slice(0, 500) });
      if (req.headers.authorization !== "Bearer e2e-mcp-secret") return json(res, 401, { message: "MCP: missing or wrong token" });
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "e2e-session" });
      return void res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1" } } })}\n\n`);
    }
    if (parts[1] === "mcp-calls" && req.method === "GET") return json(res, 200, mcpCalls);
    if (parts[1] === "github") return githubTest(req, res, parts.slice(2));
    if (parts[1] === "prs" && req.method === "GET") return json(res, 200, pullRequests);
    // A work item as it stands now, with the comments write-back added; and a way to tag one.
    if (parts[1] === "workitems" && WORK_ITEMS[Number(parts[2])]) {
      const item = WORK_ITEMS[Number(parts[2])]!;
      if (parts[3] === "tag" && req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as { tag?: string };
        item["System.Tags"] = [item["System.Tags"], body.tag].filter(Boolean).join("; ");
      }
      return json(res, 200, { state: item["System.State"], tags: item["System.Tags"] ?? "", history: history[Number(parts[2])] ?? [], fields: item });
    }
    if (parts[1] === "wiql" && req.method === "GET") return json(res, 200, { query: lastWiql });
    // /_e2e/tree/<project>/<repo>/<branch...>: the branch's files, and its commits since main.
    if (parts[1] === "tree" && parts[2] && parts[3] && parts[4]) {
      const dir = gitDir(parts[2], parts[3]);
      const ref = `refs/heads/${parts.slice(4).join("/")}`;
      let onMain = true;
      try {
        run(dir, ["merge-base", "--is-ancestor", "refs/heads/main", ref]);
      } catch {
        onMain = false;
      }
      return json(res, 200, {
        files: run(dir, ["ls-tree", "-r", "--name-only", ref]).trim().split("\n"),
        sinceMain: run(dir, ["log", "--format=%s", `refs/heads/main..${ref}`]).trim().split("\n").filter(Boolean),
        onMain,
      });
    }
    const pr = pullRequests.find((p) => p.pullRequestId === Number(parts[2]));
    // A colleague's comment on the pull request, and a pipeline run that failed on it.
    if (parts[1] === "prs" && pr && parts[3] === "comments" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as { content?: string; author?: string; filePath?: string; line?: number };
      (pr.threads ??= []).push({ status: "active", content: String(body.content ?? ""), author: body.author ?? "A colleague", ...(body.filePath ? { filePath: body.filePath, line: body.line } : {}) });
      return json(res, 200, pr);
    }
    if (parts[1] === "prs" && pr && parts[3] === "builds" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as { result?: string; error?: string };
      const sourceSha = run(gitDir(pr.project, pr.repository), ["rev-parse", pr.sourceRefName]).trim();
      builds.unshift({ id: 100 + builds.length, project: pr.project, pullRequestId: pr.pullRequestId, result: body.result ?? "failed", sourceSha, error: body.error ?? "a test failed" });
      return json(res, 200, builds[0]);
    }
    // Someone else's commit on a branch: /_e2e/commit, with project, repository, branch, path and text.
    if (parts[1] === "commit" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as { project: string; repository: string; branch: string; path: string; text: string; from?: string };
      const dir = gitDir(body.project, body.repository);
      const work = `/tmp/seed-${body.repository}`;
      // With `from`, the branch is a new one cut from there.
      run(work, ["fetch", dir, `refs/heads/${body.from ?? body.branch}`]);
      run(work, ["checkout", "-B", "e2e-commit", "FETCH_HEAD"]);
      writeFileSync(`${work}/${body.path}`, body.text);
      run(work, ["add", "-A"]);
      run(work, ["-c", "user.name=Colleague", "-c", "user.email=colleague@e2e.invalid", "commit", "-m", `A colleague's change to ${body.path}`]);
      run(work, ["push", dir, `HEAD:refs/heads/${body.branch}`]);
      return json(res, 200, { ok: true });
    }
    // The pull request cannot be merged as its branch is now; it can again once the branch has moved.
    if (parts[1] === "prs" && pr && parts[3] === "conflicts" && req.method === "POST") {
      pr.conflictsAt = run(gitDir(pr.project, pr.repository), ["rev-parse", pr.sourceRefName]).trim();
      return json(res, 200, pr);
    }
    // A pull request a person opened themselves, for a branch a task then continues on.
    if (parts[1] === "prs" && parts[2] === "open" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as { project: string; repository: string; source: string; target: string };
      const opened: PullRequest = { sourceRefName: `refs/heads/${body.source}`, targetRefName: `refs/heads/${body.target}`, title: "Opened by a person", description: "", isDraft: false, pullRequestId: pullRequests.length + 1, project: body.project, repository: body.repository, status: "active" } as PullRequest;
      pullRequests.push(opened);
      return json(res, 201, opened);
    }
    if (parts[1] === "prs" && pr && parts[3] === "complete" && req.method === "POST") {
      pr.status = "completed";
      return json(res, 200, pr);
    }
    // One file as it is on a branch, or the list of files there: /_e2e/file/<project>/<repository>/<branch>/<path>, each part encoded.
    if (parts[1] === "file" && parts[2] && parts[3] && parts[4]) {
      const [branch, path] = [decodeURIComponent(parts[4]), parts[5] ? decodeURIComponent(parts[5]) : ""];
      if (!/^[A-Za-z0-9._\/-]+$/.test(branch) || !/^[A-Za-z0-9._\/-]*$/.test(path)) return json(res, 400, { message: "not a branch or path" });
      try {
        return json(res, 200, path
          ? { text: run(gitDir(parts[2], parts[3]), ["show", `refs/heads/${branch}:${path}`]) }
          : { files: run(gitDir(parts[2], parts[3]), ["ls-tree", "-r", "--name-only", `refs/heads/${branch}`]).trim().split("\n") });
      } catch {
        return json(res, 404, { message: "no such file on that branch" });
      }
    }
    if (parts[1] === "branches" && parts[2] && parts[3]) {
      return json(res, 200, run(gitDir(parts[2], parts[3]), ["for-each-ref", "--format=%(refname) %(subject)", "refs/heads"]).trim().split("\n"));
    }
    return json(res, 404, { message: "no such test endpoint" });
  }

  if (parts[0] === "github" || parts[0] === "github-api" || parts[0] === "github-logs") return github(req, res, url, parts);

  // Azure DevOps answers a missing or wrong token with a sign-in page (203); the broker must notice.
  if (!authorized(req)) {
    res.writeHead(203, { "content-type": "text/html" });
    return void res.end("<html>Sign in</html>");
  }
  // /pkgs/<org>/<project>/_packaging/<feed>/nuget/v3/...
  if (parts[0] === "pkgs") return feed(req, res, parts.slice(1));
  if (parts[0] !== ORG) return json(res, 404, { message: "no such organization" });
  // Write-back: a JSON patch on one work item.
  if (parts[1] === "_apis" && parts[2] === "wit" && parts[3]?.toLowerCase() === "workitems" && parts[4] && req.method === "PATCH") {
    const item = WORK_ITEMS[Number(parts[4])];
    if (!item) return json(res, 404, { message: "TF401232: Work item does not exist" });
    if (req.headers["content-type"] !== "application/json-patch+json") return json(res, 415, { message: "expected a JSON patch" });
    for (const op of JSON.parse(await readBody(req)) as Array<{ path: string; value: string }>) {
      if (op.path === "/fields/System.History") (history[Number(parts[4])] ??= []).push(op.value);
      else if (op.path === "/fields/System.State" && !["New", "Approved", "Committed", "To Do", "In Progress", "Done"].includes(op.value)) return json(res, 400, { message: `TF401320: The state '${op.value}' is not valid` });
      else item[op.path.replace("/fields/", "")] = op.value;
    }
    return json(res, 200, { id: Number(parts[4]) });
  }
  if (parts[1] === "_apis" && parts[2] === "connectionData") return json(res, 200, { authenticatedUser: { providerDisplayName: "E2E User", properties: { Account: { $type: "System.String", $value: "e2e.user@example.invalid" } } } });
  // Creating a work item: POST /{org}/{project}/_apis/wit/workitems/${type}, a JSON patch of fields.
  if (parts[2] === "_apis" && parts[3] === "wit" && parts[4]?.toLowerCase() === "workitems" && parts[5]?.startsWith("$") && req.method === "POST") {
    if (!String(req.headers["content-type"]).includes("application/json-patch+json")) return json(res, 415, { message: "a work item is created with a JSON patch" });
    const patch = JSON.parse(await readBody(req)) as Array<{ op: string; path: string; value: unknown }>;
    const type = decodeURIComponent(parts[5].slice(1));
    if (type !== "Product Backlog Item") return json(res, 400, { message: `VS402323: Work item type ${type} does not exist in project ${decodeURIComponent(parts[1]!)}.` });
    const id = Math.max(...Object.keys(WORK_ITEMS).map(Number)) + 1;
    const fields: Record<string, unknown> = { "System.WorkItemType": type, "System.State": "New", "System.TeamProject": decodeURIComponent(parts[1]!), "System.Tags": "" };
    for (const change of patch) fields[change.path.replace("/fields/", "")] = change.path === "/fields/System.AssignedTo" ? { displayName: "E2E User", uniqueName: change.value } : change.value;
    (WORK_ITEMS as Record<number, Record<string, unknown>>)[id] = fields;
    return json(res, 200, { id, fields });
  }
  // Organization-level work item calls: not tied to a project.
  if (parts[1] === "_apis" && parts[2] === "wit" && req.method === "POST") {
    const body = JSON.parse(await readBody(req)) as { query?: string; ids?: number[] };
    if (parts[3] === "wiql") {
      const query = body.query ?? "";
      // The children of the given items (a link query), one level down.
      if (/FROM WorkItemLinks/i.test(query)) {
        const sources = (/IN \(([\d,\s]+)\)/.exec(query)?.[1] ?? "").split(",").map((id) => Number(id.trim())).filter(Boolean);
        const relations = sources.flatMap((source) => [
          { rel: null, source: null, target: { id: source } },
          ...Object.entries(WORK_ITEMS).filter(([, f]) => f["System.Parent"] === source).map(([id]) => ({ rel: "System.LinkTypes.Hierarchy-Forward", source: { id: source }, target: { id: Number(id) } })),
        ]);
        return json(res, 200, { queryType: "oneHop", workItemRelations: relations });
      }
      lastWiql = query;
      if (!/@Me\b/.test(lastWiql)) return json(res, 200, { workItems: [] });
      const mine = Object.entries(WORK_ITEMS).filter(([, f]) => (f["System.AssignedTo"] as { displayName?: string })?.displayName === "E2E User");
      return json(res, 200, { queryType: "flat", workItems: mine.map(([id]) => ({ id: Number(id) })) });
    }
    if (parts[3] === "workitemsbatch") {
      return json(res, 200, { value: (body.ids ?? []).filter((id) => WORK_ITEMS[id]).map((id) => ({ id, fields: { "System.Id": id, ...WORK_ITEMS[id] } })) });
    }
  }

  const [, project, kind, ...rest] = parts as [string, string, string, ...string[]];

  // One work item, at organization level, and its comments in its project.
  if (project === "_apis" && kind === "wit" && rest[0]?.toLowerCase() === "workitems" && rest[1] && req.method === "GET") {
    const item = WORK_ITEMS[Number(rest[1])];
    if (!item) return json(res, 404, { message: `TF401232: Work item ${rest[1]} does not exist` });
    return json(res, 200, { id: Number(rest[1]), fields: { "System.Id": Number(rest[1]), "System.Description": `<p>Details of work item ${rest[1]}.</p><script>alert(1)</script>`, ...item } });
  }
  if (kind === "_apis" && rest[0] === "wit" && rest[1]?.toLowerCase() === "workitems" && rest[3] === "comments") {
    return json(res, 200, { comments: [{ text: "<div>A comment from the fake.</div>", createdBy: { displayName: "E2E User" }, createdDate: day(0) }] });
  }

  if (kind === "_apis" && rest[0] === "wit" && rest[1] === "classificationnodes" && rest[2]?.toLowerCase() === "iterations") {
    const tree = ITERATIONS[project.toLowerCase()];
    return tree ? json(res, 200, tree) : json(res, 404, { message: "no such project" });
  }

  if (kind === "_git" && rest.length >= 2) {
    const [repository, ...gitRest] = rest as [string, ...string[]];
    if (!existsSync(gitDir(project, repository))) return json(res, 404, { message: "TF401019: no such repository" });
    return gitBackend(req, res, project, repository, gitRest.join("/"), url.search.slice(1));
  }

  // /{org}/{project}/_apis/build/builds[?branchName=refs/pull/N/merge], /builds/{id}/timeline, /builds/{id}/logs/{log}
  if (kind === "_apis" && rest[0] === "build" && rest[1] === "builds" && req.method === "GET") {
    if (rest.length === 2) {
      const prId = Number(/^refs\/pull\/(\d+)\/merge$/.exec(url.searchParams.get("branchName") ?? "")?.[1]);
      // Pipelines can build a repository on GitHub: asked for with its name there, and kept apart from the project's own.
      const source = /^GitHub/.test(url.searchParams.get("repositoryType") ?? "") ? url.searchParams.get("repositoryId") ?? "" : undefined;
      return json(res, 200, { value: builds.filter((b) => b.project === project && b.pullRequestId === prId && b.github === source).map((b) => ({
        id: b.id, status: "completed", result: b.result, definition: { id: 1, name: "pr-validation" }, triggerInfo: { "pr.sourceSha": b.sourceSha },
      })) });
    }
    const build = builds.find((b) => b.id === Number(rest[2]) && b.project === project);
    if (!build) return json(res, 404, { message: "no such build" });
    if (rest[3] === "timeline") return json(res, 200, { records: [
      { type: "Task", name: "Restore", result: "succeeded" },
      { type: "Task", name: "Run tests", result: build.result, log: { id: 1 }, issues: [{ type: "error", message: build.error }] },
    ] });
    if (rest[3] === "logs") {
      res.writeHead(200, { "content-type": "text/plain" });
      return void res.end(`Starting: Run tests\n${build.error}\n##[error]Process completed with exit code 1.\n`);
    }
  }

  // /{org}/{project}/_apis/git/repositories/{repo}/refs: the branches whose names start with the filter, and
  // ref updates. An update names the commit the ref must be at now (all zeros: it must not be there), and one
  // that does not hold is answered 200 with success false, as Azure DevOps does.
  if (kind === "_apis" && rest[0] === "git" && rest[1] === "repositories" && rest[3] === "refs" && rest.length === 4) {
    const dir = gitDir(project, rest[2]!);
    if (!existsSync(dir)) return json(res, 404, { message: "TF401019: no such repository" });
    if (req.method === "GET") {
      const filter = url.searchParams.get("filter") ?? "";
      const refs = run(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).trim().split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]);
      return json(res, 200, { value: refs.filter(([name]) => name.startsWith(`refs/${filter}`)).map(([name, objectId]) => ({ name, objectId })), count: refs.length });
    }
    if (req.method === "POST") {
      const updates = JSON.parse(await readBody(req)) as Array<{ name: string; oldObjectId: string; newObjectId: string }>;
      return json(res, 200, { value: updates.map((update) => {
        try {
          if (!/^refs\/heads\/[A-Za-z0-9._\/-]+$/.test(update.name) || !/^[0-9a-f]{40}$/.test(update.newObjectId) || !/^[0-9a-f]{40}$/.test(update.oldObjectId)) throw new Error("invalid");
          run(dir, ["cat-file", "-e", `${update.newObjectId}^{commit}`]);
          run(dir, ["update-ref", update.name, update.newObjectId, update.oldObjectId]);
          return { name: update.name, oldObjectId: update.oldObjectId, newObjectId: update.newObjectId, success: true, updateStatus: "succeeded" };
        } catch {
          return { name: update.name, success: false, updateStatus: "staleOldObjectId" };
        }
      }) });
    }
  }

  // /{org}/{project}/_apis/git/repositories/{repo}/pullrequests[/{id}]
  if (kind === "_apis" && rest[0] === "git" && rest[1] === "repositories" && rest[3] === "pullrequests") {
    const repository = rest[2]!;
    if (req.method === "POST" && rest.length === 4) {
      const body = JSON.parse(await readBody(req)) as Omit<PullRequest, "pullRequestId" | "project" | "repository" | "status">;
      try {
        run(gitDir(project, repository), ["rev-parse", "--verify", body.sourceRefName]);
      } catch {
        return json(res, 400, { message: `TF401398: The pull request cannot be activated because the source branch ${body.sourceRefName} does not exist.` });
      }
      const pr: PullRequest = { ...body, pullRequestId: pullRequests.length + 1, project, repository, status: "active" };
      pullRequests.push(pr);
      return json(res, 201, pr);
    }
    // The open pull requests of one branch (searchCriteria.sourceRefName, searchCriteria.status=active).
    if (req.method === "GET" && rest.length === 4) {
      const source = url.searchParams.get("searchCriteria.sourceRefName");
      return json(res, 200, { value: pullRequests.filter((p) => p.repository === repository && p.status === "active" && (!source || p.sourceRefName === source)) });
    }
    if (req.method === "POST" && rest.length === 6 && rest[5] === "threads") {
      const pr = pullRequests.find((p) => p.pullRequestId === Number(rest[4]) && p.repository === repository);
      if (!pr) return json(res, 404, { message: "no such pull request" });
      const body = JSON.parse(await readBody(req)) as { status?: string; comments?: Array<{ content?: string }> };
      (pr.threads ??= []).push({ status: String(body.status), content: String(body.comments?.[0]?.content ?? "") });
      return json(res, 200, { id: pr.threads.length });
    }
    if (req.method === "GET" && rest.length === 6 && rest[5] === "threads") {
      const pr = pullRequests.find((p) => p.pullRequestId === Number(rest[4]) && p.repository === repository);
      if (!pr) return json(res, 404, { message: "no such pull request" });
      return json(res, 200, { value: (pr.threads ?? []).map((thread, i) => ({
        id: i + 1, status: thread.status,
        threadContext: thread.filePath ? { filePath: thread.filePath, rightFileStart: { line: thread.line ?? 1, offset: 1 } } : null,
        comments: [{ id: 1, content: thread.content, commentType: "text", author: { displayName: thread.author ?? "Copilot Factory" } }],
      })) });
    }
    if (req.method === "GET" && rest.length === 5) {
      const pr = pullRequests.find((p) => p.pullRequestId === Number(rest[4]) && p.repository === repository);
      if (!pr) return json(res, 404, { message: "no such pull request" });
      let commitId: string | undefined;
      try {
        commitId = run(gitDir(project, repository), ["rev-parse", pr.sourceRefName]).trim();
      } catch {
        // The branch is gone; the pull request is still there.
      }
      const mergeStatus = pr.conflictsAt !== undefined && pr.conflictsAt === commitId ? "conflicts" : "succeeded";
      return json(res, 200, { ...pr, mergeStatus, ...(commitId ? { lastMergeSourceCommit: { commitId } } : {}) });
    }
  }
  json(res, 404, { message: "not found" });
}

const shaOf = (pull: GitHubPull): string | undefined => {
  try {
    return run(gitDir(pull.owner, pull.repo), ["rev-parse", `refs/heads/${pull.head}`]).trim();
  } catch {
    return undefined;
  }
};

/** Test-only, under /_e2e/github/: the pull requests, a colleague's comment, a build, a merge, and what was seen. */
async function githubTest(req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<void> {
  if (parts[0] === "seen" && req.method === "GET") return json(res, 200, { ...githubSeen, gitOverSsh: gitOverSsh() });
  if (parts[0] === "prs" && !parts[1] && req.method === "GET") return json(res, 200, githubPulls);
  const pull = githubPulls.find((p) => p.number === Number(parts[1]));
  if (parts[0] !== "prs" || !pull || req.method !== "POST") return json(res, 404, { message: "no such test endpoint" });
  const body = JSON.parse((await readBody(req)) || "{}") as { content?: string; author?: string; path?: string; line?: number; kind?: string; result?: string; error?: string; project?: string };
  if (parts[2] === "comments") {
    pull.comments.push({ id: 7000 + pull.comments.length, body: String(body.content ?? ""), author: body.author ?? "a-colleague", ...(body.path ? { path: body.path, line: body.line } : {}) });
    return json(res, 200, pull);
  }
  if (parts[2] === "builds") {
    const sha = shaOf(pull) ?? "";
    // A pipeline in Azure DevOps that builds this repository, or a run of the workflow in GitHub Actions.
    if (body.kind === "pipelines") builds.unshift({ id: 100 + builds.length, project: body.project ?? "Source", pullRequestId: pull.number, result: body.result ?? "failed", sourceSha: sha, error: body.error ?? "a test failed", github: `${pull.owner}/${pull.repo}` });
    else actionRuns.push({ id: 9000 + actionRuns.length, job: 9500 + actionRuns.length, pull: pull.number, sha, result: body.result ?? "failure", error: body.error ?? "a test failed", at: new Date().toISOString() });
    return json(res, 200, { ok: true });
  }
  if (parts[2] === "merge") {
    pull.state = "closed";
    pull.merged = true;
    return json(res, 200, pull);
  }
  return json(res, 404, { message: "no such test endpoint" });
}

/** The stand-in for GitHub: git, the REST API, GraphQL, and the address a job's log is redirected to. */
async function github(req: IncomingMessage, res: ServerResponse, url: URL, parts: string[]): Promise<void> {
  if (!GITHUB_TOKEN) return json(res, 404, { message: "Not Found" });
  const header = req.headers.authorization ?? "";

  // A job's log, at an address that is signed by itself: no credential belongs on it.
  if (parts[0] === "github-logs") {
    githubSeen.logs += 1;
    if (header) githubSeen.logsWithCredential += 1;
    const ran = actionRuns.find((r) => r.job === Number(parts[1]));
    if (!ran || url.searchParams.get("sig") !== `signed-${ran.job}`) return json(res, 403, { message: "the signature does not fit" });
    res.writeHead(200, { "content-type": "text/plain" });
    return void res.end(`2026-01-05T10:00:00.0000000Z ##[group]Run npm test\n2026-01-05T10:00:01.0000000Z ${ran.error}\n2026-01-05T10:00:02.0000000Z ##[error]Process completed with exit code 1.\n2026-01-05T10:00:03.0000000Z Post job cleanup.\n`);
  }

  const basic = header.startsWith("Basic ") ? Buffer.from(header.slice(6), "base64").toString("utf8") : "";
  if (basic.slice(basic.indexOf(":") + 1) === PAT || header === `Bearer ${PAT}`) githubSeen.patOnGitHub += 1;

  // git: /github/<owner>/<repository>.git/..., with the token as the password.
  if (parts[0] === "github") {
    const [, owner, name, ...rest] = parts as [string, string, string, ...string[]];
    githubSeen.gitOverHttps += 1;
    if (basic !== `x-access-token:${GITHUB_TOKEN}`) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' });
      return void res.end("Bad credentials");
    }
    const repository = (name ?? "").replace(/\.git$/, "");
    if (!owner || !name?.endsWith(".git") || !GITHUB_REPOS.includes(`${owner}/${repository}`)) return json(res, 404, { message: "Not Found" });
    return gitBackend(req, res, owner, repository, rest.join("/"), url.search.slice(1));
  }

  if (header !== `Bearer ${GITHUB_TOKEN}`) return json(res, 401, { message: "Bad credentials" });
  const self = `https://${req.headers.host}`;

  // GraphQL: the one query the broker sends, for what people wrote on a pull request.
  if (parts[1] === "graphql" && req.method === "POST") {
    const asked = JSON.parse(await readBody(req)) as { variables?: { owner?: string; name?: string; number?: number } };
    const pull = githubPulls.find((p) => p.owner === asked.variables?.owner && p.repo === asked.variables?.name && p.number === asked.variables?.number);
    if (!pull) return json(res, 200, { data: { repository: { pullRequest: null } }, errors: [{ message: "Could not resolve to a PullRequest" }] });
    const node = (c: GitHubPull["comments"][number]) => ({ databaseId: c.id, body: c.body, createdAt: day(0), isMinimized: false, author: { __typename: "User", login: c.author } });
    return json(res, 200, { data: { repository: { pullRequest: {
      comments: { nodes: pull.comments.filter((c) => !c.path).map(node) },
      reviews: { nodes: [] },
      reviewThreads: { nodes: pull.comments.filter((c) => c.path).map((c) => ({ isResolved: false, path: c.path, line: c.line ?? null, comments: { nodes: [node(c)] } })) },
    } } } });
  }

  // /github-api/repos/<owner>/<repository>/...
  const [, repos, owner, repo, ...rest] = parts as [string, string, string, string, ...string[]];
  if (repos !== "repos" || !GITHUB_REPOS.includes(`${owner}/${repo}`)) return json(res, 404, { message: "Not Found" });
  const dir = gitDir(owner, repo);
  const shown = (pull: GitHubPull) => ({
    number: pull.number, state: pull.state, merged: pull.merged, draft: pull.draft, title: pull.title, body: pull.body, mergeable: true,
    html_url: `${self}/github/${owner}/${repo}/pull/${pull.number}`,
    head: { ref: pull.head, sha: shaOf(pull), repo: { full_name: `${owner}/${repo}` } }, base: { ref: pull.base },
    requested_reviewers: [], requested_teams: [],
  });
  const pullOf = (number: string | undefined) => githubPulls.find((p) => p.owner === owner && p.repo === repo && p.number === Number(number));

  if (rest[0] === "pulls" && rest.length === 1 && req.method === "POST") {
    const body = JSON.parse(await readBody(req)) as { title?: string; head?: string; base?: string; body?: string; draft?: boolean };
    try {
      run(dir, ["rev-parse", "--verify", `refs/heads/${body.head}`]);
      run(dir, ["rev-parse", "--verify", `refs/heads/${body.base}`]);
    } catch {
      return json(res, 422, { message: "Validation Failed", errors: [{ resource: "PullRequest", field: "head", code: "invalid" }] });
    }
    if (githubPulls.some((p) => p.owner === owner && p.repo === repo && p.head === body.head && p.state === "open")) return json(res, 422, { message: "Validation Failed", errors: [{ message: `A pull request already exists for ${owner}:${body.head}.` }] });
    const pull: GitHubPull = { number: 501 + githubPulls.length, owner, repo, head: String(body.head), base: String(body.base), title: String(body.title ?? ""), body: String(body.body ?? ""), draft: body.draft === true, state: "open", merged: false, comments: [] };
    githubPulls.push(pull);
    return json(res, 201, shown(pull));
  }
  if (rest[0] === "pulls" && rest.length === 1 && req.method === "GET") {
    const head = url.searchParams.get("head") ?? "";
    return json(res, 200, githubPulls.filter((p) => p.owner === owner && p.repo === repo && p.state === "open" && (!head || head === `${owner}:${p.head}`)).map(shown));
  }
  if (rest[0] === "pulls" && rest.length === 2 && req.method === "GET") {
    const pull = pullOf(rest[1]);
    return pull ? json(res, 200, shown(pull)) : json(res, 404, { message: "Not Found" });
  }
  if (rest[0] === "pulls" && rest[2] === "reviews" && req.method === "GET") return pullOf(rest[1]) ? json(res, 200, []) : json(res, 404, { message: "Not Found" });
  // A comment in the pull request's conversation, as the broker posts a review's outcome.
  if (rest[0] === "issues" && rest[2] === "comments" && req.method === "POST") {
    const pull = pullOf(rest[1]);
    if (!pull) return json(res, 404, { message: "Not Found" });
    const body = JSON.parse(await readBody(req)) as { body?: string };
    pull.comments.push({ id: 7000 + pull.comments.length, body: String(body.body ?? ""), author: "the-factory" });
    return json(res, 201, { id: pull.comments.at(-1)!.id });
  }
  // One branch by its whole name, and a new one: never an update of one that is there.
  if (rest[0] === "git" && rest[1] === "ref" && rest[2] === "heads" && rest.length > 3 && req.method === "GET") {
    const ref = `refs/heads/${rest.slice(3).join("/")}`;
    try {
      return json(res, 200, { ref, object: { type: "commit", sha: run(dir, ["rev-parse", "--verify", ref]).trim() } });
    } catch {
      return json(res, 404, { message: "Not Found" });
    }
  }
  if (rest[0] === "git" && rest[1] === "refs" && rest.length === 2 && req.method === "POST") {
    const body = JSON.parse(await readBody(req)) as { ref?: string; sha?: string };
    if (!/^refs\/heads\/[A-Za-z0-9._\/-]+$/.test(body.ref ?? "") || !/^[0-9a-f]{40}$/.test(body.sha ?? "")) return json(res, 422, { message: "Validation Failed" });
    try {
      run(dir, ["cat-file", "-e", `${body.sha}^{commit}`]);
      // All zeros: the branch must not be there yet.
      run(dir, ["update-ref", body.ref!, body.sha!, "0".repeat(40)]);
    } catch {
      return json(res, 422, { message: "Reference already exists" });
    }
    return json(res, 201, { ref: body.ref, object: { sha: body.sha } });
  }
  // GitHub Actions: the runs on a commit, a run's jobs, what a job annotated, and its log by way of a redirect.
  if (rest[0] === "actions" && rest[1] === "runs" && rest.length === 2 && req.method === "GET") {
    const sha = url.searchParams.get("head_sha");
    return json(res, 200, { workflow_runs: actionRuns.filter((r) => r.sha === sha && pullOf(String(r.pull))).map((r) => ({ id: r.id, name: "CI", workflow_id: 1, created_at: r.at })) });
  }
  if (rest[0] === "actions" && rest[1] === "runs" && rest[3] === "jobs" && req.method === "GET") {
    const ran = actionRuns.find((r) => r.id === Number(rest[2]));
    if (!ran) return json(res, 404, { message: "Not Found" });
    return json(res, 200, { jobs: [{
      id: ran.job, name: "test", status: "completed", conclusion: ran.result, html_url: `${self}/github/${owner}/${repo}/actions/runs/${ran.id}/job/${ran.job}`,
      steps: [{ name: "Set up job", conclusion: "success", number: 1 }, { name: "Run npm test", conclusion: ran.result, number: 2 }],
    }] });
  }
  if (rest[0] === "check-runs" && rest[2] === "annotations" && req.method === "GET") {
    const ran = actionRuns.find((r) => r.job === Number(rest[1]));
    return json(res, 200, ran && ran.result === "failure" ? [{ path: "src/App/Program.cs", start_line: 1, annotation_level: "failure", message: ran.error }] : []);
  }
  if (rest[0] === "actions" && rest[1] === "jobs" && rest[3] === "logs" && req.method === "GET") {
    if (!actionRuns.some((r) => r.job === Number(rest[2]))) return json(res, 404, { message: "Not Found" });
    res.writeHead(302, { location: `${self}/github-logs/${rest[2]}?sig=signed-${rest[2]}` });
    return void res.end();
  }
  // What other apps reported on a commit: nothing here.
  if (rest[0] === "commits" && rest[2] === "check-runs" && req.method === "GET") return json(res, 200, { total_count: 0, check_runs: [] });
  json(res, 404, { message: "Not Found" });
}

function feed(req: IncomingMessage, res: ServerResponse, parts: string[]): void {
  const [org, project, packaging, feedName, protocol, v3, ...rest] = parts;
  if (org !== ORG || packaging !== "_packaging" || protocol !== "nuget" || v3 !== "v3" || !project || !feedName) return json(res, 404, { message: "not a feed" });
  const name = feedName.split("@")[0]!;
  if (!FEEDS.includes(`${project}/${name}`.toLowerCase())) return json(res, 404, { message: `VS800075: The feed ${name} does not exist` });
  if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { message: "the fake feed is read only" });
  const base = `${PUBLIC_PKGS}/${encodeURIComponent(project)}/_packaging/${feedName}/nuget/v3`;
  const path = rest.join("/").toLowerCase();
  const id = PACKAGE_ID.toLowerCase();
  if (path === "index.json") {
    return json(res, 200, { version: "3.0.0", resources: [{ "@id": `${base}/flat2/`, "@type": "PackageBaseAddress/3.0.0" }] });
  }
  if (path === `flat2/${id}/index.json`) return json(res, 200, { versions: [PACKAGE_VERSION] });
  if (path === `flat2/${id}/${PACKAGE_VERSION}/${id}.${PACKAGE_VERSION}.nupkg`) {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": NUPKG.length });
    return void res.end(req.method === "HEAD" ? undefined : NUPKG);
  }
  if (path === `flat2/${id}/${PACKAGE_VERSION}/${id}.nuspec`) {
    res.writeHead(200, { "content-type": "application/xml" });
    return void res.end(NUSPEC);
  }
  json(res, 404, { message: "not found in the fake feed" });
}

createServer({ key: readFileSync("/tls/tls.key"), cert: readFileSync("/tls/tls.crt") }, (req, res) => {
  handle(req, res).catch((error: Error) => json(res, 500, { message: error.message }));
}).listen(8443, () => console.log("fake Azure DevOps listening on 8443"));
