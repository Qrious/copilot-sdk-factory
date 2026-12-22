import type { Goal, Tier } from "@cf/shared/types";
import { useEffect, useRef, useState } from "react";
import { approveDraft, createDraft, type FactoryInfo } from "./api.ts";
import { ModelSelect } from "./Model.tsx";
import { RepoSelect } from "./RepoSelect.tsx";

const lines = (text: string) => text.split("\n").map((line) => line.replace(/^\s*[-*]\s+/, "").trim()).filter(Boolean);

/** A request someone sent, to have a work item drafted from. */
export function NewDraft({ info, onClose, onCreated }: { info: FactoryInfo; onClose: () => void; onCreated: (goal: Goal) => void }) {
  const [repoId, setRepoId] = useState(info.repos[0]?.id ?? "");
  const [request, setRequest] = useState("");
  const [model, setModel] = useState(info.models.default);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const what = info.tickets.create?.type ?? "work item";

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setProblem(undefined);
    createDraft({ repoId, request, ...(model !== info.models.default ? { model } : {}) }).then(onCreated, (e: Error) => {
      setProblem(e.message);
      setBusy(false);
    });
  };

  return (
    <dialog ref={dialog} onClose={onClose} className="dialog">
      <form onSubmit={submit}>
        <div className="dialog-head">
          <h2>Draft a {what}</h2>
          <p className="muted">
            Paste a request as you got it. A session that only reads looks at it and at the code and drafts the item: what is wanted, acceptance criteria, what is out of scope and what is still open. Nothing is created in Azure DevOps until you approve the draft.
          </p>
        </div>
        <label>
          Repository it concerns
          <RepoSelect repos={info.repos} value={repoId} onChange={setRepoId} />
        </label>
        <label>
          The request
          <textarea value={request} onChange={(e) => setRequest(e.target.value)} rows={10} minLength={20} maxLength={20000} required autoFocus placeholder="Paste the email or message here" />
        </label>
        <p className="field-hint">The whole text goes to the model. Take out what it should not see, such as names or a signature.</p>
        <label>
          Model
          <ModelSelect models={info.models} value={model} onChange={setModel} />
        </label>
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
            {busy ? "Starting" : "Draft it"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

/**
 * A draft that waits for you: every part can be changed here, and what is in
 * these fields when you approve is what the work item is made of.
 */
export function DraftCard({ goal, info, onChanged, onReply }: { goal: Goal; info?: FactoryInfo; onChanged?: () => void; onReply: () => void }) {
  const draft = goal.draft!;
  const item = draft.item;
  const [title, setTitle] = useState(item?.title ?? "");
  const [description, setDescription] = useState(item?.description ?? "");
  const [criteria, setCriteria] = useState((item?.acceptanceCriteria ?? []).join("\n"));
  const [outOfScope, setOutOfScope] = useState((item?.outOfScope ?? []).join("\n"));
  const [tier, setTier] = useState<Tier>(goal.tier);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  // A new draft from the session replaces what is in the fields.
  useEffect(() => {
    setTitle(item?.title ?? "");
    setDescription(item?.description ?? "");
    setCriteria((item?.acceptanceCriteria ?? []).join("\n"));
    setOutOfScope((item?.outOfScope ?? []).join("\n"));
  }, [item]);
  const where = info?.tickets.create;
  const what = where?.type ?? "work item";

  const approve = (start: boolean) => {
    setBusy(true);
    setProblem(undefined);
    approveDraft(goal.id, { item: { title, description, acceptanceCriteria: lines(criteria), outOfScope: lines(outOfScope) }, start, tier }).then(
      () => onChanged?.(),
      (e: Error) => {
        setProblem(e.message);
        setBusy(false);
      },
    );
  };

  return (
    <div className="draft-card">
      {draft.problem && <p className="banner">No usable draft this time: {draft.problem}. Reply to have the request looked at again.</p>}
      {draft.questions.length > 0 && (
        <div className="feedback-comments">
          <span>
            <strong>Still open.</strong> Answer in a reply and the draft is made again, or settle it in the text yourself.
          </span>
          <ul className="plan-list">
            {draft.questions.map((question, i) => (
              <li key={i}>{question}</li>
            ))}
          </ul>
        </div>
      )}
      {item && (
        <>
          <label>
            Title
            <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} />
          </label>
          <label>
            Description
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={7} />
          </label>
          <label>
            Acceptance criteria, one per line
            <textarea value={criteria} onChange={(e) => setCriteria(e.target.value)} rows={Math.min(10, Math.max(3, lines(criteria).length + 1))} />
          </label>
          <label>
            Out of scope, one per line
            <textarea value={outOfScope} onChange={(e) => setOutOfScope(e.target.value)} rows={Math.min(6, Math.max(2, lines(outOfScope).length + 1))} />
          </label>
        </>
      )}
      {problem && (
        <p className="banner" role="alert">
          {problem}
        </p>
      )}
      <div className="draft-actions">
        <button disabled={busy} onClick={onReply}>
          Reply to change it
        </button>
        {item && (
          <>
            <span className="muted">
              Creates a {what}
              {where ? ` in ${where.project}` : ""} from the text above.
            </span>
            <button disabled={busy} onClick={() => approve(false)}>
              Create the {what}
            </button>
            <select value={tier} onChange={(e) => setTier(e.target.value as Tier)} aria-label="Tier to start it with" disabled={busy}>
              <option value="exploration">Exploration</option>
              <option value="routine">Routine</option>
              <option value="critical">Critical</option>
            </select>
            <button className="primary" disabled={busy} onClick={() => approve(true)}>
              Create and start
            </button>
          </>
        )}
      </div>
    </div>
  );
}
