import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import { HttpError, log } from "@cf/shared";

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
const ANNOUNCE = { "upload-pack": "001e# service=git-upload-pack\n0000", "receive-pack": "001f# service=git-receive-pack\n0000" };

/** One request of git's smart HTTP protocol, answered by git itself from a repository on the broker's own disk. */
export interface Served {
  service: "upload-pack" | "receive-pack";
  /** The list of branches, and not the fetch or push itself. */
  advertise: boolean;
  /** What git runs with, whole: nothing else of the broker's environment reaches it. */
  env: Record<string, string>;
  /** Settings for this one command. */
  config?: string[];
  /** The start of the request, when the broker has read it already. */
  first?: Buffer;
  /** Who is named when it goes wrong. */
  what: string;
  /** The longest git may take, in milliseconds. After that it is stopped, with everything it started. */
  deadline?: number;
}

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
  return serveRepository(req, res, dir, { service: "upload-pack", advertise, env: gitEnv(), config: ["safe.directory=*"], what: "the local repository", deadline: advertise ? LIST_WITHIN : FETCH_WITHIN });
}

/** How long one request may take: listing the branches, and a fetch (a first clone of a large repository). */
export const LIST_WITHIN = 2 * 60_000;
export const FETCH_WITHIN = 30 * 60_000;
/** As many git processes as the broker answers sessions with at once, over every repository it serves from its own disk. */
const MOST_SERVING = 16;
let serving = 0;

/** Answers one request from a repository on the broker's disk: git reads the request and writes the answer. */
export async function serveRepository(req: IncomingMessage, res: ServerResponse, dir: string, served: Served): Promise<void> {
  if (serving >= MOST_SERVING) throw new HttpError(503, "The broker is answering as many git requests as it takes at once. Try again in a moment");
  serving += 1;
  try {
    await answer(req, res, dir, served);
  } finally {
    serving -= 1;
  }
}

function answer(req: IncomingMessage, res: ServerResponse, dir: string, { service, advertise, env, config = [], first, what, deadline }: Served): Promise<void> {
  const args = [...config.flatMap((setting) => ["-c", setting]), service, "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), dir];
  return new Promise((resolve, reject) => {
    // With a deadline git leads a process group of its own, so that what it started (a hook, and what the hook runs) stops with it.
    const child = spawn("git", args, { env, stdio: ["pipe", "pipe", "pipe"], detached: deadline !== undefined });
    let started = false;
    let settled = false;
    let ended = false;
    let late = false;
    let problem = "";
    const stop = () => {
      if (ended) return;
      try {
        if (deadline !== undefined && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill();
      } catch { /* it ended by itself just now */ }
    };
    const timer = deadline === undefined ? undefined : setTimeout(() => { late = true; stop(); }, deadline);
    const start = () => {
      if (started) return;
      started = true;
      res.writeHead(200, { "content-type": `application/x-git-${service}-${advertise ? "advertisement" : "result"}`, "cache-control": "no-cache" });
      if (advertise) res.write(ANNOUNCE[service]);
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      if (started) {
        res.destroy();
        resolve();
      } else reject(new HttpError(502, message));
    };
    child.on("error", (error) => { ended = true; clearTimeout(timer); fail(`The broker could not run git for ${what}: ${error.message}`); });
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
      ended = true;
      clearTimeout(timer);
      if (late) return fail(`git took longer on ${what} than the broker waits (${Math.round((deadline ?? 0) / 60_000)} minutes), and was stopped`);
      if (code !== 0) {
        // What git said can name folders of the broker: it goes to the broker's log, and the session gets the fact.
        if (!started) log("git failed", { what, service, said: problem.trim().split("\n")[0]?.slice(0, 300) || `exit code ${code}` });
        return fail(`git could not read ${what}. The broker's log says why`);
      }
      if (settled) return;
      settled = true;
      start();
      res.end();
      resolve();
    });
    res.on("close", stop);
    child.stdin.on("error", () => { /* git stopped reading: its exit code says why */ });
    if (advertise) child.stdin.end();
    else if (first) {
      // The broker read the start to see what the push updates: git gets it first, then the rest.
      child.stdin.write(first);
      req.pipe(child.stdin);
      req.resume();
    } else if (req.headers["content-encoding"] === "gzip") req.pipe(createGunzip()).on("error", () => child.kill()).pipe(child.stdin);
    else req.pipe(child.stdin);
  });
}
