import { useEffect, useId, useRef, useState } from "react";
import { matchRepos, type RepoChoice } from "./repoSearch.ts";

/**
 * Picking a repository from a list that can be long: a field to type in, and
 * the repositories that fit below it. Arrow keys move, Enter picks, Escape
 * closes and puts the chosen one back.
 */
export function RepoSelect({ repos, value, onChange }: { repos: RepoChoice[]; value: string; onChange: (id: string) => void }) {
  const chosen = repos.find((repo) => repo.id === value);
  const label = (repo: RepoChoice | undefined) => (repo ? `${repo.id} (${repo.project})` : "");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const found = matchRepos(repos, query);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, open]);
  const close = () => {
    setOpen(false);
    setQuery("");
  };
  const pick = (repo: RepoChoice | undefined) => {
    if (repo) onChange(repo.id);
    close();
  };
  return (
    <span className="repo-select">
      <input
        className="mono"
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && found[active] ? `${id}-${active}` : undefined}
        value={open ? query : label(chosen)}
        placeholder={open ? `Search ${repos.length} repositories` : "Pick a repository"}
        spellCheck={false}
        autoComplete="off"
        // Focus alone does not open the list (a dialog focuses its first field); the name is selected, so typing replaces it.
        onFocus={(e) => e.target.select()}
        onClick={() => setOpen(true)}
        onBlur={close}
        onChange={(e) => {
          setOpen(true);
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!open) return setOpen(true);
            if (found.length > 0) setActive((active + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length);
          } else if (e.key === "Enter" && open) {
            // Picks a repository; it must not send the form.
            e.preventDefault();
            pick(found[active]);
          } else if (e.key === "Escape" && open) {
            e.stopPropagation();
            close();
          }
        }}
      />
      {open && (
        <ul className="repo-options" role="listbox" id={`${id}-list`} ref={list}>
          {found.map((repo, i) => (
            <li
              key={repo.id}
              id={`${id}-${i}`}
              role="option"
              aria-selected={repo.id === value}
              className={i === active ? "active" : undefined}
              // Before the field loses focus, which would close the list.
              onMouseDown={(e) => {
                e.preventDefault();
                pick(repo);
              }}
              onMouseEnter={() => setActive(i)}
            >
              <span className="mono">{repo.id}</span>
              <span className="muted">{repo.project}{repo.repository !== repo.id ? ` · ${repo.repository}` : ""}</span>
            </li>
          ))}
          {found.length === 0 && <li className="none muted" role="presentation">No repository fits "{query}".</li>}
        </ul>
      )}
    </span>
  );
}
