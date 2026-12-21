import { existsSync, readFileSync } from "node:fs";

/**
 * The factory owner's private instructions: Markdown files in the
 * git-ignored instructions/ folder, which deploy.sh loads into the cluster.
 * `_all.md` applies to every session, `<repo-id>.md` to that repository's.
 * They are given to the agent as system instructions.
 */
export interface Instructions {
  text?: string;
  files: string[];
}

const LIMIT = 64 * 1024;

/** Adds the instructions saved on the board (from replies) after the files. */
export function withSaved(files: Instructions, saved: Array<{ text: string }>): Instructions {
  if (saved.length === 0) return files;
  const section = ["Instructions saved from earlier corrections in this repository:", ...saved.map((i) => `- ${i.text.replace(/\n+/g, " ")}`)].join("\n");
  return {
    text: files.text ? `${files.text}\n\n${section}` : section,
    files: [...files.files, `saved on the board (${saved.length})`],
  };
}

export function loadInstructions(dir: string, repoId: string): Instructions {
  const parts: string[] = [];
  const files: string[] = [];
  for (const name of ["_all.md", `${repoId}.md`]) {
    const path = `${dir}/${name}`;
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8").trim();
    if (!text) continue;
    parts.push(text);
    files.push(name);
  }
  if (parts.length === 0) return { files };
  const text = parts.join("\n\n");
  return { text: text.length > LIMIT ? `${text.slice(0, LIMIT)}\n\n[The instructions were cut at ${LIMIT} characters.]` : text, files };
}
