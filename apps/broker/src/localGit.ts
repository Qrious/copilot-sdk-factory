import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import { HttpError } from "@cf/shared";

/**
 * Repositories alongside that come from a clone on the factory's own machine
 * (`alongside: [{ local: <folder> }]`), for changes a person cannot push to
 * Azure DevOps. The folder of clones is mounted read only; git itself answers
 * the fetch, and no credential is involved. Only committed work is served.
 */

const FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The clone's folder under the local-repos folder, or undefined when there is no git repository by that name. */
export function localRepoDir(root: string, name: string): string | undefined {
  if (!FOLDER.test(name)) return undefined;
  const dir = join(root, name);
  const worktree = existsSync(join(dir, ".git", "HEAD"));
  const bare = existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects"));
  return worktree || bare ? dir : undefined;
}

/**
 * What git runs with: nothing of the broker's own environment, which holds
 * the credentials, and no system or user configuration.
 */
function gitEnv(): Record<string, string> {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: "/nonexistent" };
}

/** The line git's smart HTTP protocol puts before the list of branches. */
const ANNOUNCE = "001e# service=git-upload-pack\n0000";

/**
 * Answers one fetch request (the list of branches, or the pack) from a local
 * clone. `upstreamPath` comes from `gitUpstreamPath` with `readOnly`, so it is
 * one of the two fetch requests and never a push.
 */
export function serveLocalGit(req: IncomingMessage, res: ServerResponse, dir: string, upstreamPath: string): Promise<void> {
  const advertise = upstreamPath.startsWith("/info/refs");
  if (!advertise && upstreamPath !== "/git-upload-pack") return Promise.reject(new HttpError(403, "Repositories alongside are read only: only git fetch is answered"));
  // The clone belongs to the person, not to the broker's user, which git would
  // otherwise refuse. The folder is the one named in factory.yaml, nothing else.
  const args = ["-c", "safe.directory=*", "upload-pack", "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), dir];
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { env: gitEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let started = false;
    let settled = false;
    let problem = "";
    const start = () => {
      if (started) return;
      started = true;
      res.writeHead(200, { "content-type": `application/x-git-upload-pack-${advertise ? "advertisement" : "result"}`, "cache-control": "no-cache" });
      if (advertise) res.write(ANNOUNCE);
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      if (started) {
        res.destroy();
        resolve();
      } else reject(new HttpError(502, message));
    };
    child.on("error", (error) => fail(`The broker could not run git for a local repository: ${error.message}`));
    child.stderr.on("data", (chunk: Buffer) => { if (problem.length < 500) problem += chunk.toString("utf8"); });
    // The headers wait for git's first output, so a repository git cannot read is an error, not an empty answer.
    child.stdout.once("readable", () => {
      const first = child.stdout.read() as Buffer | null;
      if (first === null) return;
      start();
      res.write(first);
      child.stdout.pipe(res, { end: false });
    });
    child.on("close", (code) => {
      if (code !== 0) return fail(`git could not read the local repository: ${problem.trim().split("\n")[0]?.slice(0, 200) || `exit code ${code}`}`);
      if (settled) return;
      settled = true;
      start();
      res.end();
      resolve();
    });
    res.on("close", () => child.kill());
    child.stdin.on("error", () => { /* git stopped reading: its exit code says why */ });
    if (advertise) child.stdin.end();
    else if (req.headers["content-encoding"] === "gzip") req.pipe(createGunzip()).on("error", () => child.kill()).pipe(child.stdin);
    else req.pipe(child.stdin);
  });
}
