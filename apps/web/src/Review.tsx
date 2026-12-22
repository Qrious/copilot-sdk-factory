import { useState } from "react";
import type { Goal } from "@cf/shared/types";
import { requestReview } from "./api.ts";
import { findingLabel } from "@cf/shared/review";
import { answerText, reviewLine } from "./review.ts";

/** Where a goal's review stands, on a card and in lists. */
export function ReviewChip({ goal }: { goal: Goal }) {
  const line = reviewLine(goal);
  if (!line) return null;
  return <span className={`review-line ${line.tone}`}>{line.text}</span>;
}

/**
 * The review in a goal's detail panel: what was decided, why, and the open
 * findings as the reviewer wrote them. Text from a reviewer is shown as text.
 */
/** Asks for a review of the pull request as it is now: the first one, or a fresh one. */
function AskReview({ goal }: { goal: Goal }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (goal.status !== "pr_open") return null;
  const ask = async () => {
    setBusy(true);
    setError("");
    try {
      await requestReview(goal.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="review-ask">
      <button type="button" className="small" disabled={busy} onClick={ask} title="A separate, read-only AI session reviews the pull request as it is now. It approves and merges nothing.">
        {goal.review ? "Review again" : "Request a review"}
      </button>
      {error && <span className="bad">{error}</span>}
    </div>
  );
}

export function ReviewPanel({ goal }: { goal: Goal }) {
  const review = goal.review;
  const line = reviewLine(goal);
  if (!review || !line) {
    if (goal.status !== "pr_open") return null;
    return (
      <section className="review-panel" aria-label="Review">
        <div className="review-head"><span className="muted">No AI review of this pull request yet.</span></div>
        <AskReview goal={goal} />
      </section>
    );
  }
  return (
    <section className={`review-panel ${line.tone}`} aria-label="Review">
      <div className="review-head">
        <strong>{line.text}</strong>
        {review.head && <span className="muted"> · commit <code>{review.head.slice(0, 10)}</code></span>}
        {review.ruleVersion && <span className="muted" title="The version of the review rule that was used. A change to the rule changes this."> · rule <code>{review.ruleVersion}</code></span>}
      </div>
      {review.reason && (review.state === "held" || review.state === "passed") && <p className="review-reason">{review.reason[0]!.toUpperCase()}{review.reason.slice(1)}.</p>}
      {review.summary && <p className="muted">{review.summary}</p>}
      {review.findings.length > 0 && (
        <ul className="findings">
          {review.findings.map((finding) => (
            <li key={finding.id}>
              <span className="chip">{finding.id}</span> <span className="finding-class">{findingLabel(finding.class)}</span>
              <span className="finding-text">{finding.text}</span>
              {answerText(finding) && <span className="finding-answer muted">{answerText(finding)}</span>}
            </li>
          ))}
        </ul>
      )}
      {review.state === "held" && <p className="muted hint">Reply below to send the author back in, or review the pull request yourself. The factory merges nothing.</p>}
      {review.state === "passed" && <p className="muted hint">This is a check by a separate AI session, not an approval. The pull request is still a draft for you to review.</p>}
      <AskReview goal={goal} />
    </section>
  );
}
