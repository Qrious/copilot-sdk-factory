import type { FactoryStatus, Goal } from "@cf/shared/types";
import { STATUS, age, safeLink } from "./format.ts";
import { ReviewChip } from "./Review.tsx";

/**
 * Everything waiting on you. In a dark factory this is the main screen, and
 * it should get shorter. Today it holds pull requests to review, sessions
 * that ended without one, and a stop trigger; Phases 2 and 3 add the gates
 * (accepting a proposal or tasks) and parked permission requests.
 */
export function Inbox({ goals, status, now, onOpen }: { goals: Goal[]; status?: FactoryStatus; now: number; onOpen: (goalId: string) => void }) {
  const open = goals.filter((g) => g.status === "pr_open").sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  // A review the factory could not settle needs a decision before the pull request is worth reading.
  const heldReviews = open.filter((g) => g.review?.state === "held" && !g.followUp);
  const reviews = open.filter((g) => !heldReviews.includes(g));
  const fortnight = now - 14 * 86_400_000;
  const ended = goals
    .filter((g) => (g.status === "failed" || g.status === "stopped" || g.status === "no_changes") && Date.parse(g.updatedAt) >= fortnight)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const nothing = open.length === 0 && ended.length === 0 && !(status?.paused && status.by === "trigger");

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
              Review in Azure DevOps
            </a>
          )}
          <button onClick={() => onOpen(goal.id)}>{action}</button>
        </div>
      </li>
    );
  };

  return (
    <section className="page" aria-label="Inbox">
      <h2>Inbox</h2>
      <p className="muted">What is waiting on you. In a dark factory this list gets shorter.</p>
      {status?.paused && status.by === "trigger" && (
        <div className="inbox-card bad">
          <strong>The factory paused itself.</strong> {status.reason} Resume it from the header when you have looked.
        </div>
      )}
      {nothing && <p className="empty-state">Nothing is waiting on you.</p>}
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
          <ul className="inbox">{reviews.map((g) => row(g, "Open the conversation"))}</ul>
        </>
      )}
      {ended.length > 0 && (
        <>
          <h3>Sessions that ended without a pull request <span className="count">{ended.length}</span></h3>
          <p className="muted hint">From the last two weeks. Reply to try again, or leave them.</p>
          <ul className="inbox">{ended.map((g) => row(g, "Open and reply"))}</ul>
        </>
      )}
      <p className="muted hint inbox-later">
        Accepting proposals and tasks (Phase 2) and permission requests the agent parks for you (Phase 3) will show here too.
      </p>
    </section>
  );
}
