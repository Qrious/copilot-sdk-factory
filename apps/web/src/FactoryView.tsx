import { BranchNames } from "./BranchNames.tsx";
import { useCallback, useEffect, useState } from "react";
import type { FactoryStatus, SavedInstruction, TicketList } from "@cf/shared/types";
import { deleteInstruction, getInstructions, pauseFactory, resumeFactory, type FactoryInfo } from "./api.ts";
import { age } from "./format.ts";
import { McpSection, SkillsSection } from "./Catalog.tsx";
import { modelNote } from "./Model.tsx";

/** How the factory is set up and running: limits, repositories, tickets, feeds and instructions. */
export function FactoryView({ info, status, tickets, now, act, setStatus }: {
  info: FactoryInfo;
  status?: FactoryStatus;
  tickets: TicketList;
  now: number;
  act: (action: () => Promise<unknown>) => void;
  setStatus: (status: FactoryStatus) => void;
}) {
  const [saved, setSaved] = useState<SavedInstruction[]>();
  const [problem, setProblem] = useState<string>();
  const load = useCallback(() => getInstructions().then(setSaved, (e: Error) => setProblem(e.message)), []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="page" aria-label="Settings">
      <h2>Settings</h2>

      <div className="tiles">
        <div className="tile">
          <span className="tile-label">Sessions running</span>
          <span className="tile-value">{status?.running ?? "–"} <small>of {status?.maxConcurrent ?? "–"}</small></span>
        </div>
        <div className="tile">
          <span className="tile-label">Pull requests in review</span>
          <span className="tile-value">{status?.openPullRequests ?? "–"} <small>of {status?.maxOpenPullRequests ?? "–"}</small></span>
          <span className="tile-sub">at the limit, no new session starts</span>
        </div>
        <div className="tile">
          <span className="tile-label">Follow-ups so far</span>
          <span className="tile-value">{status?.followUps ?? "–"}</span>
          <span className="tile-sub">at most {status?.maxFollowUps ?? "–"} per goal</span>
        </div>
        <div className="tile">
          <span className="tile-label">State</span>
          <span className="tile-value">{status?.paused ? "Paused" : "Running"}</span>
          <span className="tile-sub">
            {status?.paused ? status.reason : status?.held ? `Queue held: ${status.held}` : `${status?.failuresInRow ?? 0} failures in a row`}
          </span>
          <span className="tile-actions">
            {status?.paused ? (
              <button onClick={() => act(() => resumeFactory().then(setStatus))}>Resume</button>
            ) : (
              <button onClick={() => act(() => pauseFactory(false).then(setStatus))}>Pause</button>
            )}
          </span>
        </div>
      </div>

      <h3>Repositories</h3>
      <table className="viz-table">
        <thead>
          <tr><th>Id</th><th>Where</th><th>Sessions start from</th><th>Pull requests to</th><th>OpenSpec</th><th>AI review</th></tr>
        </thead>
        <tbody>
          {info.repos.map((repo) => (
            <tr key={repo.id}>
              <td><code>{repo.id}</code></td>
              <td>{repo.host === "github" ? "GitHub" : "Azure DevOps"}: {repo.project} / {repo.repository}</td>
              <td><code>{repo.baseBranch ?? repo.defaultBranch}</code></td>
              <td><code>{repo.defaultBranch}</code></td>
              <td>{repo.openspec ? "on" : "off"}</td>
              <td>{repo.review ? "on" : "off"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted hint">
        With AI review on, a separate session that can only read reviews each change before it waits for you: at most {info.review.maxRounds} round{info.review.maxRounds === 1 ? "" : "s"} with the author,
        a second reviewer for a change of more than {info.review.significantLines} lines or {info.review.significantFiles} files or one that changes behaviour
        {info.review.model ? <>, with the model <code>{info.review.model}</code></> : ""}. {info.review.comment ? "Each round's outcome is posted on the pull request as a comment." : info.review.publish ? "Outcomes stay on the board and are not posted on the pull request." : "Nothing of a review is ever posted on a pull request (review.publish is off)."} No review follows a conversation by itself; ask for one on the board. Set
        under <code>review</code> in factory.yaml, and per repository with <code>review: true</code> or <code>false</code>.
      </p>

      <h3>Tickets</h3>
      {!info.workItems && <p className="muted hint">None: work items come from Azure DevOps, and factory.yaml has no azureDevOps section. Start work with New task.</p>}
      {info.workItems && <><p>
        {tickets.error ? <span className="bad-text">Last fetch failed: {tickets.error}</span> : tickets.fetchedAt ? `Fetched ${age(tickets.fetchedAt, now)} ago` : "Not fetched yet"}
        {" · "}{tickets.tickets.filter((t) => t.matched).length} yours, {tickets.tickets.filter((t) => !t.matched).length} shown as context · sprint by the date in {info.tickets.timeZone}
      </p>
      <p className="muted hint">Query (from factory.yaml): <code>{info.tickets.query}</code></p>
      <p className="muted hint">
        Goals start from backlog items{info.tickets.startTasks ? ` and from single tasks (${info.tickets.taskTypes.join(", ")})` : "; starting from a single task is off (tickets.startTasks)"}.
      </p></>}

      <h3>Private feeds</h3>
      {info.feeds.length === 0 ? (
        <p className="muted hint">None listed. Sessions restore from nuget.org and npm only.</p>
      ) : (
        <ul className="plain">
          {info.feeds.map((feed) => (
            <li key={`${feed.project ?? ""}/${feed.name}`}><code>{feed.project ? `${feed.project}/` : ""}{feed.name}</code> (read only, through the broker)</li>
          ))}
        </ul>
      )}

      <h3>Models</h3>
      <p className="muted hint">
        A task runs with <code>{info.models.default}</code> unless it picks another. The picker offers what <code>sessions.models</code> in factory.yaml lists.
      </p>
      <ul className="model-list">
        {info.models.offered.map((model) => (
          <li key={model}>
            <span className="mono">{model}</span>
            <span className="muted">{modelNote(model, info.models)}</span>
          </li>
        ))}
      </ul>

      <BranchNames naming={info.branchName} />

      <SkillsSection repos={info.repos} />
      <McpSection repos={info.repos} />

      <h3>Instructions saved from replies</h3>
      <p className="muted hint">
        Every later session in the repository gets these, after your private files in <code>instructions/</code> (which stay on your machine and in the cluster).
      </p>
      {problem && <p className="banner" role="alert">{problem}</p>}
      {saved && saved.length === 0 && <p className="muted">None yet. Tick "Also save as an instruction" when you reply to a session.</p>}
      {saved && saved.length > 0 && (
        <ul className="instruction-list">
          {saved.map((item) => (
            <li key={item.id}>
              <span className="tag muted">{item.repoId}</span>
              <span className="pre">{item.text}</span>
              <button
                className="danger small"
                onClick={() => {
                  if (window.confirm("Delete this instruction? Sessions started after this no longer get it.")) {
                    deleteInstruction(item.id).then(load, (e: Error) => setProblem(e.message));
                  }
                }}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
