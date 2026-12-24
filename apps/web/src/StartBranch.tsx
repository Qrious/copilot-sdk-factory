import type { FactoryInfo } from "./api";

export interface Start {
  branch: string;
  same: boolean;
  /** The start branch is not there yet: it is made for this task. */
  create: boolean;
  /** What it is made from: a branch or a commit. Empty: the default branch. */
  from: string;
  /** A name for the task's own branch. Empty: the name the branch pattern makes. */
  name: string;
  /** The branch the pull request goes into. Empty: where the task started. */
  target: string;
}

export const NO_START: Start = { branch: "", same: false, create: false, from: "", name: "", target: "" };

export interface StartBody { startBranch?: string; sameBranch?: boolean; createFrom?: string; branchName?: string; targetBranch?: string }

/** What goes to the API: nothing when the task starts where the repository's tasks always start. */
export function startBody(start: Start, defaultBranch = "main"): StartBody {
  const branch = start.branch.trim();
  return {
    ...(branch === "" ? {} : { startBranch: branch, ...(start.same ? { sameBranch: true } : {}), ...(start.create ? { createFrom: start.from.trim() || defaultBranch } : {}) }),
    ...(start.name.trim() !== "" && !(branch !== "" && start.same) ? { branchName: start.name.trim() } : {}),
    ...(start.target.trim() !== "" ? { targetBranch: start.target.trim() } : {}),
  };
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
/** Whether this task is built from an OpenSpec change, where the repository's goals are. Off is for a quick task that changes no behaviour worth a spec. */
export function ChangeChoice({ repo, value, onChange }: { repo: { openspec: boolean } | undefined; value: boolean; onChange: (on: boolean) => void }) {
  if (!repo?.openspec) return null;
  return (
    <fieldset className="choice">
      <label className="switch">
        <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
        Build from an OpenSpec change
      </label>
      <p className="field-hint">
        {value
          ? "A session that only reads drafts the proposal, the tasks and the spec deltas first, and the task is built from them."
          : "Off: the task is built as it is asked, with no change written into the branch."}
      </p>
    </fieldset>
  );
}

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
  const fallback = repo?.defaultBranch ?? "the default branch";
  // Where the pull request goes when nothing is said about it, and where it goes now.
  const usualTarget = branch === "" || value.same ? fallback : branch;
  const into = value.target.trim() || usualTarget;
  const own = !(branch !== "" && value.same);
  const from = value.from.trim() || fallback;
  const text = { spellCheck: false, autoCapitalize: "off", maxLength: 200 } as const;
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
        <label className="switch">
          <input type="checkbox" checked={value.create} onChange={(e) => onChange({ ...value, create: e.target.checked })} />
          This branch is not there yet: create it
        </label>
      )}
      {branch !== "" && value.create && (
        <input value={value.from} onChange={(e) => onChange({ ...value, from: e.target.value })} placeholder={`${fallback}, another branch, or a commit (all 40 characters)`} aria-label="Branch or commit to create it from" {...text} />
      )}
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
          ? `Left empty, the task starts from ${usual} and gets a branch and a pull request of its own${into === fallback ? "" : `, into ${into}`}.`
          : value.same
            ? `The commits are added to ${branch} and show in its open pull request. When it has none, a draft is opened into ${into}.`
            : `The task gets its own branch, cut from ${branch}, and a draft pull request into ${into}.`}
        {branch !== "" && value.create && ` The factory creates ${branch} at ${from} when you start the task. Nothing is created over a branch that is there.`}
      </p>
      <div className="branch-names">
        {own && (
          <label>
            Branch name
            <input value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} placeholder="From the branch pattern" aria-label="Name of the task's own branch" {...text} />
          </label>
        )}
        <label>
          Pull request into
          <input value={value.target} onChange={(e) => onChange({ ...value, target: e.target.value })} placeholder={usualTarget} aria-label="Branch the pull request goes into" {...text} />
        </label>
      </div>
    </fieldset>
  );
}
