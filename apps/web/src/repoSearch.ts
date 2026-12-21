// Finding a repository in a long list: every word typed has to be somewhere
// in its id, project or repository name. No drawing here.

export interface RepoChoice {
  id: string;
  project: string;
  repository: string;
}

/** The repositories that fit what was typed, best first: an id that starts with it, then an id that holds it, then the rest. */
export function matchRepos<T extends RepoChoice>(repos: T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return repos;
  const whole = words.join(" ");
  const rank = (repo: T) => (repo.id.toLowerCase().startsWith(whole) ? 0 : words.every((word) => repo.id.toLowerCase().includes(word)) ? 1 : 2);
  return repos
    .filter((repo) => words.every((word) => `${repo.id} ${repo.project} ${repo.repository}`.toLowerCase().includes(word)))
    .map((repo, i) => ({ repo, i, rank: rank(repo) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((entry) => entry.repo);
}
