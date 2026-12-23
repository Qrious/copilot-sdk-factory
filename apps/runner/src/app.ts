import { execFile } from "node:child_process";
import type { Assignment } from "@cf/shared";

/**
 * Setting up `factory-app` (apps/runner/bin/factory-app), the helper the
 * agent uses to start, check and stop the product, for example through an
 * Aspire AppHost. The runner passes the repository's run settings through
 * the environment, which the Copilot runtime and its commands inherit.
 */
export async function setUpApp(run: NonNullable<Assignment["run"]>, workRoot: string): Promise<void> {
  process.env.FACTORY_APP_COMMAND = run.command;
  process.env.FACTORY_APP_CWD = run.cwd === "." ? workRoot : `${workRoot}/${run.cwd}`;
  process.env.FACTORY_APP_READY = run.ready;
  process.env.FACTORY_APP_TIMEOUT = String(run.readyTimeout);
  // Aspire in a session: plain HTTP inside the pod (no developer certificate
  // to trust) and no login on the dashboard, which nobody outside can reach.
  process.env.ASPIRE_ALLOW_UNSECURED_TRANSPORT ??= "true";
  process.env.DOTNET_DASHBOARD_UNSECURED_ALLOW_ANONYMOUS ??= "true";
}

function run(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs }, (error, stdout, stderr) => (error ? reject(new Error((stderr || error.message).trim().slice(0, 400))) : resolve(stdout.trim())));
  });
}

/** Whether the session's Docker engine (started by the image's entrypoint) answers, as an event for the log. */
export async function dockerState(): Promise<[string, string]> {
  try {
    const version = await run("docker", ["info", "--format", "{{.ServerVersion}}"], 15_000);
    return ["runner.docker", `Docker ${version} is running in this session, for the containers the product or its tests start`];
  } catch (error) {
    return ["runner.error", `Docker is not running in this session, so containers the product or its tests need cannot start. It needs Sysbox; see /tmp/dockerd.log. (${error instanceof Error ? error.message : error})`];
  }
}

/** Stops the product if the agent left it running, so the pod can end cleanly. */
export async function stopApp(): Promise<void> {
  await run("factory-app", ["stop"], 30_000).catch(() => {});
}
