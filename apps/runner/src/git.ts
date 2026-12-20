import { execFile } from "node:child_process";

export interface GitOutput {
  stdout: string;
  stderr: string;
}

export function git(cwd: string, args: string[], timeoutMs = 10 * 60_000): Promise<GitOutput> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git ${args[0]} failed: ${(stderr || error.message).trim().slice(0, 1000)}`));
      else resolve({ stdout, stderr });
    });
  });
}
