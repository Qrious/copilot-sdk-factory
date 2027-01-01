import type { Goal } from "@cf/shared/types";
import { DEPENDENCY_LABEL, SCOPE_LABEL, TASK_DEPENDENCIES, TASK_SCOPES, kindText, kindWaits, type TaskDependency, type TaskScope } from "@cf/shared/taskKind";
import { useState } from "react";
import { setPlanKind } from "./api.ts";

const sentence = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`;

/** What kind of task a waiting plan is for, why it waits, and the form to correct it. */
export function PlanKind({ goal, onChanged }: { goal: Goal; onChanged?: () => void }) {
  const kind = goal.plan?.kind;
  const [edit, setEdit] = useState<{ scope: TaskScope; dependency: TaskDependency; contract: boolean; data: boolean }>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const waits = kindWaits(kind);
  const save = async () => {
    if (!edit) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await setPlanKind(goal.id, edit);
      setEdit(undefined);
      onChanged?.();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="plan-kind">
      <span>
        <strong>{kind ? kindText(kind) : "Kind of task not known"}.</strong>{" "}
        {kind?.by === "person" ? "Set by you. " : kind?.reason ? `${kind.reason} ` : ""}
        {waits && <span className="muted">{sentence(waits)}, so it is built only when you accept it.</span>}
      </span>
      {!edit ? (
        <button type="button" onClick={() => setEdit({ scope: kind?.scope ?? "single", dependency: kind?.dependency ?? "none", contract: kind?.contract ?? false, data: kind?.data ?? false })}>{kind ? "Correct the kind" : "Set the kind"}</button>
      ) : (
        <div className="plan-kind-form">
          <label>Reaches <select value={edit.scope} onChange={(e) => setEdit({ ...edit, scope: e.target.value as TaskScope })}>{TASK_SCOPES.map((s) => <option key={s} value={s}>{SCOPE_LABEL[s]}</option>)}</select></label>
          <label>Dependency <select value={edit.dependency} onChange={(e) => setEdit({ ...edit, dependency: e.target.value as TaskDependency })}>{TASK_DEPENDENCIES.map((d) => <option key={d} value={d}>{DEPENDENCY_LABEL[d]}</option>)}</select></label>
          <label><input type="checkbox" checked={edit.contract} onChange={(e) => setEdit({ ...edit, contract: e.target.checked })} /> Changes a contract others rely on</label>
          <label><input type="checkbox" checked={edit.data} onChange={(e) => setEdit({ ...edit, data: e.target.checked })} /> Changes the database</label>
          <span className="item-ask-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void save()}>Save</button>
            <button type="button" disabled={busy} onClick={() => setEdit(undefined)}>Cancel</button>
          </span>
        </div>
      )}
      {problem && <span className="bad-text" role="alert">{problem}</span>}
    </div>
  );
}
