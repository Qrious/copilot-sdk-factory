/**
 * Takes secrets out of what a session pod sends before it is stored or shown:
 * the session's own token and the Copilot token. The runner already does this
 * for command output and its own errors; this is the same thing at the door,
 * for everything else (what the model says, summaries, review text), since a
 * pod is not trusted to do it.
 */
export function scrub<T>(value: T, secrets: Array<string | undefined>): T {
  let text = JSON.stringify(value);
  if (text === undefined) return value;
  for (const secret of secrets) {
    // A short string is no secret worth the false matches.
    if (!secret || secret.length < 12) continue;
    // As it appears inside a JSON string.
    text = text.split(JSON.stringify(secret).slice(1, -1)).join("[secret]");
  }
  return JSON.parse(text) as T;
}
