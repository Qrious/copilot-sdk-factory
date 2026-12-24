import { useCallback, useEffect, useState } from "react";
import { CHAT_REASONS, type ChatReason } from "@cf/shared/chat";
import type { Learning as LearningData } from "@cf/shared/learning";
import type { Metrics } from "@cf/shared/metrics";
import { ColumnChart } from "./Metrics.tsx";
import { fixLine, retroLabel, type RetroKind } from "@cf/shared/retro";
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

/** Where a change that would have made a conversation unnecessary is made. */
const WHERE: Record<RetroKind, string> = { work_item: "work item", instruction: "instruction", check: "check", settings: "settings", none: "" };

/**
 * What the factory can learn from what you did after it, as a view of its own:
 * corrections you gave more than once (to save as an instruction), what your
 * merges and replies say about the AI review, why you opened a conversation on
 * goals that ran by themselves, what each conversation was found to say the
 * factory was missing (with the change made in it), and the corrected goals as
 * a file of cases.
 */
export function Learning({ metrics }: { metrics?: Metrics }) {
  // Saved instructions are listed under Settings, which reads them when it opens.
  const onSaved = () => {};
  const [data, setData] = useState<LearningData>();
  const [problem, setProblem] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const load = useCallback(() => getLearning().then(setData, (e: Error) => setProblem(e.message)), []);
  useEffect(() => void load(), [load]);
  const fail = (e: Error) => setProblem(e.message);

  return (
    <section className="page learning" aria-label="Learning">
      <h2>Learning</h2>
      <p className="muted">Every time you step in says something about what the factory was missing. This page turns that into the next thing to fix. Nothing here changes a session until you save an instruction.</p>
      {metrics && <AutonomyCard metrics={metrics} />}
      {problem && <p className="banner" role="alert">{problem}</p>}
      {data && (
        <>
          <h3>Said more than once {data.suggestions.length > 0 && <span className="count">{data.suggestions.length}</span>}</h3>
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

          <h3>What your merges say about the AI review</h3>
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

          <h3>Why you stepped in</h3>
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

          <h3>What the factory was missing {data.takeovers.read > 0 && <span className="count">{data.takeovers.read}</span>}</h3>
          {data.takeovers.takeovers.length === 0 ? (
            <p className="muted">No conversation has been read yet. When one ends, a session that only reads says what would have let the task run by itself, and what you changed is kept with it (chat.retro).</p>
          ) : (
            <>
              <p>
                {data.takeovers.read} {data.takeovers.read === 1 ? "conversation was" : "conversations were"} read afterwards by a session that only reads. What it says is a reading, not a fact: it changes nothing until you act on it.
              </p>
              <table className="reasons">
                <tbody>
                  {data.takeovers.byCategory.map((c) => (
                    <tr key={c.category} className={c.count === 0 ? "none" : ""}>
                      <th scope="row">{c.label}</th>
                      <td className="num">{c.count}</td>
                      <td className="reason-bar"><i className={c.shortfall ? "short" : ""} style={{ width: `${(c.count / Math.max(1, data.takeovers.byCategory[0]!.count)) * 100}%` }} /></td>
                      <td className="muted">{c.count > 0 ? c.hint : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {data.takeovers.improvements.length > 0 && (
                <>
                  <p className="muted hint">What would have made a conversation unnecessary, newest first. An instruction can be saved here, in your words; the rest is yours to do where it says.</p>
                  <ul className="instruction-list">
                    {data.takeovers.improvements.slice(0, 8).map((i) => (
                      <li key={i.key} className="suggestion">
                        <span className="tag muted">{WHERE[i.kind]}</span>
                        <div className="suggestion-body">
                          {i.kind === "instruction"
                            ? <textarea rows={3} aria-label="The instruction to save" value={drafts[i.key] ?? i.text} onChange={(e) => setDrafts({ ...drafts, [i.key]: e.target.value })} />
                            : <span className="pre">{i.text}</span>}
                          <span className="muted">{retroLabel(i.category)}, on <a href={`#/work/${i.goalId}`}>{i.title}</a> ({i.repoId})</span>
                        </div>
                        <div className="suggestion-actions">
                          {i.kind === "instruction" && <button className="small" onClick={() => saveInstruction(i.repoId, (drafts[i.key] ?? i.text).trim()).then(() => { onSaved(); return load(); }, fail)}>Save as an instruction</button>}
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <h3>Takeovers, with the fix</h3>
              <ul className="instruction-list takeovers">
                {data.takeovers.takeovers.slice(0, 10).map((t) => (
                  <li key={`${t.goalId}.${t.at}`}>
                    <span className="tag muted">{t.retro ? retroLabel(t.retro.category) : "not read"}</span>
                    <div className="suggestion-body">
                      <span><a href={`#/work/${t.goalId}`}>{t.title}</a> <span className="muted">({t.repoId})</span></span>
                      {t.retro && <span className="pre">{t.retro.wentWrong}</span>}
                      {t.retro?.fix && <span className="pre muted">The fix: {t.retro.fix}</span>}
                      {t.fix && (
                        <details>
                          <summary>{fixLine({ files: Array.from({ length: t.fix.fileCount }, () => ({ path: "", added: 0, removed: 0 })), added: t.fix.added, removed: t.fix.removed })}: {t.fix.files.slice(0, 4).map((f) => f.path).join(", ")}{t.fix.fileCount > 4 ? ", ..." : ""}</summary>
                          <pre className="patch">{t.fix.patch}{t.fix.cut ? "\n(cut here)" : ""}</pre>
                        </details>
                      )}
                    </div>
                    <span className="muted">{t.at.slice(0, 10)}</span>
                  </li>
                ))}
              </ul>
            </>
          )}

          <h3>Cases to test a change against</h3>
          <p>
            {data.evalCases === 0 ? "No goal has needed a correction yet." : <>{data.evalCases} {data.evalCases === 1 ? "goal" : "goals"} needed a correction, a conversation because the factory fell short, or had a finding overruled. </>}
            {data.evalCases > 0 && <a href="/api/learning/evals" download="factory-eval-cases.json">Download them as JSON</a>}
          </p>
          <p className="muted hint">Each case is a task as the first session got it, what you had to say afterwards, and for a conversation that was read, what the factory was missing and the change that was made. Run a changed prompt or rule on these tasks and read whether the corrections would still be needed; the factory does not replay them by itself yet.</p>
        </>
      )}
    </section>
  );
}

/** How much of the merged work took nothing of you, and how that went week by week. */
function AutonomyCard({ metrics }: { metrics: Metrics }) {
  const { alone, assisted, steppedIn, share } = metrics.autonomy;
  const merged = alone + assisted + steppedIn;
  return (
    <figure className="chart autonomy-card">
      <figcaption>Autonomy rate <span className="muted">merged pull requests per week · last {metrics.weeks} weeks</span></figcaption>
      <div className="autonomy-headline">
        <strong>{share === undefined ? "–" : `${Math.round(share * 100)}%`}</strong>
        <span className="muted">
          {merged === 0
            ? "Nothing was merged in this period yet."
            : `${alone} of ${merged} merged pull requests went from start to merge without you. ${assisted} took an answer to a question, ${steppedIn} had you step in.`}
        </span>
      </div>
      <ColumnChart weeks={metrics.weekly} />
    </figure>
  );
}
