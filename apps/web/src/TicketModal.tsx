import { RepoSelect } from "./RepoSelect.tsx";
import { AutoFix, Interactive, ReviewChoice, NO_START, StartBranch, startBody, type Start } from "./StartBranch.tsx";
import DOMPurify from "dompurify";
import { useEffect, useRef, useState } from "react";
import type { Goal, Ticket, TicketDetail, Tier } from "@cf/shared/types";
import { checkFirst, readiness, type Readiness, type ReadinessLevel } from "@cf/shared/readiness";
import { getTicket, startTicket, type FactoryInfo } from "./api.ts";
import { ModelSelect } from "./Model.tsx";
import { STATUS } from "./format.ts";

/**
 * A work item's details, read from Azure DevOps through the factory, in a
 * modal over the board. Azure DevOps stores descriptions and comments as
 * HTML; it is cleaned here before it is shown: no scripts, styles, forms or
 * images (images would need your Azure DevOps sign-in anyway), and links open
 * in a new tab.
 */

const ALLOWED_TAGS = ["p", "div", "span", "br", "b", "strong", "i", "em", "u", "s", "ul", "ol", "li", "a", "code", "pre", "blockquote", "h1", "h2", "h3", "h4", "table", "thead", "tbody", "tr", "th", "td", "hr"];

function clean(html: string): string {
  const safe = DOMPurify.sanitize(html, { ALLOWED_TAGS, ALLOWED_ATTR: ["href"], ALLOWED_URI_REGEXP: /^https?:\/\//i });
  // Every remaining link opens outside the board.
  const doc = new DOMParser().parseFromString(safe, "text/html");
  for (const a of doc.querySelectorAll("a")) {
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noreferrer noopener");
  }
  return doc.body.innerHTML;
}

function Html({ html }: { html: string }) {
  return <div className="ticket-html" dangerouslySetInnerHTML={{ __html: clean(html) }} />;
}

const date = (iso?: string) => (iso ? new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }) : "");
const safeLink = (url: string | undefined) => (url && /^https:\/\//.test(url) ? url : undefined);

/** The repository a ticket most likely belongs to: a factory:repo=<id> tag, else one in the ticket's project. */
export function guessRepo(ticket: Ticket, repos: FactoryInfo["repos"]): string {
  const tagged = ticket.tags.map((tag) => /^factory:repo=(.+)$/i.exec(tag)?.[1]).find((id) => id && repos.some((r) => r.id === id));
  return tagged ?? repos.find((r) => r.project.toLowerCase() === ticket.project.toLowerCase())?.id ?? repos[0]?.id ?? "";
}

const LEVEL: Record<ReadinessLevel, { verdict: string; tone: string; tell: string }> = {
  ready: { verdict: "Yes", tone: "ok", tell: "It says when it is done, so a session can be held to it." },
  thin: { verdict: "Not yet", tone: "warn", tell: "It says what is wanted, not when it is done. A session would decide that itself." },
  vague: { verdict: "No", tone: "bad", tell: "There is little to build from. Write it out in Azure DevOps first, or paste what you know as a request and have it drafted." },
};

/** What a goal from this item starts with: the readiness check, or building as it reads. */
function firstStep(info: FactoryInfo, repoId: string, tier: Tier, level: ReadinessLevel): { check: boolean; text: string } {
  const repo = info.repos.find((r) => r.id === repoId);
  if (repo?.openspec.includes(tier)) return { check: true, text: "A session that only reads drafts an OpenSpec change first. You accept it before anything is built." };
  if (repo?.plan || checkFirst(info.plan.workItems, level)) {
    return { check: true, text: "A session that only reads checks it first: it proposes acceptance criteria and asks what is unclear. A clear item goes on to building by itself; an unclear one waits for you under Needs you." };
  }
  return level === "ready"
    ? { check: false, text: "It is built as it reads. The readiness check is off for this repository." }
    : { check: false, text: "It is built as it reads, gaps and all: the readiness check is off for this repository. Set plan.workItems: unready in factory.yaml to have items like this checked first." };
}

/**
 * Ready for the factory? What the item's own fields say (readiness.ts), what a
 * goal from it starts with, and the start itself. How it starts is one line of
 * choices; the form behind it opens only when you want to change one.
 */
function StartSection({ ticket, result, info, goals, onStarted }: { ticket: Ticket; result?: Readiness; info: FactoryInfo; goals: Goal[]; onStarted: (goal: Goal) => void }) {
  const isTask = info.tickets.taskTypes.some((t) => t.toLowerCase() === ticket.type.toLowerCase());
  const existing = goals.find((g) => g.workItemId === ticket.id && ["queued", "running", "pr_open"].includes(g.status));
  const [repoId, setRepoId] = useState(() => guessRepo(ticket, info.repos));
  const [tier, setTier] = useState<Tier>(() => info.repos.find((r) => r.id === guessRepo(ticket, info.repos))?.defaultTier ?? "routine");
  const [start, setStart] = useState<Start>(NO_START);
  const [autoFix, setAutoFix] = useState(false);
  const [review, setReview] = useState(true);
  const [interactive, setInteractive] = useState(false);
  const [note, setNote] = useState("");
  const [model, setModel] = useState(info.models.default);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const repo = info.repos.find((r) => r.id === repoId);
  const level = result ? LEVEL[result.level] : undefined;
  const first = result ? firstStep(info, repoId, tier, result.level) : undefined;

  const verdict = result && level && (
    <>
      <p className={`verdict ${level.tone}`}>
        <strong>{level.verdict}</strong>
        <span>{result.notes.join(", ")}</span>
      </p>
      <p className="muted">{level.tell}</p>
      {result.criteria.length > 0 && (
        <>
          <h4>Done when</h4>
          <ul className="criteria">{result.criteria.map((criterion, i) => <li key={i}>{criterion}</li>)}</ul>
        </>
      )}
    </>
  );

  if (existing) {
    return (
      <section className="card ready-card">
        <h3>In the factory</h3>
        <p>
          <span className={`status ${existing.status}`}>{STATUS[existing.status]}</span>{" "}
          <button className="link" onClick={() => onStarted(existing)}>Open the goal</button>
        </p>
      </section>
    );
  }
  if (isTask && !info.tickets.startTasks) {
    return (
      <section className="card ready-card">
        <h3>Ready for the factory?</h3>
        {verdict}
        <p className="muted">
          Starting from a single task is off. Start its parent item, or set <code>tickets.startTasks: true</code> in factory.yaml.
        </p>
      </section>
    );
  }
  const chips = [
    repoId || "no repository",
    tier,
    model === info.models.default ? `model ${model}` : `model ${model} (picked)`,
    start.branch ? `from ${start.branch}` : `from ${repo?.baseBranch ?? repo?.defaultBranch ?? "the default branch"}`,
    interactive ? "as a conversation" : "runs by itself",
    review && repo?.review ? "AI review on" : "AI review off",
    autoFix ? "auto-fix on" : "auto-fix off",
  ];
  return (
    <section className="card ready-card">
      <h3>Ready for the factory?</h3>
      {verdict ?? <p className="muted">Reading the item…</p>}
      <form
        className="ready-form"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setProblem(undefined);
          startTicket(ticket.id, { repoId, tier, ...(model !== info.models.default ? { model } : {}), ...(note.trim() ? { note: note.trim() } : {}), ...startBody(start, repo?.defaultBranch), ...(autoFix ? { autoFix: true } : {}), ...(review ? {} : { review: false }), ...(interactive ? { interactive: true } : {}) }).then(onStarted, (err: Error) => {
            setProblem(err.message);
            setBusy(false);
          });
        }}
      >
        <h4>Starts as</h4>
        <div className="starts-as">
          <span className="chips">{chips.map((chip) => <span key={chip} className="chip">{chip}</span>)}</span>
          <button type="button" className="quiet" aria-expanded={changing} onClick={() => setChanging(!changing)}>{changing ? "Done" : "Change"}</button>
        </div>
        {changing && (
          <div className="start-form">
            <label>
              Repository
              <RepoSelect repos={info.repos} value={repoId} onChange={setRepoId} />
            </label>
            <label>
              Tier
              <select value={tier} onChange={(e) => setTier(e.target.value as Tier)}>
                <option value="exploration">Exploration</option>
                <option value="routine">Routine</option>
                <option value="critical">Critical</option>
              </select>
            </label>
            <label className="wide">
              Model
              <ModelSelect models={info.models} value={model} onChange={setModel} />
            </label>
            <div className="wide">
              <StartBranch repo={repo} value={start} onChange={setStart} />
              <Interactive value={interactive} onChange={setInteractive} />
              <AutoFix value={autoFix} onChange={setAutoFix} />
              <ReviewChoice repo={repo} value={review} interactive={interactive} onChange={setReview} />
            </div>
          </div>
        )}
        <label>
          {result && result.level !== "ready" ? "What the item does not say (optional)" : "Note for the agent (optional)"}
          <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder={result && result.level !== "ready" ? "What done means here, if you know it now" : "Anything the ticket does not say"} />
        </label>
        {first && <p className="muted first-step">{first.text}</p>}
        {problem && <p className="banner" role="alert">{problem}</p>}
        <div className="start-actions">
          <button className="primary" disabled={busy || !repoId}>
            {busy ? "Starting" : first?.check ? "Check and start" : result && result.level !== "ready" ? "Start anyway" : `Start ${isTask ? "this task" : "this item"}`}
          </button>
        </div>
      </form>
    </section>
  );
}

export function TicketModal({ ticket, info, goals, onClose, onStarted }: { ticket: Ticket; info?: FactoryInfo; goals: Goal[]; onClose: () => void; onStarted: (goal: Goal) => void }) {
  const [detail, setDetail] = useState<TicketDetail>();
  const [parent, setParent] = useState<TicketDetail>();
  const [problem, setProblem] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    let current = true;
    getTicket(ticket.id).then(
      (loaded) => {
        if (!current) return;
        setDetail(loaded);
        // A task counts by its parent item when that says when it is done, as it does when it is started.
        if (loaded.parentId !== undefined) getTicket(loaded.parentId).then((above) => current && setParent(above), () => {});
      },
      (e: Error) => current && setProblem(e.message),
    );
    return () => {
      current = false;
    };
  }, [ticket.id]);

  // What the list already knows shows at once; the rest fills in.
  const t: Ticket & Partial<TicketDetail> = detail ?? ticket;
  const link = safeLink(t.url);
  const facts: Array<[string, string | undefined]> = [
    ["State", t.state],
    ["Project", t.project],
    ["Area", t.areaPath],
    ["Sprint", t.sprint ? `${t.sprint.name} (${date(t.sprint.start)} to ${date(t.sprint.finish)})${t.sprint.current ? ", current" : ""}` : "None"],
    ["Assigned to", t.assignedTo],
    ["Priority", t.priority?.toString()],
    ["Effort", t.effort?.toString()],
    ["Created", t.createdAt ? `${date(t.createdAt)}${t.createdBy ? ` by ${t.createdBy}` : ""}` : undefined],
  ];

  return (
    <dialog ref={dialog} onClose={onClose} className="dialog ticket-modal" aria-labelledby="ticket-title">
      <div className="ticket-modal-head">
        <div>
          <p className="muted ticket-kind">
            {t.type} <span className="ticket-id">#{t.id}</span>
          </p>
          <h2 id="ticket-title">{t.title}</h2>
        </div>
        <button onClick={() => dialog.current?.close()} aria-label="Close">
          Close
        </button>
      </div>

      <div className="ticket-cols">
        <div className="ticket-item">
          <h3 className="col-head"><span>The work item, as it reads today</span></h3>
        <dl className="ticket-facts">
          {facts.filter(([, value]) => value).map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {t.tags.length > 0 && (
          <p className="ticket-tags">
            {t.tags.map((tag) => (
              <span key={tag} className="tag muted">{tag}</span>
            ))}
          </p>
        )}
        <div className="ticket-body">
          {problem && <p className="banner" role="alert">Could not load the details: {problem}</p>}
          {!detail && !problem && <p className="muted">Loading the details from Azure DevOps…</p>}
          {detail && (
            <>
              {detail.descriptionHtml && (
                <section>
                  <h3>Description</h3>
                  <Html html={detail.descriptionHtml} />
                </section>
              )}
              {detail.reproStepsHtml && (
                <section>
                  <h3>Steps to reproduce</h3>
                  <Html html={detail.reproStepsHtml} />
                </section>
              )}
              {detail.acceptanceCriteriaHtml && (
                <section>
                  <h3>Acceptance criteria</h3>
                  <Html html={detail.acceptanceCriteriaHtml} />
                </section>
              )}
              {!detail.descriptionHtml && !detail.reproStepsHtml && !detail.acceptanceCriteriaHtml && <p className="muted">No description.</p>}
              {detail.comments.length > 0 && (
                <section>
                  <h3>Discussion</h3>
                  <ol className="ticket-comments">
                    {detail.comments.map((comment, i) => (
                      <li key={i}>
                        <p className="muted">
                          <strong>{comment.author}</strong> · {date(comment.at)}
                        </p>
                        <Html html={comment.html} />
                      </li>
                    ))}
                  </ol>
                </section>
              )}
            </>
          )}
        </div>
          {link && (
            <p className="ticket-link">
              <a href={link} target="_blank" rel="noreferrer noopener">Open in Azure DevOps</a>
            </p>
          )}
        </div>
        {info && (
          <StartSection
            ticket={t}
            result={detail ? readiness(detail, parent) : undefined}
            info={info}
            goals={goals}
            onStarted={(goal) => {
              dialog.current?.close();
              onStarted(goal);
            }}
          />
        )}
      </div>

    </dialog>
  );
}
