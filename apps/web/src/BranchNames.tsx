import { useState, type FormEvent } from "react";
import { branchName, branchPatternProblem } from "@cf/shared/branchName";
import { setBranchName, type FactoryInfo } from "./api.ts";

type Naming = FactoryInfo["branchName"];

// How goals' branches are named: a pattern with placeholders, tried out on two
// examples as it is typed. Saved by the API; factory.yaml's pattern is what an
// empty one goes back to.

const EXAMPLES = [
  { label: "A task of work item 4821", source: { goalId: "mabc123", title: "Add the Download button", workItemId: 4824, parentWorkItemId: 4821, workItemType: "Task" } },
  { label: "An ad hoc task", source: { goalId: "mabc123", title: "Tidy the invoice export" } },
];

export function BranchNames({ naming }: { naming: Naming }) {
  const [current, setCurrent] = useState(naming);
  const [pattern, setPattern] = useState(naming.pattern);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const invalid = branchPatternProblem(pattern);
  const save = (value: string) => {
    setBusy(true);
    setProblem(undefined);
    setBranchName(value).then((saved) => {
      setCurrent(saved);
      setPattern(saved.pattern);
    }, (error: Error) => setProblem(error.message)).finally(() => setBusy(false));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!invalid) save(pattern.trim());
  };
  return (
    <>
      <h3>Branch names</h3>
      <p className="muted hint">
        How a new goal's branch is named. Goals that already exist keep their branch. When two goals would get the same name, the later one gets a number after it; a branch that is already in the repository is never pushed over.
      </p>
      <form className="branch-form" onSubmit={submit}>
        <label>
          Pattern
          <input className="mono" value={pattern} onChange={(e) => setPattern(e.target.value)} maxLength={100} spellCheck={false} aria-invalid={invalid ? true : undefined} />
          {invalid ? <span className="field-hint bad" role="alert">{invalid}</span> : <span className="field-hint">From factory.yaml: <code>{current.default}</code></span>}
        </label>
        <ul className="branch-placeholders">
          {current.placeholders.map((p) => (
            <li key={p.name}>
              <button type="button" className="small mono" onClick={() => setPattern(pattern + p.name)} title={`Add ${p.name} to the pattern`}>{p.name}</button>
              <span className="muted">{p.meaning}</span>
            </li>
          ))}
        </ul>
        {!invalid && (
          <dl className="branch-examples">
            {EXAMPLES.map((example) => (
              <div key={example.label}>
                <dt className="muted">{example.label}</dt>
                <dd className="mono">{branchName(pattern.trim(), example.source)}</dd>
              </div>
            ))}
          </dl>
        )}
        {problem && <p className="banner" role="alert">{problem}</p>}
        <div className="branch-actions">
          <button className="primary" disabled={busy || !!invalid || pattern.trim() === current.pattern}>{busy ? "Saving" : "Save"}</button>
          {current.pattern !== current.default && <button type="button" disabled={busy} onClick={() => save("")}>Back to factory.yaml's</button>}
        </div>
      </form>
    </>
  );
}
