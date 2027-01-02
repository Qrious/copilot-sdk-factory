import type { FactoryStatus, Goal } from "@cf/shared/types";
import type { FactoryInfo } from "./api.ts";
import { DraftCard } from "./Draft.tsx";
import { useState } from "react";
import { BuildButtons, NewTestsAsk } from "./NewTests.tsx";
import { acceptPlan, acceptUnmet, askOnWorkItem, decideBudget, rereadWorkItem, restoreNeed, sendFeedback } from "./api.ts";
import { QUESTION_LIMIT, questionDraft } from "@cf/shared/workItemQuestion";
import { STATUS, age, safeLink } from "./format.ts";
import { ReviewChip } from "./Review.tsx";
import { dismissKey, setAside, waitingLine, withReviewers } from "./needs.ts";
import { standingText } from "@cf/shared/prStanding";
import { Dismiss } from "./Line.tsx";
import { PlanDiagram } from "./Diagram.tsx";
import { PlanKind } from "./Kind.tsx";

/**
 * Everything waiting on you. In a dark factory this is the main screen, and
 * it should get shorter. Today it holds pull requests to review, sessions
 * that ended without one, and a stop trigger; Phases 2 and 3 add the gates
 * (accepting a proposal or tasks) and parked permission requests.
 */
export function Inbox({ goals: everything, status, now, info, onOpen, onChanged }: { goals: Goal[]; status?: FactoryStatus; now: number; info?: FactoryInfo; onOpen: (goalId: string) => void; onChanged?: () => void }) {
  const [busy, setBusy] = useState<string>();
  const [problem, setProblem] = useState<string>();
  // What you took off, with your reason: listed at the end, and left out of everything above it.
  const aside = setAside(everything);
  const goals = everything.filter((goal) => !aside.includes(goal));
  // Pull requests you published wait on their reviewers, not on you.
  const parked = withReviewers(goals);
  const dismiss = (goal: Goal) => <Dismiss need={{ goalId: goal.id, key: dismissKey(goal), title: goal.title }} />;
  // Comments people left on a pull request, which the agent has not been told yet.
  const commented = goals.filter((g) => (g.feedback?.pending.length ?? 0) > 0 && g.status !== "merged" && g.status !== "abandoned");
  // Goals no session works on until you have said something: a plan to accept, or questions about the task.
  // A session that asked and is still there comes first: it only waits a few minutes.
  const asking = (g: Goal) => g.status === "running" && g.question !== undefined && g.question.answer === undefined;
  const waiting = goals.filter((g) => g.status === "waiting" || asking(g)).sort((a, b) => Number(asking(b)) - Number(asking(a)) || a.updatedAt.localeCompare(b.updatedAt));
  const act = async (goal: Goal, dismiss: boolean, what: "feedback" | "plan" | "budget" | "unmet" = "feedback", newTests?: boolean) => {
    setBusy(goal.id);
    setProblem(undefined);
    try {
      if (what === "budget") await decideBudget(goal.id, !dismiss);
      else if (what === "unmet") await acceptUnmet(goal.id);
      else if (what === "plan") await acceptPlan(goal.id, newTests);
      else await sendFeedback(goal.id, dismiss);
      onChanged?.();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(undefined);
    }
  };
  const open = goals.filter((g) => g.status === "pr_open").sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  // A review the factory could not settle needs a decision before the pull request is worth reading.
  const heldReviews = open.filter((g) => g.review?.state === "held" && !g.followUp);
  const reviews = open.filter((g) => !heldReviews.includes(g) && !parked.includes(g));
  const fortnight = now - 14 * 86_400_000;
  const ended = goals
    .filter((g) => (g.status === "failed" || g.status === "stopped" || g.status === "no_changes") && Date.parse(g.updatedAt) >= fortnight)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const nothing = reviews.length === 0 && heldReviews.length === 0 && ended.length === 0 && commented.length === 0 && waiting.length === 0 && !(status?.paused && status.by === "trigger");

  const row = (goal: Goal, action: string) => {
    const pr = safeLink(goal.prUrl);
    return (
      <li key={goal.id} className="inbox-row">
        <div>
          <button className="link" onClick={() => onOpen(goal.id)}>{goal.title}</button>
          <span className="muted">
            {goal.repoId} · <span className={`status ${goal.status}`}>{STATUS[goal.status]}</span> · {age(goal.updatedAt, now)}
          </span>
          <ReviewChip goal={goal} />
          {goal.review?.state === "held" && goal.review.reason && <span className="inbox-summary">{goal.review.reason[0]!.toUpperCase()}{goal.review.reason.slice(1)}.</span>}
          {goal.summary && goal.status !== "pr_open" && <span className="inbox-summary">{goal.summary.split("\n")[0]}</span>}
        </div>
        <div className="inbox-actions">
          {pr && (
            <a href={pr} target="_blank" rel="noreferrer noopener">
              Review the pull request
            </a>
          )}
          <button onClick={() => onOpen(goal.id)}>{action}</button>
          {!parked.includes(goal) && dismiss(goal)}
        </div>
      </li>
    );
  };

  return (
    <section className="page" aria-label="Needs you">
      <h2>Needs you</h2>
      <p className="muted">What is waiting on you. In a dark factory this list gets shorter.</p>
      {status?.paused && status.by === "trigger" && (
        <div className="inbox-card bad">
          <strong>The factory paused itself.</strong> {status.reason} Resume it from the header when you have looked.
        </div>
      )}
      {nothing && <p className="empty-state">Nothing is waiting on you.</p>}
      {waiting.length > 0 && (
        <>
          <h3>Waiting for your answer <span className="count">{waiting.length}</span></h3>
          <p className="muted hint">No session works on these until you have answered. A reply goes to the next session; nothing is built in the meantime.</p>
          {problem && <p className="banner" role="alert">{problem}</p>}
          <ul className="inbox">
            {waiting.map((goal) => (
              <li key={goal.id} className="inbox-row feedback">
                <div>
                  <button className="link" onClick={() => onOpen(goal.id)}>{goal.title}</button>
                  <span className="muted">{goal.repoId} · {waitingLine(goal)} · {age(goal.updatedAt, now)}</span>
                  {goal.question && goal.question.answer === undefined && <div className="feedback-comments"><span className={goal.question.unmet ? "pre whole" : "pre"}>{goal.question.text}</span></div>}
                  {goal.waitingFor === "budget" && goal.budget?.reason && <div className="feedback-comments"><span>{goal.budget.reason[0]!.toUpperCase()}{goal.budget.reason.slice(1)}.</span></div>}
                  {goal.waitingFor === "draft" && goal.draft && <DraftCard goal={goal} info={info} onChanged={onChanged} onReply={() => onOpen(goal.id)} />}
                  {goal.waitingFor === "plan" && goal.plan && (
                    <div className="feedback-comments">
                      <PlanKind goal={goal} onChanged={onChanged} />
                      {goal.plan.summary && <span>{goal.plan.summary}</span>}
                      <PlanDiagram plan={goal.plan} />
                      {goal.plan.problem && goal.plan.state === "unclear" && <span>No usable answer yet: {goal.plan.problem}.</span>}
                      {goal.plan.proposal && (
                        <>
                          <span><strong>Why.</strong> {goal.plan.proposal.why}</span>
                          <ul className="plan-list">{goal.plan.proposal.changes.map((c, i) => <li key={i}>{c}</li>)}</ul>
                          {goal.plan.proposal.noSpecChange && <span className="muted">No change in behaviour: no spec delta.</span>}
                          {goal.plan.proposal.specs.map((delta) => (
                            <div key={delta.capability} className="spec-delta">
                              <span className="tag muted">{delta.capability}</span>
                              <ul className="plan-list">
                                {delta.requirements.map((req, i) => (
                                  <li key={i}>
                                    <strong>{req.change}: {req.name}.</strong> {req.text}
                                    {req.scenarios.map((sc, j) => <span key={j} className="muted scenario">{sc.name}: when {sc.when}, then {sc.then}</span>)}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ))}
                          <span><strong>Tasks</strong></span>
                        </>
                      )}
                      {goal.plan.questions.length > 0 && <ul className="plan-list">{goal.plan.questions.map((q, i) => <li key={i}><strong>{q}</strong></li>)}</ul>}
                      {goal.plan.steps.length > 0 && <ol className="plan-list">{goal.plan.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>}
                      {goal.plan.criteria && goal.plan.criteria.length > 0 && (
                        <>
                          <span><strong>Done when</strong></span>
                          <ul className="plan-list">{goal.plan.criteria.map((c, i) => <li key={i}>{c}</li>)}</ul>
                        </>
                      )}
                      <NewTestsAsk plan={goal.plan} />
                      {goal.workItemId !== undefined && <WorkItemAsk goal={goal} info={info} now={now} onChanged={onChanged} />}
                    </div>
                  )}
                </div>
                <div className="inbox-actions">
                  {goal.waitingFor === "budget" ? (
                    <>
                      <button disabled={busy === goal.id} onClick={() => void act(goal, true, "budget")}>Leave it</button>
                      <button disabled={busy === goal.id} onClick={() => void act(goal, false, "budget")}>Allow more</button>
                    </>
                  ) : goal.waitingFor === "draft" ? null : (
                    <button disabled={busy === goal.id} onClick={() => onOpen(goal.id)}>{goal.plan?.state === "unclear" || goal.waitingFor !== "plan" ? "Answer" : "Change the plan"}</button>
                  )}
                  {goal.question?.unmet && <button disabled={busy === goal.id} onClick={() => void act(goal, false, "unmet")}>Accept as it is</button>}
                  {goal.waitingFor === "plan" && (
                    <BuildButtons plan={goal.plan} disabled={busy === goal.id} onBuild={(newTests) => void act(goal, false, "plan", newTests)} />
                  )}
                  {dismiss(goal)}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {commented.length > 0 && (
        <>
          <h3>Comments on pull requests <span className="count">{commented.length}</span></h3>
          <p className="muted hint">What people wrote on the pull request. Send them and a session answers them on the same branch; nothing is sent until you do.</p>
          {problem && <p className="banner" role="alert">{problem}</p>}
          <ul className="inbox">
            {commented.map((goal) => (
              <li key={goal.id} className="inbox-row feedback">
                <div>
                  <button className="link" onClick={() => onOpen(goal.id)}>{goal.title}</button>
                  <span className="muted">{goal.repoId} · <span className={`status ${goal.status}`}>{STATUS[goal.status]}</span></span>
                  <ul className="feedback-comments">
                    {goal.feedback!.pending.map((comment) => (
                      <li key={comment.id}>
                        <span className="muted">{comment.author || "A reviewer"}{comment.file ? ` on ${comment.file}${comment.line ? `:${comment.line}` : ""}` : ""}</span>
                        <span className="pre">{comment.text}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="inbox-actions">
                  <button disabled={busy === goal.id} onClick={() => void act(goal, true)}>Put aside</button>
                  <button className="primary" disabled={busy === goal.id || goal.status !== "pr_open"} title={goal.status === "pr_open" ? undefined : "A session is still going"} onClick={() => void act(goal, false)}>Send to the agent</button>
                  {dismiss(goal)}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {heldReviews.length > 0 && (
        <>
          <h3>AI reviews held for you <span className="count">{heldReviews.length}</span></h3>
          <p className="muted hint">The reviewer and the author did not settle these. Reply to send the author back in, or review the pull request as it is.</p>
          <ul className="inbox">{heldReviews.map((g) => row(g, "Open the review"))}</ul>
        </>
      )}
      {reviews.length > 0 && (
        <>
          <h3>Pull requests to review <span className="count">{reviews.length}</span></h3>
          <ul className="inbox">{reviews.map((g) => row(g, "Open the goal"))}</ul>
        </>
      )}
      {ended.length > 0 && (
        <>
          <h3>Sessions that ended without a pull request <span className="count">{ended.length}</span></h3>
          <p className="muted hint">From the last two weeks. Reply to try again, or leave them.</p>
          <ul className="inbox">{ended.map((g) => row(g, "Open and reply"))}</ul>
        </>
      )}
      {parked.length > 0 && (
        <>
          <h3>With reviewers <span className="count">{parked.length}</span></h3>
          <p className="muted hint">Pull requests you published. They wait on somebody else and are not counted as needing you; one comes back when a reviewer asks for changes or approves.</p>
          <ul className="inbox quiet-list">
            {parked.map((goal) => (
              <li key={goal.id} className="inbox-row">
                <div>
                  <button className="link" onClick={() => onOpen(goal.id)}>{goal.title}</button>
                  <span className="muted">{goal.repoId} · {standingText(goal)} · {age(goal.updatedAt, now)}</span>
                </div>
                <div className="inbox-actions">
                  {safeLink(goal.prUrl) && <a href={safeLink(goal.prUrl)} target="_blank" rel="noreferrer noopener">Open pull request</a>}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {aside.length > 0 && (
        <>
          <h3>Set aside by you <span className="count">{aside.length}</span></h3>
          <p className="muted hint">What you took off Needs you, with your reason. Something new on the goal shows again by itself.</p>
          <ul className="inbox quiet-list">
            {aside.map((goal) => (
              <li key={goal.id} className="inbox-row">
                <div>
                  <button className="link" onClick={() => onOpen(goal.id)}>{goal.title}</button>
                  <span className="muted">{goal.repoId} · <span className={`status ${goal.status}`}>{STATUS[goal.status]}</span> · set aside, {age(goal.dismissed!.at, now)}</span>
                  <span className="inbox-summary">{goal.dismissed!.reason}</span>
                </div>
                <div className="inbox-actions">
                  <button disabled={busy === goal.id} onClick={() => { setBusy(goal.id); restoreNeed(goal.id).catch((error: Error) => setProblem(error.message)).finally(() => setBusy(undefined)); }}>Put back</button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="muted hint inbox-later">
        Accepting proposals and tasks (Phase 2) and permission requests the agent parks for you (Phase 3) will show here too.
      </p>
    </section>
  );
}

/**
 * The other way to answer what the readiness check left open: on the work item itself, where the next person
 * finds it too. You send the text; nothing goes to Azure DevOps by itself. Shown when factory.yaml allows it.
 */
function WorkItemAsk({ goal, info, now, onChanged }: { goal: Goal; info?: FactoryInfo; now: number; onChanged?: () => void }) {
  const [text, setText] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  if (!goal.plan) return null;
  const run = async (what: () => Promise<unknown>) => {
    setBusy(true);
    setProblem(undefined);
    try {
      await what();
      setText(undefined);
      onChanged?.();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const item = `${goal.workItemType ?? "work item"} ${goal.workItemId}`;
  return (
    <div className="item-ask">
      {goal.asked && <span className="muted">You asked on {item} {age(goal.asked.at, now)} ago.</span>}
      {text === undefined ? (
        <span className="item-ask-actions">
          {info?.tickets.ask && goal.plan.state === "unclear" && <button disabled={busy} onClick={() => setText(questionDraft(goal.plan!))}>{goal.asked ? "Ask again" : `Ask on ${item}`}</button>}
          <button disabled={busy} onClick={() => void run(() => rereadWorkItem(goal.id))} title="After the item was changed or answered in Azure DevOps">Read {item} again</button>
        </span>
      ) : (
        <>
          <label htmlFor={`ask-${goal.id}`}>This goes on {item} as a comment, as you leave it here:</label>
          <textarea id={`ask-${goal.id}`} rows={6} maxLength={QUESTION_LIMIT} value={text} onChange={(event) => setText(event.target.value)} />
          <span className="item-ask-actions">
            <button className="primary" disabled={busy || text.trim().length < 2} onClick={() => void run(() => askOnWorkItem(goal.id, text))}>Send to {item}</button>
            <button disabled={busy} onClick={() => setText(undefined)}>Cancel</button>
          </span>
        </>
      )}
      {problem && <span className="bad-text" role="alert">{problem}</span>}
    </div>
  );
}
