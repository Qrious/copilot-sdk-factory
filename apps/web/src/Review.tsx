import { DESIGN_LABEL, type DesignReview } from "@cf/shared/design";
import { useEffect, useRef, useState } from "react";
import type { Goal } from "@cf/shared/types";
import { publishReview, requestReview, reviewPullRequest, type FactoryInfo } from "./api.ts";
import { ModelSelect } from "./Model.tsx";
import { RepoSelect } from "./RepoSelect.tsx";
import { findingLabel } from "@cf/shared/review";
import { answerText, stillOpenText, reviewLine } from "./review.ts";

/** Where a goal's review stands, on a card and in lists. */
export function ReviewChip({ goal }: { goal: Goal }) {
  const line = reviewLine(goal);
  if (!line) return null;
  return <span className={`review-line ${line.tone}`}>{line.text}</span>;
}

/**
 * The review on a goal's page: what was decided, why, and the open
 * findings as the reviewer wrote them. Text from a reviewer is shown as text.
 */
/** Starts a review of a pull request the factory did not open: a repository and the pull request's number or address. */
export function ReviewPullRequest({ info, onClose, onCreated }: { info: FactoryInfo; onClose: () => void; onCreated: (goal: Goal) => void }) {
  const [repoId, setRepoId] = useState(info.repos[0]?.id ?? "");
  const [pullRequest, setPullRequest] = useState("");
  // What a review runs with when nobody picks: the reviewer's own model if factory.yaml names one, else the default.
  const usual = info.review.model ?? info.models.default;
  const [model, setModel] = useState(usual);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setProblem(undefined);
    reviewPullRequest({ repoId, pullRequest, ...(model !== usual ? { model } : {}) }).then(onCreated, (e: Error) => {
      setProblem(e.message);
      setBusy(false);
    });
  };

  return (
    <dialog ref={dialog} onClose={onClose} className="dialog">
      <form onSubmit={submit}>
        <div className="dialog-head">
          <h2>Review a pull request</h2>
          <p className="muted">
            For a pull request somebody opened themselves. A separate session that only reads reviews it as it is now. The outcome stays on the board; nothing goes on the pull request unless you publish it. Nothing is built,
            pushed, approved or merged.
          </p>
        </div>
        <label>
          Repository
          <RepoSelect repos={info.repos} value={repoId} onChange={setRepoId} />
        </label>
        <label>
          Pull request
          <input className="mono" value={pullRequest} onChange={(e) => setPullRequest(e.target.value)} placeholder="1234" required autoFocus />
          <span className="field-hint">Its number, or its address (ending in /pullrequest/1234 in Azure DevOps, /pull/1234 on GitHub). It must be open and come from a branch of this repository.</span>
        </label>
        <label>
          Model
          <ModelSelect models={info.models} value={model} onChange={setModel} />
          <span className="field-hint">
            {model === usual
              ? info.review.model
                ? "The reviewer's own model (review.model in factory.yaml)."
                : "The factory's default model."
              : "Your pick for this review and any fresh one of this pull request."}
          </span>
        </label>
        <p className="field-hint">The pull request's title and description go to the model as what the change is for, with the diff.</p>
        {problem && (
          <p className="banner" role="alert">
            {problem}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !repoId}>
            {busy ? "Starting" : "Review it"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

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

/**
 * What a review of somebody else's pull request says there is yours to
 * choose: every finding is ticked to begin with, and nothing is posted until
 * you publish.
 */
function Publication({ goal, chosen, onChoose }: { goal: Goal; chosen: Set<string>; onChoose: (ids: Set<string>) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const review = goal.review!;
  const state = review.publication!.state;
  if (state === "published") {
    const count = review.publication!.findings?.length ?? 0;
    return <p className="muted hint">{count > 0 ? `On the pull request as a comment: ${count} of ${review.findings.length} finding${review.findings.length === 1 ? "" : "s"} (${review.publication!.findings!.join(", ")}).` : "The outcome is on the pull request as a comment."}</p>;
  }
  if (state === "kept") return <p className="muted hint">You published nothing of this review. The pull request has no comment from it.</p>;
  const send = (body: { findings: string[] } | { nothing: true }) => {
    setBusy(true);
    setError("");
    publishReview(goal.id, body).catch((e: Error) => setError(e.message)).finally(() => setBusy(false));
  };
  const total = review.findings.length;
  return (
    <div className="review-publish">
      <p className="hint">
        {total > 0 ? "Nothing is on the pull request yet. Untick what its author should not get, then publish the rest as one comment." : "Nothing is on the pull request yet. You can post the outcome as a comment."}
      </p>
      <div className="review-ask">
        <button type="button" className="small primary" disabled={busy || (total > 0 && chosen.size === 0)} onClick={() => send({ findings: [...chosen] })}>
          {total > 0 ? `Publish ${chosen.size} of ${total}` : "Publish the outcome"}
        </button>
        {total > 0 && (
          <button type="button" className="small" disabled={busy} onClick={() => onChoose(chosen.size === total ? new Set() : new Set(review.findings.map((f) => f.id)))}>
            {chosen.size === total ? "Untick all" : "Tick all"}
          </button>
        )}
        <button type="button" className="small" disabled={busy} onClick={() => send({ nothing: true })}>
          Publish nothing
        </button>
        {error && <span className="bad">{error}</span>}
      </div>
    </div>
  );
}

/** What was found about the design: where the change and the plan differ, and the design reviewer's notes. Advice, and shown as such. */
function Design({ design }: { design: DesignReview }) {
  return (
    <section className="design-notes" aria-label="Design">
      <strong>The design, for you to judge</strong>
      {design.summary && <p className="muted">{design.summary}</p>}
      {design.checks.length > 0 && (
        <ul className="findings">{design.checks.map((check) => <li key={check}><span className="finding-class">Plan and change</span><span className="finding-text">{check}</span></li>)}</ul>
      )}
      {design.notes.length > 0 && (
        <ul className="findings">
          {design.notes.map((note, i) => (
            <li key={i}>
              <span className="finding-class">{DESIGN_LABEL[note.about]}</span>{note.where && <code className="design-where">{note.where}</code>}
              <span className="finding-text">{note.text}</span>
            </li>
          ))}
        </ul>
      )}
      {design.problem ? <p className="muted">No design review: {design.problem}.</p> : design.summary && design.notes.length === 0 && <p className="muted">The design reviewer had no notes.</p>}
      <p className="muted hint">This is advice and changes nothing by itself. Reply with what you want changed.</p>
    </section>
  );
}

export function ReviewPanel({ goal }: { goal: Goal }) {
  const review = goal.review;
  const line = reviewLine(goal);
  // Which findings are ticked for publication; all of them, for each new review.
  const choosing = review?.publication?.state === "waiting";
  const round = `${review?.head ?? ""}:${review?.findings.map((f) => f.id).join(",") ?? ""}`;
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(review?.findings.map((f) => f.id)));
  useEffect(() => {
    setChosen(new Set(review?.findings.map((f) => f.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round]);
  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (!next.delete(id)) next.add(id);
    setChosen(next);
  };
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
            <li key={finding.id} className={choosing && !chosen.has(finding.id) ? "left-out" : undefined}>
              {choosing && <input type="checkbox" checked={chosen.has(finding.id)} onChange={() => toggle(finding.id)} aria-label={`Publish ${finding.id}`} />}
              <span className="chip">{finding.id}</span> <span className="finding-class">{findingLabel(finding.class)}</span>
              <span className="finding-text">{finding.text}</span>
              {stillOpenText(finding) && <span className="finding-answer">{stillOpenText(finding)}</span>}
              {answerText(finding) && <span className="finding-answer muted">{answerText(finding)}</span>}
            </li>
          ))}
        </ul>
      )}
      {review.minorGaps && review.minorGaps.length > 0 && (
        <details className="minor-gaps">
          <summary>{review.minorGaps.length} missing test{review.minorGaps.length === 1 ? "" : "s"}, for you to judge</summary>
          <p className="muted">Nothing was sent back for {review.minorGaps.length === 1 ? "it" : "these"}. Reply with the ones you want.</p>
          <ul>{review.minorGaps.map((gap) => <li key={gap}>{gap}</li>)}</ul>
        </details>
      )}
      {review.design && <Design design={review.design} />}
      {review.state === "held" && !goal.reviewOnly && <p className="muted hint">Reply below to send the author back in, or review the pull request yourself. The factory merges nothing.</p>}
      {review.state === "held" && goal.reviewOnly && <p className="muted hint">The factory did not open this pull request and changes nothing on it.</p>}
      {goal.reviewOnly && review.publication && goal.status === "pr_open" && <Publication goal={goal} chosen={chosen} onChoose={setChosen} />}
      {goal.reviewOnly && !review.publication && goal.status === "pr_open" && review.state !== "queued" && review.state !== "running" && <p className="muted hint">This review stays on the board: publishing on a pull request is off (<code>review.publish</code> in factory.yaml).</p>}
      {review.state === "passed" && <p className="muted hint">This is a check by a separate AI session, not an approval. The pull request is still a draft for you to review.</p>}
      <AskReview goal={goal} />
    </section>
  );
}
