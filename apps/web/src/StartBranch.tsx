import type { FactoryInfo } from "./api";

export interface Start {
  branch: string;
  same: boolean;
}

export const NO_START: Start = { branch: "", same: false };

/** What goes to the API: nothing when the task starts where the repository's tasks always start. */
export function startBody(start: Start): { startBranch?: string; sameBranch?: boolean } {
  const branch = start.branch.trim();
  return branch === "" ? {} : { startBranch: branch, ...(start.same ? { sameBranch: true } : {}) };
}

/** The task's own switch for keeping its pull request mergeable and green without you. */
export function AutoFix({ value, onChange }: { value: boolean; onChange: (on: boolean) => void }) {
  return (
    <fieldset className="choice">
      <label className="switch">
        <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
        Auto-fix its pull request
      </label>
      <p className="field-hint">
        {value
          ? "The factory watches the pull request. When it conflicts with its target the branch is rebased without a model, and an agent is asked only where that stops. A failed build starts a session that fixes it."
          : "Off: a conflict or a failed build on the pull request waits for you."}
      </p>
    </fieldset>
  );
}

/**
 * Whether this task's change is reviewed by a separate session, on a
 * repository where that is on. It can only be switched off here; where review
 * is off for the repository there is nothing to choose, and nothing is shown.
 */
export function ReviewChoice({ repo, value, interactive, onChange }: { repo: { review: boolean } | undefined; value: boolean; interactive: boolean; onChange: (on: boolean) => void }) {
  if (!repo?.review) return null;
  return (
    <fieldset className="choice">
      <label className="switch">
        <input type="checkbox" checked={value && !interactive} disabled={interactive} onChange={(e) => onChange(e.target.checked)} />
        AI review of its change
      </label>
      <p className="field-hint">
        {interactive
          ? "No review follows a conversation by itself. You can ask for one on the goal."
          : value
            ? "A separate session that only reads reviews the change before it waits for you, and the author answers its findings."
            : "Off: the pull request waits for you as the session left it. You can still ask for a review on the goal."}
      </p>
    </fieldset>
  );
}

/** How the task is worked on: by the factory alone, or in a conversation with you. Its own choice for every task. */
export function Interactive({ value, onChange }: { value: boolean; onChange: (on: boolean) => void }) {
  return (
    <fieldset className="choice">
      <legend>How it runs</legend>
      <div className="segmented wide">
        <button type="button" className={value ? "" : "on"} aria-pressed={!value} onClick={() => onChange(false)}>By itself</button>
        <button type="button" className={value ? "on" : ""} aria-pressed={value} onClick={() => onChange(true)}>Interactive</button>
      </div>
      <p className="field-hint">
        {value
          ? "A conversation: the session stays open after each answer and waits for your next message, so you steer it step by step. It holds a session slot until you finish it or leave it idle."
          : "The session works the task through alone and ends with a draft pull request. A reply afterwards starts a new session."}
      </p>
    </fieldset>
  );
}

/**
 * The branch a task starts from, and whether it goes on on that branch.
 * Empty is the repository's own start: its default branch, or its base branch.
 */
export function StartBranch({ repo, value, onChange }: { repo: FactoryInfo["repos"][number] | undefined; value: Start; onChange: (start: Start) => void }) {
  const usual = repo?.baseBranch ?? repo?.defaultBranch ?? "the default branch";
  const branch = value.branch.trim();
  const into = repo?.defaultBranch ?? "the default branch";
  return (
    <fieldset className="choice">
      <legend>Start from</legend>
      <input
        value={value.branch}
        onChange={(e) => onChange({ ...value, branch: e.target.value })}
        placeholder={usual}
        aria-label="Branch to start from"
        spellCheck={false}
        autoCapitalize="off"
        maxLength={200}
      />
      {branch !== "" && (
        <div className="segmented wide">
          <button type="button" className={value.same ? "" : "on"} aria-pressed={!value.same} onClick={() => onChange({ ...value, same: false })}>
            A branch of its own
          </button>
          <button type="button" className={value.same ? "on" : ""} aria-pressed={value.same} onClick={() => onChange({ ...value, same: true })}>
            Continue on this branch
          </button>
        </div>
      )}
      <p className="field-hint">
        {branch === ""
          ? `Left empty, the task starts from ${usual} and gets a branch and a pull request of its own.`
          : value.same
            ? `The commits are added to ${branch} and show in its open pull request. When it has none, a draft is opened into ${into}.`
            : `The task gets its own branch, cut from ${branch}, and a draft pull request into ${branch}.`}
      </p>
    </fieldset>
  );
}
