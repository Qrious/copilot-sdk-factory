import { useEffect, useRef, useState } from "react";
import type { Goal, Tier } from "@cf/shared/types";
import { RepoSelect } from "./RepoSelect.tsx";
import { ModelCards } from "./Model.tsx";
import { AutoFix, Interactive, ReviewChoice, NO_START, StartBranch, startBody, type Start } from "./StartBranch.tsx";
import { createTask, type FactoryInfo } from "./api.ts";

const TIER_CHOICES: Array<{ id: Tier; title: string; hint: string }> = [
  { id: "exploration", title: "Exploration", hint: "Any command inside the workspace." },
  { id: "routine", title: "Routine", hint: "Only git and the repository's declared commands." },
  { id: "critical", title: "Critical", hint: "The same rules as routine for now." },
];

/** A task that is not a work item: one session in the repository you pick. */
export function NewTask({ info, onClose, onCreated }: { info: FactoryInfo; onClose: () => void; onCreated: (goal: Goal) => void }) {
  const [repoId, setRepoId] = useState(info.repos[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tier, setTier] = useState<Tier>("exploration");
  const [model, setModel] = useState(info.models.default);
  const [start, setStart] = useState<Start>(NO_START);
  const [autoFix, setAutoFix] = useState(false);
  const [review, setReview] = useState(true);
  const [interactive, setInteractive] = useState(false);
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
    createTask({ repoId, title, description, tier, ...(model !== info.models.default ? { model } : {}), ...startBody(start, info.repos.find((repo) => repo.id === repoId)?.defaultBranch), ...(autoFix ? { autoFix: true } : {}), ...(review ? {} : { review: false }), ...(interactive ? { interactive: true } : {}) }).then(onCreated, (e: Error) => {
      setProblem(e.message);
      setBusy(false);
    });
  };

  return (
    <dialog ref={dialog} onClose={onClose} className="dialog">
      <form onSubmit={submit}>
        <div className="dialog-head">
          <h2>New task</h2>
          <p className="muted">One session in the repository you pick. It pushes a branch and opens a draft pull request.</p>
        </div>
        <div className="field-row">
          <label>
            Repository
            <RepoSelect repos={info.repos} value={repoId} onChange={setRepoId} />
          </label>
          <label>
            Title
            <input value={title} onChange={(e) => setTitle(e.target.value)} minLength={3} maxLength={120} required autoFocus />
          </label>
        </div>
        <label>
          What should be done
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={5} minLength={10} required />
        </label>
        <ModelCards models={info.models} value={model} onChange={setModel} />
        <StartBranch repo={info.repos.find((repo) => repo.id === repoId)} value={start} onChange={setStart} />
        <Interactive value={interactive} onChange={setInteractive} />
        <AutoFix value={autoFix} onChange={setAutoFix} />
        <ReviewChoice repo={info.repos.find((repo) => repo.id === repoId)} value={review} interactive={interactive} onChange={setReview} />
        <fieldset className="choice">
          <legend>Tier</legend>
          <div className="segmented wide">
            {TIER_CHOICES.map((choice) => (
              <button type="button" key={choice.id} className={tier === choice.id ? "on" : ""} aria-pressed={tier === choice.id} onClick={() => setTier(choice.id)}>
                {choice.title}
              </button>
            ))}
          </div>
          <p className="field-hint">{TIER_CHOICES.find((choice) => choice.id === tier)?.hint}</p>
        </fieldset>
        {problem && (
          <p className="banner" role="alert">
            {problem}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            {busy ? "Starting" : "Start task"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
