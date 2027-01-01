import { CRITERION_LABEL, acceptanceCriteria, criteriaSummary, type CriterionStatus } from "@cf/shared/criteria";
import { kindText } from "@cf/shared/taskKind";
import { useState } from "react";
import { FINAL_STATUSES, type Goal, type SessionEvent } from "@cf/shared/types";
import { PlanDiagram } from "./Diagram.tsx";
import { Chat } from "./Chat.tsx";
import { ReviewPanel } from "./Review.tsx";
import { safeLink, usageText } from "./format.ts";
import { lineSegments, lineStatus, stageNotes } from "./line.ts";
import { setAutoFix, type FactoryInfo } from "./api.ts";

const isClosed = (goal: Goal) => FINAL_STATUSES.includes(goal.status);

/** Auto-fix on a goal that is already there: the same switch as in the start form, kept on the goal. */
function AutoFixSwitch({ goal }: { goal: Goal }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const on = goal.autoFix === true;
  const change = (next: boolean) => {
    setBusy(true);
    setProblem("");
    // The goal itself comes back over the board's live connection.
    setAutoFix(goal.id, next).catch((e: Error) => setProblem(e.message)).finally(() => setBusy(false));
  };
  return (
    <>
      <label className="switch inline">
        <input type="checkbox" checked={on} disabled={busy} onChange={(e) => change(e.target.checked)} />
        {on ? "On: conflicts are rebased away and failed builds answered" : "Off: a conflict or a failed build waits for you"}
      </label>
      {problem && <span className="field-error"> {problem}</span>}
    </>
  );
}

const STEPS = [
  { id: "check", title: "Check" },
  { id: "build", title: "Build" },
  { id: "review", title: "AI review" },
  { id: "yours", title: "Yours" },
] as const;

/** Where the goal is between the backlog and your pull request, and what it is doing now. */
function Stages({ goal }: { goal: Goal }) {
  const segments = lineSegments(goal);
  const notes = stageNotes(goal);
  const now = lineStatus(goal);
  const sessions = goal.sessions ?? 0;
  return (
    <section className="card stages" aria-label="Where this goal stands">
      <ol>
        {STEPS.map((step, i) => (
          <li key={step.id} className={segments[i]} aria-current={segments[i] !== "ok" && segments[i] !== "todo" ? "step" : undefined}>
            <i aria-hidden="true" />
            <strong>{step.title}</strong>
            <span className="muted">{notes[step.id]}</span>
          </li>
        ))}
      </ol>
      <div className="stages-now">
        <span><strong>Now:</strong> <span className={`line-status ${now.tone}`}>{now.text}</span></span>
        <span className="muted">{[`${sessions} session${sessions === 1 ? "" : "s"}`, usageText(goal.usage)].filter(Boolean).join(" · ")}</span>
      </div>
    </section>
  );
}

const MARK: Record<CriterionStatus, string> = { met: "M3.5 8.5l3 3 6-7", unsure: "M8 3.5v5.5M8 12v.5", not_met: "M4.5 4.5l7 7M11.5 4.5l-7 7" };

/** What done means for this goal, and, once it was reviewed, whether the change does it. */
function Criteria({ goal }: { goal: Goal }) {
  const plan = goal.plan;
  const criteria = acceptanceCriteria(goal);
  // Held against the text, so that a criterion that changed since the review shows no mark.
  const results = (goal.review?.criteria ?? []).filter((result) => criteria.includes(result.text));
  return (
    <section className="card side-card">
      <div className="side-head">
        <h2>Acceptance criteria</h2>
        {criteria.length > 0 && <span className="muted">{plan?.criteria?.length ? "from the readiness check" : "from the work item"}</span>}
      </div>
      {results.length > 0 && <p className="criteria-sum">{criteriaSummary(results)} <span className="muted">at the last AI review</span></p>}
      {criteria.length > 0 ? (
        <ul className="criteria">
          {criteria.map((criterion, i) => {
            const result = results.find((r) => r.text === criterion);
            return (
              <li key={i} className={result?.status}>
                {result ? <svg viewBox="0 0 16 16" role="img" aria-label={CRITERION_LABEL[result.status]}><path d={MARK[result.status]} /></svg> : <i aria-hidden="true" />}
                <span>
                  {criterion}
                  {result && <span className="criterion-note">{result.status !== "met" && <strong>{CRITERION_LABEL[result.status]}. </strong>}{result.note}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="muted">
          {goal.readiness
            ? `None recorded by a check. The work item was ${goal.readiness.level} when this started: ${goal.readiness.notes.join(", ")}.`
            : "None recorded. They are in the task itself, or it was built as it was asked."}
        </p>
      )}
      {plan && plan.steps.length > 0 && (
        <details className="plan-steps">
          <summary>The plan · {plan.steps.length} step{plan.steps.length === 1 ? "" : "s"} · {plan.files.length} file{plan.files.length === 1 ? "" : "s"}</summary>
          {plan.kind && <p><strong>{kindText(plan.kind)}.</strong> {plan.kind.reason}</p>}
          {plan.summary && <p>{plan.summary}</p>}
          <PlanDiagram plan={plan} />
          <ol className="plan-list">{plan.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
        </details>
      )}
    </section>
  );
}

/**
 * One goal: where it stands, the conversation with its sessions as the main
 * thing, and beside it what done means, the AI review and the details.
 */
export function GoalScreen({ goal, events, maxFollowUps, models, info, onStop, onRemove, onReply }: { goal: Goal; events: SessionEvent[]; maxFollowUps: number; models: FactoryInfo["models"]; info?: FactoryInfo; onStop: () => void; onRemove: () => void; onReply: (text: string, saveAsInstruction?: string, model?: string) => Promise<unknown> }) {
  const pr = safeLink(goal.prUrl);
  const [details, setDetails] = useState(false);
  const status = lineStatus(goal);
  return (
    <main className="goal-page" aria-label="Goal">
      <div className="goal-head">
        <div className="goal-title">
          <a href="#/work">Back to the line</a>
          <h1>{goal.title}</h1>
          <span className="muted mono">
            {[goal.workItemId !== undefined ? `#${goal.workItemId}` : undefined, goal.repoId, `model ${goal.model ?? models.default}`, `branch ${goal.branch}`].filter(Boolean).join(" · ")}
          </span>
        </div>
        <div className="goal-actions">
          {pr && <a className="button" href={pr} target="_blank" rel="noreferrer">Open pull request</a>}
          {(goal.status === "running" || goal.status === "queued") && (
            <button className="danger" onClick={onStop}>{goal.status === "running" ? "Stop session" : "Remove from queue"}</button>
          )}
          {isClosed(goal) && (
            <button onClick={onRemove} title="Takes it off the line and out of Needs you. Metrics still counts it, and its pull request is left alone.">Remove from the line</button>
          )}
          <button aria-expanded={details} onClick={() => setDetails(!details)}>Details</button>
        </div>
      </div>

      <Stages goal={goal} />

      <div className="goal-body">
        <section className="card chat-card" aria-label="What it is doing">
          <div className="chat-card-head">
            <h2>What it is doing</h2>
            <span className={`line-status dot ${status.tone}`}>{status.text}</span>
          </div>
          <Chat goal={goal} events={events} maxFollowUps={maxFollowUps} models={models} info={info} onReply={onReply} />
        </section>
        <aside className="goal-side">
          {details && (
            <section className="card side-card meta">
              <div className="side-head"><h2>Details</h2></div>
        <dl>
          <dt>Repository</dt>
          <dd>{goal.repoId}</dd>
          {goal.startBranch && (
            <>
              <dt>Started from</dt>
              <dd>
                <code>{goal.startBranch}</code>
                {goal.sameBranch ? ", and continues on it" : ", on a branch of its own"}
                {goal.createFrom && (
                  <>
                    . Created for this task from <code>{/^[0-9a-f]{40}$/.test(goal.createFrom) ? goal.createFrom.slice(0, 10) : goal.createFrom}</code>
                  </>
                )}
              </dd>
            </>
          )}
          {goal.targetBranch && (
            <>
              <dt>Pull request into</dt>
              <dd><code>{goal.targetBranch}</code></dd>
            </>
          )}
          {!goal.reviewOnly && goal.status !== "merged" && goal.status !== "abandoned" && (
            <>
              <dt>Auto-fix</dt>
              <dd><AutoFixSwitch goal={goal} /></dd>
            </>
          )}
          {goal.noReview && (
            <>
              <dt>AI review</dt>
              <dd>Switched off for this task when it was started. Ask for one below when you want it.</dd>
            </>
          )}
          {goal.interactive && (
            <>
              <dt>Runs</dt>
              <dd>Interactive: its sessions stay open and wait for your messages</dd>
            </>
          )}
          <dt>Model</dt>
          <dd><code>{goal.model ?? models.default}</code>{goal.model ? "" : " (the factory's default)"}</dd>
          <dt>Branch</dt>
          <dd>
            <code>{goal.branch}</code>
          </dd>
          {goal.workItemId !== undefined && (
            <>
              <dt>Work item</dt>
              <dd>
                {safeLink(goal.workItemUrl) ? <a href={goal.workItemUrl} target="_blank" rel="noreferrer noopener">#{goal.workItemId}</a> : `#${goal.workItemId}`} {goal.workItemType}
                {goal.parentWorkItemId !== undefined && <span className="muted"> (in #{goal.parentWorkItemId})</span>}
              </dd>
            </>
          )}
          {goal.readiness && (
            <>
              <dt>Work item</dt>
              <dd>{goal.readiness.level[0]!.toUpperCase()}{goal.readiness.level.slice(1)} when it started: {goal.readiness.notes.join(", ")}</dd>
            </>
          )}
          <dt>Sessions</dt>
          <dd>{goal.sessions ?? 0}</dd>
          {usageText(goal.usage) && (
            <>
              <dt>Used so far</dt>
              <dd>{usageText(goal.usage)}</dd>
            </>
          )}
          {goal.prUrl && (
            <>
              <dt>Pull request</dt>
              <dd>{pr ? <a href={pr} target="_blank" rel="noreferrer">Open the pull request</a> : goal.prUrl}</dd>
            </>
          )}
        </dl>
            </section>
          )}
          <Criteria goal={goal} />
          <ReviewPanel goal={goal} />
        </aside>
      </div>
    </main>
  );
}
