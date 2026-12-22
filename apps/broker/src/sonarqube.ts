import { plainText, type SonarCondition, type SonarHotspot, type SonarIssue, type SonarReport, type SonarRule } from "@cf/shared/sonarqube";

// The broker's reads of SonarQube Server's web API, for a session that asks
// what was found on its pull request. Read only: nothing here changes an
// issue, a hotspot or a setting. The token is the broker's and goes to the
// configured server only: no request follows a redirect.

/** The most issues read for one pull request (four pages of SonarQube's largest page). */
const MAX_ISSUES = 2000;
const PAGE = 500;

export class SonarError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Fetch = typeof fetch;
type Json = Record<string, unknown>;
const text = (value: unknown, max = 500): string => (typeof value === "string" ? value.slice(0, max) : "");
const line = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined);
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((v): v is Json => typeof v === "object" && v !== null) : []);

async function ask(server: string, token: string, path: string, params: Record<string, string>, what: string, fetchImpl: Fetch): Promise<Json> {
  const url = `${server}${path}?${new URLSearchParams(params)}`;
  let response: Response;
  try {
    // A user token is the user name of basic authentication, with an empty password: every SonarQube Server version takes that.
    response = await fetchImpl(url, { headers: { authorization: `Basic ${Buffer.from(`${token}:`).toString("base64")}`, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new SonarError(502, `SonarQube could not be reached for ${what}. Check sonarqube.url in factory.yaml and that the broker can reach it.`);
  }
  if (response.status === 401 || response.status === 403) throw new SonarError(502, `SonarQube refused the factory's token for ${what} (${response.status}). It needs Browse permission on the project.`);
  if (response.status === 404) throw new SonarError(404, `SonarQube does not know ${what}. A pull request is there only after its pipeline has analysed it.`);
  if (!response.ok) throw new SonarError(502, `SonarQube answered ${response.status} for ${what}`);
  try {
    return (await response.json()) as Json;
  } catch {
    throw new SonarError(502, `SonarQube's answer for ${what} was not JSON`);
  }
}

/** The file of an issue: SonarQube names it "<project>:<path>". */
function fileOf(component: unknown, project: string): string {
  const key = text(component, 1000);
  return key === project ? "" : key.startsWith(`${project}:`) ? key.slice(project.length + 1) : key;
}

/** The open issues, the quality gate and the hotspots to review of one pull request of one project. */
export async function sonarReport(server: string, token: string, project: string, pullRequest: number, fetchImpl: Fetch = fetch): Promise<SonarReport> {
  const pr = String(pullRequest);
  const what = `pull request ${pr} of project ${project}`;
  const issues: SonarIssue[] = [];
  let total = 0;
  for (let page = 1; issues.length < MAX_ISSUES; page += 1) {
    const answer = await ask(server, token, "/api/issues/search", { componentKeys: project, pullRequest: pr, resolved: "false", ps: String(PAGE), p: String(page) }, what, fetchImpl);
    const found = list(answer.issues);
    const paging = (typeof answer.paging === "object" && answer.paging !== null ? answer.paging : {}) as Json;
    total = typeof paging.total === "number" ? paging.total : typeof answer.total === "number" ? answer.total : issues.length + found.length;
    for (const issue of found) {
      // The search is SonarQube's, the project is ours: an issue of another project is not passed on.
      if (typeof issue.project === "string" && issue.project !== project) continue;
      const effort = text(issue.effort, 20);
      issues.push({
        key: text(issue.key, 100), rule: text(issue.rule, 200), severity: text(issue.severity, 20) || "UNKNOWN", type: text(issue.type, 30) || "UNKNOWN",
        file: fileOf(issue.component, project), ...(line(issue.line) !== undefined ? { line: line(issue.line)! } : {}), message: text(issue.message), ...(effort ? { effort } : {}),
      });
    }
    if (found.length < PAGE || issues.length >= total) break;
  }

  const gateAnswer = await ask(server, token, "/api/qualitygates/project_status", { projectKey: project, pullRequest: pr }, `the quality gate of ${what}`, fetchImpl);
  const status = (typeof gateAnswer.projectStatus === "object" && gateAnswer.projectStatus !== null ? gateAnswer.projectStatus : {}) as Json;
  const failing: SonarCondition[] = list(status.conditions).filter((c) => c.status === "ERROR").map((c) => ({ metric: text(c.metricKey, 100), actual: text(c.actualValue, 40), comparator: text(c.comparator, 10), threshold: text(c.errorThreshold, 40) }));

  // Hotspots and the analysed commit are extras: an edition or version without them still gives the issues.
  const hotspots: SonarHotspot[] = [];
  try {
    const answer = await ask(server, token, "/api/hotspots/search", { projectKey: project, pullRequest: pr, status: "TO_REVIEW", ps: String(PAGE) }, `the hotspots of ${what}`, fetchImpl);
    for (const h of list(answer.hotspots)) {
      hotspots.push({
        key: text(h.key, 100), rule: text(h.ruleKey, 200), probability: text(h.vulnerabilityProbability, 20) || "UNKNOWN", category: text(h.securityCategory, 60),
        file: fileOf(h.component, project), ...(line(h.line) !== undefined ? { line: line(h.line)! } : {}), message: text(h.message),
      });
    }
  } catch {
    // Left empty.
  }
  let analysis: SonarReport["analysis"];
  try {
    const answer = await ask(server, token, "/api/project_pull_requests/list", { project }, `the pull requests of project ${project}`, fetchImpl);
    const own = list(answer.pullRequests).find((entry) => String(entry.key) === pr);
    const at = text(own?.analysisDate, 40);
    const commit = text((own?.commit as Json | undefined)?.sha, 64);
    if (at || /^[0-9a-f]{7,64}$/.test(commit)) analysis = { ...(at ? { at } : {}), ...(/^[0-9a-f]{7,64}$/.test(commit) ? { commit } : {}) };
  } catch {
    // Left out.
  }

  return { project, pullRequest, ...(analysis ? { analysis } : {}), gate: { status: text(status.status, 20) || "NONE", failing }, total, issues: issues.slice(0, MAX_ISSUES), hotspots };
}

/** What a rule means, as plain text. */
export async function sonarRule(server: string, token: string, key: string, fetchImpl: Fetch = fetch): Promise<SonarRule> {
  const answer = await ask(server, token, "/api/rules/show", { key }, `rule ${key}`, fetchImpl);
  const rule = (typeof answer.rule === "object" && answer.rule !== null ? answer.rule : {}) as Json;
  const sections = list(rule.descriptionSections).map((section) => text(section.content, 20_000)).filter(Boolean);
  const html = sections.length > 0 ? sections.join("\n") : text(rule.htmlDesc, 40_000) || text(rule.mdDesc, 40_000);
  const severity = text(rule.severity, 20);
  const type = text(rule.type, 30);
  return { key: text(rule.key, 200) || key, name: text(rule.name, 300), ...(severity ? { severity } : {}), ...(type ? { type } : {}), description: plainText(html) || "SonarQube gives no description for this rule." };
}
