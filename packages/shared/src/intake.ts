/**
 * Automatic intake: which tickets become goals by themselves, and in which
 * repository. Pure.
 */
import type { FactoryConfig } from "./config.ts";
import type { Ticket } from "./types.ts";
import { QUESTION_OPENS } from "./workItemQuestion.ts";

/**
 * Where a ticket goes when it carries the intake tag: the repository named in
 * the tag (`factory:orders-api`), else the one set for intake, else the only
 * one there is. Undefined when the ticket is not tagged for intake at all.
 */
export function intakeTarget(ticket: Pick<Ticket, "tags" | "done" | "matched">, config: FactoryConfig): { repoId: string } | { skip: string } | undefined {
  const intake = config.azureDevOps.tickets.intake;
  if (!intake || ticket.done || !ticket.matched) return undefined;
  const tag = intake.tag.toLowerCase();
  const found = ticket.tags.map((t) => t.trim().toLowerCase()).filter((t) => t === tag || t.startsWith(`${tag}:`));
  if (found.length === 0) return undefined;
  // Every repository, wherever it is (written out here: config.ts reads files, and the board imports this module).
  const repos = [...config.azureDevOps.repos, ...config.github.repos];
  const named = found.find((t) => t.startsWith(`${tag}:`))?.slice(tag.length + 1);
  if (named !== undefined) {
    const repo = repos.find((r) => r.id.toLowerCase() === named);
    return repo ? { repoId: repo.id } : { skip: `its tag names the repository "${named}", which is not in factory.yaml` };
  }
  if (intake.repo) return { repoId: intake.repo };
  if (repos.length === 1) return { repoId: repos[0]!.id };
  return { skip: `the tag does not say which repository (use "${intake.tag}:<repository id>", or set tickets.intake.repo)` };
}

/** What is written on the work item when its goal reaches a moment, as plain text. */
export function writeBackComment(moment: "started" | "prOpen" | "merged", prUrl?: string): string {
  if (moment === "started") return "The factory started working on this.";
  if (moment === "prOpen") return `The factory opened a draft pull request for this${prUrl ? `: ${prUrl}` : "."}`;
  return `The pull request for this was merged${prUrl ? `: ${prUrl}` : "."}`;
}

/** Whether a comment on a work item is one the factory wrote itself, so that it is not read back as an answer. */
export function ownComment(text: string): boolean {
  const start = text.trimStart();
  return start.startsWith(QUESTION_OPENS) || (["started", "prOpen", "merged"] as const).some((moment) => start.startsWith(writeBackComment(moment).replace(/[.:]$/, "")));
}
