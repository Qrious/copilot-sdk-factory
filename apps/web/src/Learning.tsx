import { useCallback, useEffect, useState } from "react";
import { CHAT_REASONS, type ChatReason } from "@cf/shared/chat";
import type { Learning as LearningData } from "@cf/shared/learning";
import { dismissSuggestion, getLearning, saveInstruction } from "./api.ts";

const label = (name: string) => name.split("_").join(" ");

/** What a reason, given often, points at: where to look, not a verdict. */
const TELLS: Record<ChatReason, string> = {
  build_failed: "The session's own checks pass where the pipeline fails: look at what a session runs before it delivers.",
  review_wrong: "The reviewer and you disagree: look at the rule, and at what you merged past above.",
  wrong_approach: "The task or the plan left the way open: a plan first, or an instruction, may settle it.",
  quicker_together: "Nothing went wrong; this kind of task may be better started as a conversation.",
  exploring: "Nothing went wrong.",
};

/**
 * What the factory can learn from what you did after it, in the Factory view:
 * corrections you gave more than once (to save as an instruction), what your
 * merges and replies say about the AI review, why you opened a conversation on
 * goals that ran by themselves, and the corrected goals as a file of cases.
 */
export function Learning({ onSaved }: { onSaved: () => void }) {
  const [data, setData] = useState<LearningData>();
  const [problem, setProblem] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const load = useCallback(() => getLearning().then(setData, (e: Error) => setProblem(e.message)), []);
  useEffect(() => void load(), [load]);
  const fail = (e: Error) => setProblem(e.message);

  return (
    <>
      <h3>Learning from your corrections</h3>
      <p className="muted hint">From the replies, merges and reviews the factory already keeps. Nothing here changes a session until you save an instruction.</p>
      {problem && <p className="banner" role="alert">{problem}</p>}
      {data && (
        <>
          <h4>Said more than once {data.suggestions.length > 0 && <span className="count">{data.suggestions.length}</span>}</h4>
          {data.suggestions.length === 0 && <p className="muted">No correction has come back in two goals of the same repository.</p>}
          <ul className="instruction-list">
            {data.suggestions.map((s) => (
              <li key={s.key} className="suggestion">
                <span className="tag muted">{s.repoId}</span>
                <div className="suggestion-body">
                  <textarea rows={3} aria-label="The instruction to save" value={drafts[s.key] ?? s.text} onChange={(e) => setDrafts({ ...drafts, [s.key]: e.target.value })} />
                  <span className="muted">You said this in {s.examples.length} replies, on {[...new Set(s.examples.map((ex) => `"${ex.title}"`))].join(", ")}</span>
                </div>
                <div className="suggestion-actions">
                  <button className="small" onClick={() => saveInstruction(s.repoId, (drafts[s.key] ?? s.text).trim()).then(() => { onSaved(); return load(); }, fail)}>Save as an instruction</button>
                  <button className="small" onClick={() => dismissSuggestion(s.key).then(load, fail)}>Not needed</button>
                </div>
              </li>
            ))}
          </ul>

          <h4>What your merges say about the AI review</h4>
          {data.review.reviewed === 0 ? (
            <p className="muted">No reviewed change has been merged or abandoned yet.</p>
          ) : (
            <>
              <p>
                Of {data.review.reviewed} reviewed {data.review.reviewed === 1 ? "change" : "changes"} that are closed, you merged <strong>{data.review.overruled.length}</strong> with findings still open, and corrected <strong>{data.review.missed.length}</strong> after the review had passed.
              </p>
              {data.review.overruledByClass.length > 0 && (
                <p className="muted">Findings you merged past: {data.review.overruledByClass.map((c) => `${label(c.class)} (${c.count})`).join(", ")}. A class that keeps showing up here is one the rule is too strict about.</p>
              )}
              {data.review.missed.length > 0 && (
                <ul className="instruction-list">
                  {data.review.missed.slice(0, 5).map((m) => (
                    <li key={m.goalId}><span className="tag muted">missed</span><span className="pre">{m.title}: {m.correction}</span></li>
                  ))}
                </ul>
              )}
            </>
          )}

          <h4>Why you stepped in</h4>
          {data.chat.stepIns.length === 0 ? (
            <p className="muted">You have not opened a conversation on a goal that ran by itself{data.chat.startedLive > 0 ? `; ${data.chat.startedLive} ${data.chat.startedLive === 1 ? "goal was" : "goals were"} a conversation from the start` : ""}.</p>
          ) : (
            <>
              <p>
                Of {data.chat.ranAlone} {data.chat.ranAlone === 1 ? "goal" : "goals"} that ran by {data.chat.ranAlone === 1 ? "itself" : "themselves"}, you opened a conversation on <strong>{data.chat.steppedInGoals}</strong>
                {data.chat.startedLive > 0 && <>; {data.chat.startedLive} more {data.chat.startedLive === 1 ? "was" : "were"} a conversation from the start</>}.
              </p>
              <table className="reasons">
                <tbody>
                  {data.chat.byReason.map((r) => (
                    <tr key={r.reason} className={r.count === 0 ? "none" : ""}>
                      <th scope="row">{r.label}</th>
                      <td className="num">{r.count}</td>
                      <td className="reason-bar"><i className={r.fellShort ? "short" : ""} style={{ width: `${(r.count / Math.max(1, data.chat.byReason[0]!.count)) * 100}%` }} /></td>
                      <td className="muted">{r.count > 0 ? TELLS[r.reason] : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {data.chat.byRepo.length > 1 && <p className="muted">Where the factory fell short: {data.chat.byRepo.map((r) => `${r.repoId} (${r.count})`).join(", ")}.</p>}
              <ul className="instruction-list">
                {data.chat.stepIns.filter((s) => s.said).slice(0, 5).map((s) => (
                  <li key={`${s.goalId}.${s.at}`}>
                    <span className="tag muted">{CHAT_REASONS.find((r) => r.id === s.reason)!.label}</span>
                    <span className="pre"><a href={`#/work/${s.goalId}`}>{s.title}</a>: {s.said}</span>
                    <span className="muted">{s.messages} {s.messages === 1 ? "message" : "messages"}</span>
                  </li>
                ))}
              </ul>
            </>
          )}

          <h4>Cases to test a change against</h4>
          <p>
            {data.evalCases === 0 ? "No goal has needed a correction yet." : <>{data.evalCases} {data.evalCases === 1 ? "goal" : "goals"} needed a correction, a conversation because the factory fell short, or had a finding overruled. </>}
            {data.evalCases > 0 && <a href="/api/learning/evals" download="factory-eval-cases.json">Download them as JSON</a>}
          </p>
          <p className="muted hint">Each case is a task as the first session got it, and what you had to say afterwards. Run a changed prompt or rule on these tasks and read whether the corrections would still be needed; the factory does not replay them by itself yet.</p>
        </>
      )}
    </>
  );
}
