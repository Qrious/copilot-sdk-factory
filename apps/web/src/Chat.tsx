import { followUpsUsed, sessionHeading } from "./review.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { newTestsOpen } from "@cf/shared/newTests";
import { BuildButtons } from "./NewTests.tsx";
import { acceptPlan, acceptUnmet, chatControl, openChat, type FactoryInfo } from "./api.ts";
import { CHAT_REASONS } from "@cf/shared/chat";
import { liveChat } from "./live.ts";
import { DraftCard } from "./Draft.tsx";
import { ModelSelect } from "./Model.tsx";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Goal, SessionEvent } from "@cf/shared/types";
import { toolOutputs, type ToolOutput } from "./output.ts";
import { stepOf, summarize, type StepKind } from "./steps.ts";

/**
 * A goal's sessions as a conversation: the task and your replies on the
 * right, what Copilot says on the left, and what it does in between (tools,
 * permission decisions, the runner's steps) folded into compact activity
 * blocks. Once a session has ended you can reply, which starts a follow-up
 * session on the same branch and pull request.
 */

type Item =
  | { kind: "person"; key: string; text: string; at: string; task?: boolean; from?: string }
  | { kind: "agent"; key: string; text: string; at: string }
  | { kind: "activity"; key: string; events: SessionEvent[] }
  | { kind: "divider"; key: string; text: string; at: string }
  | { kind: "outcome"; key: string; event: SessionEvent };

const OUTCOMES = /^(factory\.(pr_open|no_changes|failed|stopped|merged|abandoned)|review\.(passed|held|changes_requested)|feedback\.conflict|review\.requested|chat\.unread|chat\.opened|review\.published|review\.kept|person\.autofix|plan\.(ready|unclear|accepted|skipped)|question\.(asked|parked|unmet|accepted)|budget\.held|openspec\.(done|stalled|limit)|needs\.(dismissed|restored))$/;

/** Turns the event stream into chat items, grouping runs of activity. */
export function chatItems(goal: Goal, events: SessionEvent[]): Item[] {
  const items: Item[] = [{ kind: "person", key: "task", text: goal.description, at: goal.createdAt, task: true }];
  let session = 0;
  let activity: SessionEvent[] = [];
  const flush = () => {
    if (activity.length > 0) items.push({ kind: "activity", key: `a${activity[0]!.seq}`, events: activity });
    activity = [];
  };
  for (const event of events) {
    if (event.type === "person.message") {
      flush();
      items.push({ kind: "person", key: `p${event.seq}`, text: event.text, at: event.at });
    } else if (event.type === "feedback.sent") {
      // What the factory brought over from the pull request stands where a reply would.
      flush();
      items.push({ kind: "person", key: `f${event.seq}`, text: event.text, at: event.at, from: "From the pull request" });
    } else if (event.type === "assistant.message") {
      flush();
      items.push({ kind: "agent", key: `m${event.seq}`, text: event.text, at: event.at });
    } else if (event.type === "factory.started") {
      flush();
      // Reviews, and the author's answers to them, are the factory's own sessions: they are not numbered as follow-ups.
      const { heading, reply } = sessionHeading(event.text, session);
      if (reply) session += 1;
      items.push({ kind: "divider", key: `d${event.seq}`, text: heading, at: event.at });
    } else if (OUTCOMES.test(event.type)) {
      flush();
      items.push({ kind: "outcome", key: `o${event.seq}`, event });
    } else if (event.type === "factory.queued" || event.type === "tool.output" || event.text === "") {
      // Not worth a line: queuing is obvious, empty events are telemetry, and a
      // command's output is shown under the command (toolOutputs).
    } else {
      activity.push(event);
    }
  }
  flush();
  return items;
}

const OUTCOME_TITLE: Record<string, string> = {
  "chat.unread": "Not taken by the session",
  "chat.opened": "You opened a chat",
  "factory.pr_open": "Pull request ready for review",
  "factory.no_changes": "Session ended without changes",
  "factory.failed": "Session failed",
  "factory.stopped": "Stopped",
  "factory.merged": "Pull request merged",
  "factory.abandoned": "Pull request abandoned",
  "budget.held": "Budget used up",
  "openspec.done": "The change's tasks are done",
  "openspec.stalled": "The change's tasks are not moving",
  "openspec.limit": "The change's tasks are not all done",
  "question.asked": "The agent asks you",
  "question.parked": "A question waits for you",
  "question.unmet": "A criterion is not fully met",
  "question.accepted": "Accepted as it is",
  "plan.ready": "The task is clear: the plan",
  "plan.unclear": "The task is not clear yet",
  "plan.accepted": "Plan accepted",
  "plan.kind": "Kind of task",
  "workitem.asked": "You asked on the work item",
  "workitem.reread": "Work item read again",
  "needs.dismissed": "Taken off Needs you",
  "needs.restored": "Put back under Needs you",
  "plan.skipped": "No plan",
  "review.passed": "AI review passed",
  "review.held": "AI review held for you",
  "review.design": "The design, for you to judge",
  "review.changes_requested": "AI review asks for changes",
  "review.requested": "Review asked for",
  "review.published": "Published on the pull request",
  "review.kept": "Nothing published",
  "review.skipped": "No AI review",
  "person.autofix": "Auto-fix",
  "feedback.conflict": "Conflict with the target branch",
};

/**
 * No images in what an agent writes: the browser would fetch an image's address
 * from wherever it points, which is a way out of the fence for whatever the
 * address carries.
 */
const NO_IMAGES = ["img"];

/** Links in what the agent writes open in a new tab, and only web addresses become links. */
function SafeLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  return href && /^https?:\/\//.test(href) ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a> : <span>{children}</span>;
}

const time = (at: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * A command's output, folded away until asked for. While the command runs it
 * grows, and follows the end unless you have scrolled up to read.
 */
function Output({ output, working }: { output: ToolOutput; working: boolean }) {
  const pre = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const toEnd = () => {
    const el = pre.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(toEnd, [output.text]);
  const running = !output.done && working;
  const lines = output.text === "" ? 0 : output.text.replace(/\n$/, "").split("\n").length;
  const state = running ? "running" : !output.done ? "no end recorded" : output.exitCode !== undefined ? `exit code ${output.exitCode}` : output.success === false ? "failed" : "done";
  const bad = output.done && (output.success === false || (output.exitCode ?? 0) !== 0);
  return (
    <details className="tool-output" onToggle={toEnd}>
      <summary>
        Output · {lines} line{lines === 1 ? "" : "s"} · <span className={bad ? "bad" : running ? "running" : ""}>{state}</span>
      </summary>
      <pre
        ref={pre}
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {output.text || (running ? "Nothing printed yet." : "The command printed nothing.")}
      </pre>
    </details>
  );
}

const ICONS: Record<StepKind, React.ReactNode> = {
  read: <path d="M4 2.5h5.5L12 5v8.5H4zM9.5 2.5V5H12" />,
  edit: <path d="M3 13l.6-2.9 6.9-6.9a1.4 1.4 0 0 1 2 2L5.6 12.1zM9.6 4.1l2 2" />,
  shell: <path d="M2.5 3.5h11v9h-11zM5 6.5l2 1.5-2 1.5M8.5 9.8H11" />,
  search: <path d="M7 11.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9zM10.3 10.3l3.2 3.2" />,
  web: <path d="M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12" />,
  tool: <path d="M9.5 2.5a3.5 3.5 0 0 0-3.3 4.6L2.5 10.8l2.7 2.7 3.7-3.7a3.5 3.5 0 0 0 4.6-3.3l-2.2 1.7-2-2z" />,
  allowed: <path d="M3.5 8.5l3 3 6-7" />,
  refused: <path d="M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM3.8 3.8l8.4 8.4" />,
  problem: <path d="M8 2.5l6 10.5H2zM8 6.5v3M8 11.2v.3" />,
  probe: <path d="M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 5v3.5l2 1.5" />,
  factory: <path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z" />,
};

function StepIcon({ kind }: { kind: StepKind }) {
  return <svg className="tl-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ICONS[kind]}</svg>;
}

/** What the session did between two messages: one quiet line, and a timeline of the steps when opened. */
function Activity({ events, live, outputs, working }: { events: SessionEvent[]; live: boolean; outputs: Map<string, ToolOutput>; working: boolean }) {
  const steps = events.map((event) => ({ event, step: stepOf(event) }));
  const problems = steps.filter(({ step }) => step.bad).length;
  const last = steps.at(-1)!.step;
  return (
    <details className="activity" open={live}>
      <summary>
        <svg className="chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" /></svg>
        <span className={live ? "activity-line shimmer" : "activity-line"}>{live ? [last.title, last.detail].filter(Boolean).join(" ") : summarize(steps.map(({ step }) => step))}</span>
        {problems > 0 && <span className="activity-problems">{problems} refused or failed</span>}
      </summary>
      <ol className="timeline">
        {steps.map(({ event, step }) => {
          const output = event.type === "tool.execution_start" && typeof event.data?.toolCallId === "string" ? outputs.get(event.data.toolCallId) : undefined;
          return (
            <li key={event.seq} className={`tl ${step.kind}${step.bad ? " bad" : ""}`}>
              <StepIcon kind={step.kind} />
              <span className="tl-text">
                <span className="tl-title">{step.title}</span>
                {step.detail && <code className="tl-detail">{step.detail}</code>}
              </span>
              <time>{time(event.at)}</time>
              {output && <Output output={output} working={working} />}
            </li>
          );
        })}
      </ol>
    </details>
  );
}

/** A button that copies a text and says so for a moment. */
function Copy({ text, label = "Copy" }: { text: () => string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="copy"
      onClick={() => void navigator.clipboard?.writeText(text()).then(() => {
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }, () => {})}
    >
      {done ? "Copied" : label}
    </button>
  );
}

/** A code block in what the agent writes: its language as a heading, and a button to copy it. */
function CodeBlock({ children }: { children?: React.ReactNode }) {
  const pre = useRef<HTMLPreElement>(null);
  const child = Array.isArray(children) ? children[0] : children;
  const className = typeof child === "object" && child !== null && "props" in child ? String((child as { props: { className?: string } }).props.className ?? "") : "";
  const language = /language-([\w+#.-]+)/.exec(className)?.[1];
  return (
    <div className="code-block">
      <div className="code-head">
        <span>{language ?? "code"}</span>
        <Copy text={() => pre.current?.textContent ?? ""} />
      </div>
      <pre ref={pre}>{children}</pre>
    </div>
  );
}

const MARKDOWN = { a: SafeLink, pre: CodeBlock };

export interface ChatProps {
  goal: Goal;
  events: SessionEvent[];
  /** Replies a goal may have; past it the reply box explains what to do instead. */
  maxFollowUps: number;
  /** The models a reply can switch to; the follow-up session and any after it use the choice. */
  models: FactoryInfo["models"];
  /** Where an approved draft is created, for the draft's own buttons. */
  info?: FactoryInfo;
  onReply: (text: string, saveAsInstruction?: string, model?: string) => Promise<unknown>;
}

const REPLYABLE: Goal["status"][] = ["pr_open", "no_changes", "failed", "stopped", "waiting"];
const OPENABLE: Goal["status"][] = ["pr_open", "no_changes", "failed", "stopped"];

export function Chat({ goal, events, maxFollowUps, models, info, onReply }: ChatProps) {
  const items = useMemo(() => chatItems(goal, events), [goal, events]);
  const outputs = useMemo(() => toolOutputs(events), [events]);
  const working = goal.status === "running" || goal.status === "queued";
  const used = followUpsUsed(goal);
  // A session a person talks with: their message goes to it, not to a new one.
  const live = liveChat(goal);
  // A task that is worked on in conversation has no count of replies: every reply opens the conversation again.
  const atLimit = !goal.interactive && used >= maxFollowUps;
  // An answer to something the factory asked is not a follow-up, so the limit does not apply to it.
  // The session is still there and waits for an answer to its question.
  const asking = goal.status === "running" && goal.question !== undefined && goal.question.answer === undefined;
  const canReply = !goal.reviewOnly && ((live !== undefined && live.state !== "finishing") || asking || (REPLYABLE.includes(goal.status) && goal.waitingFor !== "budget" && (!atLimit || goal.status === "waiting")));
  const [draft, setDraft] = useState("");
  const [save, setSave] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string>();
  const current = goal.model ?? models.default;
  const [model, setModel] = useState(current);
  useEffect(() => setModel(current), [current]);
  const thread = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Scrolled up to read: new messages do not pull you down, and a button brings you back.
  const [away, setAway] = useState(false);

  // Follow new messages while you are at the bottom; leave you alone when you have scrolled up.
  const onScroll = () => {
    const el = thread.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setAway(!stick.current);
  };
  useLayoutEffect(() => {
    const el = thread.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items.length, working]);
  useEffect(() => {
    stick.current = true;
    setAway(false);
  }, [goal.id]);
  const toLatest = () => {
    const el = thread.current;
    if (!el) return;
    stick.current = true;
    setAway(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const send = () => {
    const text = draft.trim();
    if (text.length < 2 || sending) return;
    setSending(true);
    setProblem(undefined);
    onReply(text, save && instruction.trim().length >= 2 ? instruction.trim() : undefined, model !== current ? model : undefined).then(
      () => {
        setDraft("");
        setSave(false);
        setInstruction("");
        setSending(false);
        stick.current = true;
      },
      (e: Error) => {
        setProblem(e.message);
        setSending(false);
      },
    );
  };

  // A goal that ran by itself can be taken over in a conversation, once no session is going for it.
  const openable = !goal.interactive && !goal.reviewOnly && OPENABLE.includes(goal.status);
  const [opening, setOpening] = useState(false);
  useEffect(() => setOpening(false), [goal.id, goal.status]);
  const open = (reason: string) => {
    if (sending) return;
    setSending(true);
    setProblem(undefined);
    const text = draft.trim();
    openChat(goal.id, { reason, ...(text.length >= 2 ? { text } : {}), ...(model !== current ? { model } : {}) }).then(
      () => {
        setDraft("");
        setSending(false);
        stick.current = true;
      },
      (e: Error) => {
        setProblem(e.message);
        setSending(false);
      },
    );
  };
  const control = (action: "stop" | "finish") => {
    setProblem(undefined);
    chatControl(goal.id, action).catch((e: Error) => setProblem(e.message));
  };
  // Between two turns of a live session nothing is being worked on.
  const busy = working && live?.state !== "waiting";

  const lastActivity = items.findLastIndex((item) => item.kind === "activity");
  return (
    <div className="chat">
      <div className="thread" ref={thread} onScroll={onScroll} aria-live="polite">
        {items.map((item, i) => {
          switch (item.kind) {
            case "person":
              return (
                <div key={item.key} className="msg person">
                  <div className="bubble">
                    {item.task && <span className="bubble-label">Task</span>}
                    {item.from && <span className="bubble-label">{item.from}</span>}
                    <p className="pre">{item.text}</p>
                  </div>
                  <time>{time(item.at)}</time>
                </div>
              );
            case "agent":
              return (
                <div key={item.key} className="msg agent">
                  <div className="bubble markdown">
                    <Markdown remarkPlugins={[remarkGfm]} components={MARKDOWN} disallowedElements={NO_IMAGES}>
                      {item.text}
                    </Markdown>
                  </div>
                  <div className="msg-actions">
                    <Copy text={() => item.text} />
                    <time>{time(item.at)}</time>
                  </div>
                </div>
              );
            case "activity":
              return <Activity key={item.key} events={item.events} live={busy && i === lastActivity} outputs={outputs} working={goal.status === "running"} />;
            case "divider":
              return (
                <div key={item.key} className="divider">
                  <span>{item.text} · {time(item.at)}</span>
                </div>
              );
            case "outcome":
              return (
                <div key={item.key} className={`outcome ${item.event.type.replace("factory.", "").replace("review.", "review-")}`}>
                  <strong>{OUTCOME_TITLE[item.event.type] ?? item.event.type}</strong>
                  {/* The session's own closing report, which it writes in Markdown like its messages. */}
                  {item.event.text && (
                    <div className="markdown">
                      <Markdown remarkPlugins={[remarkGfm]} components={MARKDOWN} disallowedElements={NO_IMAGES}>
                        {item.event.text}
                      </Markdown>
                    </div>
                  )}
                </div>
              );
          }
        })}
        {goal.status === "waiting" && goal.waitingFor === "draft" && goal.draft && (
          <div className="outcome draft-here">
            <strong>{goal.draft.item ? "The draft, for you to approve" : "No usable draft yet"}</strong>
            <DraftCard goal={goal} info={info} onReply={() => thread.current?.parentElement?.querySelector<HTMLTextAreaElement>(".composer-box textarea")?.focus()} />
          </div>
        )}
        {busy && (
          <div className="msg agent typing" aria-label="Copilot is working">
            <div className="bubble">
              <span className="dots"><i /><i /><i /></span>
              <span className="shimmer">{goal.status === "queued" ? "Waiting for a free session" : live?.state === "finishing" ? "Delivering its work" : live?.stopping ? "Stopping this turn" : "Working"}</span>
            </div>
          </div>
        )}
        {away && (
          <button type="button" className="to-latest" onClick={toLatest} aria-label="Jump to the latest message" title="Jump to the latest">
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 3v9.5M3.5 8.5 8 13l4.5-4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        )}
      </div>

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        {problem && <p className="banner" role="alert">{problem}</p>}
        {asking && <p className="waiting-note"><span>The agent asked you something and its session is waiting. Answer within a few minutes and it goes on where it stopped; after that it finishes what is certain and your answer starts a new session.</span></p>}
        {goal.status === "waiting" && goal.waitingFor === "budget" && <p className="waiting-note"><span>This goal has used its budget and starts nothing more. Allow it more, or leave it, under Needs you.</span></p>}
        {goal.status === "waiting" && goal.waitingFor === "draft" && <p className="waiting-note"><span>{goal.draft?.item ? "Edit the draft above and create the work item, or reply to have the request drafted again." : "Reply to have the request drafted again."}</span></p>}
        {goal.status === "waiting" && goal.question?.unmet && (
          <p className="waiting-note">
            <span>Accept what the author could not meet, or reply with what should happen instead. {goal.question.review ? "Accepting it sends the change to its review" : "Accepting it changes nothing in the code"}; a reply starts a new session on the same branch.</span>
            <button type="button" disabled={sending} onClick={() => { setSending(true); acceptUnmet(goal.id).catch((e: Error) => setProblem(e.message)).finally(() => setSending(false)); }}>Accept as it is</button>
          </p>
        )}
        {goal.status === "waiting" && goal.waitingFor === "question" && !goal.question?.unmet && <p className="waiting-note"><span>The session ended without an answer to its question. Your answer starts a new session on the same branch.</span></p>}
        {goal.status === "waiting" && goal.waitingFor === "plan" && (
          <p className="waiting-note">
            <span>{goal.plan?.state === "unclear" && goal.plan.questions.length === 0 ? "The check gave no usable plan. Reply to have the task looked at again, or build it as it stands." : goal.plan?.state === "unclear" ? "The planner has questions. Answer them below and the task is looked at again, or build it as it stands." : newTestsOpen(goal.plan) ? "The plan waits for you. Choose whether the new tests it describes are written, or reply to change it." : "The plan waits for you. Reply to change it, or build it."}</span>
            <BuildButtons plan={goal.plan} disabled={sending} onBuild={(newTests) => { setSending(true); acceptPlan(goal.id, newTests).catch((e: Error) => setProblem(e.message)).finally(() => setSending(false)); }} />
          </p>
        )}
        {live?.state === "waiting" && <p className="live-note"><span className="live-dot" />The session is open and waits for your message.{live.until ? ` Without one it delivers its work and ends at ${time(live.until)}.` : ""}</p>}
        {live?.state === "working" && live.queued > 0 && <p className="live-note">{live.queued === 1 ? "Your message is" : `${live.queued} messages are`} taken as soon as this turn ends.</p>}
        {opening && (
          <div className="open-chat" role="group" aria-label="Why are you stepping in?">
            <span className="muted">Why are you stepping in? The session opens on this branch and stays for your messages.</span>
            <div className="chips">
              {CHAT_REASONS.map((reason) => (
                <button type="button" key={reason.id} className="chip" disabled={sending} onClick={() => open(reason.id)}>{reason.label}</button>
              ))}
            </div>
          </div>
        )}
        <div className="composer-box">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // In a conversation Enter sends, as in any chat. A reply that starts a whole new session takes Ctrl+Enter.
            if (e.key === "Enter" && !e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey || (live !== undefined && !e.shiftKey))) {
              e.preventDefault();
              send();
            }
          }}
          rows={live ? 1 : 2}
          disabled={!canReply || sending}
          aria-label="Reply"
          placeholder={
            goal.reviewOnly
              ? "This pull request is only reviewed: no session changes its branch. Use Review again above"
              : live?.state === "finishing"
              ? "The session is delivering its work; you can reply once it has ended"
              : live?.state === "waiting"
              ? "Message the agent"
              : live
              ? "The agent is working. Write the next message, or stop this turn"
              : asking
              ? "Answer the agent's question; the session is waiting for it"
              : goal.status === "waiting"
              ? "Your answer goes to the next session on this task"
              : opening
              ? "A first message if you like, then pick why you are stepping in"
              : canReply
              ? goal.interactive ? "Reply to open the conversation again, in a new session on the same branch" : "Reply to start a follow-up session on the same branch and pull request"
              : working
                ? "You can reply once this session has finished"
                : atLimit && REPLYABLE.includes(goal.status)
                  ? `No more replies on this goal (${used} of ${maxFollowUps} used). Save what keeps going wrong as an instruction, or start a new task.`
                  : "This pull request is closed; start a new task instead"
          }
        />
        <div className="composer-actions">
          {canReply && <ModelSelect models={models} value={model} onChange={setModel} disabled={sending} />}
          <span className="muted hint">
            {live ? "Enter to send · Shift+Enter for a new line" : opening ? "Pick a reason above to open the chat" : canReply ? `${goal.interactive ? "Opens a new session" : `Follow-up ${used + 1} of ${maxFollowUps}`} · Ctrl+Enter to send` : ""}
          </span>
          {openable && <button type="button" className="quiet" aria-expanded={opening} onClick={() => setOpening(!opening)} title="Work on this task in a conversation: a session that stays open for your messages">Open chat</button>}
          {live && live.state !== "finishing" && <button type="button" className="quiet" onClick={() => control("finish")} title="The session delivers its work to the pull request and ends">Finish</button>}
          {live?.state === "working" && draft.trim().length < 2 ? (
            <button type="button" className="round stop" disabled={live.stopping} onClick={() => control("stop")} aria-label="Stop this turn" title="Stop this turn; the session stays open">
              <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="1.5" fill="currentColor" /></svg>
            </button>
          ) : (
            <button className="round send" disabled={!canReply || sending || draft.trim().length < 2} aria-label={sending ? "Sending" : "Send"} title="Send">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 13V3.5M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          )}
        </div>
        </div>
        {canReply && !live && (
          <label className="save-instruction">
            <input
              type="checkbox"
              checked={save}
              onChange={(e) => {
                setSave(e.target.checked);
                if (e.target.checked && !instruction) setInstruction(draft);
              }}
            />
            Also save as an instruction for every future session in {goal.repoId}
          </label>
        )}
        {canReply && !live && save && (
          <textarea
            className="instruction-text"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            rows={2}
            aria-label="Instruction"
            placeholder="Write it as a rule, for example: Exports always include archived orders, marked in their own column."
          />
        )}
      </form>
    </div>
  );
}
