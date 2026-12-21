import DOMPurify from "dompurify";
import { useEffect, useRef, useState } from "react";
import type { Ticket, TicketDetail } from "@cf/shared/types";
import { getTicket } from "./api.ts";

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

export function TicketModal({ ticket, onClose }: { ticket: Ticket; onClose: () => void }) {
  const [detail, setDetail] = useState<TicketDetail>();
  const [problem, setProblem] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    let current = true;
    getTicket(ticket.id).then(
      (loaded) => current && setDetail(loaded),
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

      <div className="dialog-actions">
        {link && (
          <a href={link} target="_blank" rel="noreferrer noopener">
            Open in Azure DevOps
          </a>
        )}
        <button className="primary" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </div>
    </dialog>
  );
}
