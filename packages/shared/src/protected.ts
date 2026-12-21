/**
 * Paths in a source repository that only a person changes: pipelines, the
 * specs, and the instructions an agent or a reviewer works under. The runner
 * refuses to write them, and a change that touches one is held for a person,
 * which the API checks again from the file list it got outside the pod.
 */
const PROTECTED_WRITES: Array<[RegExp, string]> = [
  [/^\.git(\/|$)/, "git's own files are changed with git commands, not written directly"],
  [/^(azure-pipelines[^/]*\.ya?ml|\.azuredevops\/|\.pipelines\/|\.github\/workflows\/)/, "pipeline definitions are protected"],
  [/^openspec\/specs\//, "the main specs change only when a change is archived"],
  // A session does not rewrite the instructions it is working under; a person
  // (or a separate step a person approves) changes them. Agents read these
  // files in any folder, so they are protected in any folder.
  [/(^|\/)(AGENTS\.md|CLAUDE\.md)$/i, "the agent's own instructions are changed by a person, not by the session that follows them"],
  [/^(REVIEW\.md|\.github\/copilot-instructions\.md|\.github\/instructions\/|\.github\/skills\/|\.github\/prompts\/|openspec\/config\.ya?ml)/i, "the agent's own instructions are changed by a person, not by the session that follows them"],
];

/** Why a path may only be changed by a person, when it is one of those. `rel` is relative to the repository's root. */
export function protectedPath(rel: string): string | undefined {
  return PROTECTED_WRITES.find(([pattern]) => pattern.test(rel))?.[1];
}
