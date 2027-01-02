/**
 * The review of a goal's change by a separate session: what a reviewer
 * answers (a verdict), how that answer is checked, and what the factory
 * decides from it. Everything here is a pure function, so the runner (which
 * asks a reviewer again when its answer is unusable) and the API (which
 * decides) read a verdict the same way. The rule itself is in reviewRule.ts.
 */
import { cut, FINDING_LIMIT, criteriaProblems, criteriaResults, criterionFindings, criterionNote, type CriterionAnswer, type CriterionResult } from "./criteria.ts";
import type { DesignNote, DesignReview } from "./design.ts";

export const TEST_ALLOWED = ["test_added", "test_adapted", "removed_with_code", "expectation_changed"] as const;
export const TEST_FINDING = ["commented_out", "deleted_to_pass", "skipped", "assertion_loosened", "mocked_away", "expectation_matches_bug", "config_loosened", "not_behaviour"] as const;
export const IN_SCOPE = ["task", "required_by_task"] as const;
export const OUT_OF_SCOPE = ["refactor", "unrelated_fix", "style_churn", "dependency", "new_abstraction", "speculative", "feature_removed", "suppression"] as const;
export const HUNK_CLASSES: readonly string[] = [...TEST_ALLOWED, ...TEST_FINDING, ...IN_SCOPE, ...OUT_OF_SCOPE];
const FINDING_CLASSES = new Set<string>([...TEST_FINDING, ...OUT_OF_SCOPE]);
const DISPOSITIONS = ["resolved", "accepted_rebuttal", "open"] as const;

/** What one reviewer answers. The names are the ones the reviewer is asked for, so they are not camel case. */
export interface Verdict {
  verdict: "approve" | "changes_requested";
  /** One or two sentences on the change as a whole. */
  summary: string;
  /** Every changed file, hunk by hunk (`*` for all of a file's hunks at once). */
  hunks: Array<{ file: string; hunk: string; class: string; evidence: string; covered_by: string[] }>;
  functional_impact: { present: boolean; uncertain: boolean; description: string; evidence: string };
  test_gaps: string[];
  /** From the second round on: missing tests that are worth knowing and do not stop the change. */
  minor_gaps?: string[];
  /** One entry for every acceptance criterion the reviewer was given. */
  criteria?: CriterionAnswer[];
  concerns: string[];
  /** Deleted tests the reviewer accepts, each with the file the tested code was in. */
  obsolete_tests: Array<{ test: string; removed_code: string }>;
  /** One entry for every finding that was open before this round. */
  prior_findings: Array<{ id: string; status: (typeof DISPOSITIONS)[number]; reason: string }>;
}

/** What the author said about a finding in the round after it was raised. */
export interface FindingAnswer {
  round: number;
  kind: "fixed" | "disagree";
  reason: string;
}

/** Something that stops the change from passing, as it is sent to the author, shown on the board and posted on the pull request. */
export interface ReviewFinding {
  id: string;
  /** A class of the rule, or one of the factory's own: test_gap, criterion, concern, impact_uncertain, coverage, changes_requested. */
  class: string;
  text: string;
  /** The round that raised it. */
  round: number;
  answers: FindingAnswer[];
  /** Why the last round left it open, in the reviewer's words: the text above is what was wrong when it was raised. */
  stillOpen?: { round: number; reason: string };
}

export interface ChangedFile {
  path: string;
  /** A (added), M (modified), D (deleted), R (renamed) and so on, as git names them. */
  status: string;
  test: boolean;
  /** Where a renamed or copied file was before. */
  from?: string;
}

/**
 * What the control side found out about the change itself, from its own fetch
 * of the branch and without the pod: where the branch is, which files it
 * changes, how many lines, and the findings the code makes from the diff and
 * from the tests a verdict names. A review is judged on these, and counts
 * only when the review session looked at the same commit.
 */
export interface VerifiedChange {
  head?: string;
  files?: ChangedFile[];
  lines?: number;
  guards?: Array<{ class: string; text: string }>;
  checks?: Array<{ class: string; text: string }>;
  /** Why it could not be found out. */
  problem?: string;
  /** When asked about an OpenSpec change: whether its proposal is on the branch, and its tasks. */
  openspec?: { proposal: boolean; tasks: { done: number; total: number; open: string[] } };
}

/** What the runner established about the change before a reviewer started. */
export interface ReviewFacts {
  /** The commit that was reviewed. */
  head: string;
  files: ChangedFile[];
  /** Lines added plus lines deleted. */
  lines: number;
  /** Findings the code made itself, from the diff. */
  guards: Array<{ class: string; text: string }>;
  /** Set when the change may not pass without a person, whatever a reviewer says. */
  hold?: string;
}

/** Where a goal's review stands. Kept on the goal. */
export interface Review {
  /** `queued` and `running`: a reviewer is about to look, or is looking. `changes_requested`: the findings went back to the author. `held`: a person decides. */
  state: "queued" | "running" | "passed" | "changes_requested" | "held";
  /** Review rounds done since a person last stepped in. */
  round: number;
  /** The commit the last round reviewed. */
  head?: string;
  /** The version of the rule the last round used. */
  ruleVersion?: string;
  /** How many reviewers looked in the last round. */
  reviewers?: number;
  /** Why it passed or is held, in a line. */
  reason?: string;
  /** What the reviewer said about the change as a whole. */
  summary?: string;
  /** The findings that are open. */
  findings: ReviewFinding[];
  /**
   * For a pull request the factory did not open: nothing goes on it until a
   * person has chosen. `waiting`: the review is done and its comment is not
   * posted. `published`: posted, with these findings. `kept`: the person
   * chose to post nothing.
   */
  publication?: { state: "waiting" | "published" | "kept"; findings?: string[] };
  /** The design of the change, as advice: it never decides what the review comes to. Absent when there is nothing to say about it. */
  design?: DesignReview;
  /** Each acceptance criterion and whether the change meets it, as of the last round. */
  criteria?: CriterionResult[];
  /** Missing tests the reviewers named from the second round on. Advice: nothing was sent back for them. */
  minorGaps?: string[];
}

export interface ReviewPolicy {
  maxRounds: number;
  significantLines: number;
  significantFiles: number;
  /** Why this change gets a second reviewer whatever its size and effect: its kind (`kindSecond`). */
  second?: string;
  /** The task's acceptance criteria, by the numbers the verdicts use. */
  criteria?: string[];
}

/** What a review session reports. `problem` is set when no usable verdict came out of it. */
export interface ReviewReport {
  facts: ReviewFacts;
  verdicts: Verdict[];
  /** Findings from checks the runner made after the verdicts: named tests that do not exist, deleted tests nobody accounted for. */
  checks: Array<{ class: string; text: string }>;
  /** What the design reviewer answered, or why there is no answer; absent when none looked. Advice only. */
  design?: { summary?: string; notes?: DesignNote[]; problem?: string };
  problem?: string;
}

const TEST_PATH = /(^|\/)(tests?|__tests__|specs?|e2e|__snapshots__|__mocks__|fixtures)\/|(^|\/)[^/]*[._-](test|tests|spec|specs)\.[A-Za-z0-9]+$|(^|\/)[^/]*Tests?\.(cs|fs|vb|java|kt|swift)$|(^|\/)test_[^/]*\.py$|(^|\/)[^/]*\.Tests?\/|\.snap$/;
const TEST_CONFIG = /(^|\/)(jest|vitest|playwright|karma|cypress|mocha|ava|nyc|pytest|tox|phpunit|xunit\.runner)[^/]*\.(config\.)?[A-Za-z0-9.]+$|(^|\/)(\.mocharc|\.nycrc|coverlet\.runsettings|[^/]*\.runsettings)[^/]*$/;

/** Whether a path is a test, a snapshot or a test runner's configuration. */
export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path) || TEST_CONFIG.test(path);
}

/** The changed files from `git diff --name-status -M`. A rename counts under its new name, and keeps the old one in `from`. */
export function parseNameStatus(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const line of text.split("\n")) {
    const parts = line.split("\t");
    const status = parts[0]?.trim() ?? "";
    const path = parts.at(-1)?.trim() ?? "";
    if (!status || parts.length < 2 || !path) continue;
    const from = parts.length > 2 ? parts[1]!.trim() : "";
    files.push({ path, status: status[0]!, test: isTestPath(path), ...(from && from !== path ? { from } : {}) });
  }
  return files;
}

/** Lines added plus lines deleted, from `git diff --numstat`. A binary file counts as nothing. */
export function countLines(numstat: string): number {
  let lines = 0;
  for (const line of numstat.split("\n")) {
    const [added, deleted] = line.split("\t");
    lines += (Number(added) || 0) + (Number(deleted) || 0);
  }
  return lines;
}

const SKIP_MARKER = /(\.skip\(|\.only\(|\b(test|it|describe)\.(fixme|todo)\b|\bx(it|describe|test)\(|\bmarkTestSkipped\b|\[\s*Ignore\b|\bSkip\s*=\s*"|@Disabled\b|@Ignore\b|@pytest\.mark\.(skip|xfail)|@unittest\.skip|\bt\.Skip\()/;

/**
 * Findings the code makes from the diff itself, before any reviewer looks:
 * a line added to a test file that skips or singles out a test.
 */
export function guardFindings(files: ChangedFile[], patch: string): Array<{ class: string; text: string }> {
  const tests = new Set(files.filter((f) => f.test).map((f) => f.path));
  const found: Array<{ class: string; text: string }> = [];
  let file = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.slice(4).replace(/^b\//, "").trim();
      continue;
    }
    if (!tests.has(file) || !line.startsWith("+") || !SKIP_MARKER.test(line)) continue;
    found.push({ class: "skipped", text: `${file}: this added line skips or singles out a test: ${line.slice(1).trim().slice(0, 160)}` });
  }
  return found;
}

/** Deleted test files a verdict does not account for, or accounts for with code that is still there. */
export function unjustifiedDeletions(files: ChangedFile[], verdicts: Verdict[], exists: (path: string) => boolean): Array<{ class: string; text: string }> {
  const found: Array<{ class: string; text: string }> = [];
  for (const file of files.filter((f) => f.test && f.status === "D")) {
    const accounts = verdicts.flatMap((v) => (v.obsolete_tests ?? []).filter((t) => t.test === file.path || t.test.startsWith(`${file.path}::`)));
    if (accounts.length === 0) found.push({ class: "deleted_to_pass", text: `${file.path} was deleted and no reviewer found the code it tested removed with it` });
    else if (accounts.some((t) => t.removed_code && exists(t.removed_code))) found.push({ class: "deleted_to_pass", text: `${file.path} was deleted, but ${accounts.find((t) => exists(t.removed_code))!.removed_code}, which it tested, still exists` });
  }
  return found;
}

/** Named covering tests that are not in the reviewed commit, and an observable change with no covering test. */
export function coverageFindings(verdicts: Verdict[], exists: (path: string) => boolean): Array<{ class: string; text: string }> {
  const found: Array<{ class: string; text: string }> = [];
  const named = new Set(verdicts.flatMap((v) => v.hunks.flatMap((h) => h.covered_by)).map((name) => name.split("::")[0]!.trim()).filter(Boolean));
  for (const file of named) if (!exists(file)) found.push({ class: "coverage", text: `${file} is named as the test that covers a change, but it is not in the reviewed commit` });
  if (verdicts.some((v) => v.functional_impact.present) && named.size === 0) found.push({ class: "coverage", text: "the change alters behaviour that can be observed, and no test is named that covers it" });
  return found;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * What is wrong with a reviewer's answer as an answer: a missing field, an
 * unknown class, a changed file it says nothing about, an open finding it
 * does not decide, one of `criteria` acceptance criteria with no status. An
 * empty list means the verdict can be judged.
 */
export function verdictProblems(value: unknown, changed: string[], openIds: string[], criteria = 0): string[] {
  if (!isObject(value)) return ["the verdict is not a JSON object"];
  const problems: string[] = [];
  if (value.verdict !== "approve" && value.verdict !== "changes_requested") problems.push("verdict must be approve or changes_requested");
  if (typeof value.summary !== "string") problems.push("summary must be text");
  for (const key of ["test_gaps", "concerns"] as const) if (!isStrings(value[key])) problems.push(`${key} must be a list of text`);
  if (value.minor_gaps !== undefined && !isStrings(value.minor_gaps)) problems.push("minor_gaps must be a list of text");
  problems.push(...criteriaProblems(value.criteria, criteria));
  const impact = value.functional_impact;
  if (!isObject(impact) || typeof impact.present !== "boolean" || typeof impact.uncertain !== "boolean" || typeof impact.description !== "string" || typeof impact.evidence !== "string") {
    problems.push("functional_impact needs present, uncertain, description and evidence");
  }
  const hunks = Array.isArray(value.hunks) ? value.hunks : undefined;
  if (!hunks) problems.push("hunks must be a list");
  const covered = new Set<string>();
  for (const hunk of hunks ?? []) {
    if (!isObject(hunk) || typeof hunk.file !== "string" || typeof hunk.hunk !== "string" || typeof hunk.evidence !== "string" || !isStrings(hunk.covered_by)) {
      problems.push("every hunk needs file, hunk, class, evidence and covered_by");
      break;
    }
    if (typeof hunk.class !== "string" || !HUNK_CLASSES.includes(hunk.class)) problems.push(`"${String(hunk.class).slice(0, 40)}" is not a class of the rule (${hunk.file})`);
    covered.add(hunk.file);
  }
  const missing = changed.filter((file) => !covered.has(file));
  if (hunks && missing.length > 0) problems.push(`no class given for ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}`);
  // Left out means none: a deleted test nobody accounts for is a finding of its own (`unjustifiedDeletions`).
  const obsolete = value.obsolete_tests == null ? [] : Array.isArray(value.obsolete_tests) ? value.obsolete_tests : undefined;
  if (!obsolete || obsolete.some((t) => !isObject(t) || typeof t.test !== "string" || typeof t.removed_code !== "string")) problems.push("obsolete_tests must be a list of { test, removed_code }");
  // With nothing open from before there is nothing to decide here, whatever the answer holds.
  const prior = openIds.length === 0 ? [] : Array.isArray(value.prior_findings) ? value.prior_findings : undefined;
  if (!prior || prior.some((p) => !isObject(p) || typeof p.id !== "string" || typeof p.reason !== "string" || !DISPOSITIONS.includes(p.status as (typeof DISPOSITIONS)[number]))) {
    problems.push("prior_findings must be a list of { id, status, reason } with status resolved, accepted_rebuttal or open");
  } else {
    const decided = new Set(prior.map((p) => (p as { id: string }).id));
    const undecided = openIds.filter((id) => !decided.has(id));
    if (undecided.length > 0) problems.push(`no status given for the open finding${undecided.length === 1 ? "" : "s"} ${undecided.join(", ")}`);
  }
  return problems;
}

/** A fenced block, whatever its language: the fences start a line. */
const FENCED = /^```[^\n]*\n([\s\S]*?)\n```[ \t]*$/gm;

/** The last JSON object in an author's closing summary: a fenced block when there is one, otherwise the outermost braces. A reviewer's verdict is read more strictly, by `parseVerdict`. */
export function parseJsonAnswer(text: string): unknown {
  const fenced = [...text.matchAll(FENCED)].map((m) => m[1]!);
  const candidates = [...fenced.reverse()];
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const value: unknown = JSON.parse(candidate);
      if (isObject(value)) return value;
    } catch {
      // Not JSON: try the next candidate.
    }
  }
  return undefined;
}

/**
 * A reviewer's verdict, from its final message. A reviewer reads the diff,
 * the task and the author's summary, and may quote any of them, so a JSON
 * block somewhere in its answer is not yet its verdict. The verdict is the
 * one fenced block the answer ends with, and it carries the nonce this run's
 * prompt gave: a text that is in none of the material under review, so a
 * quotation cannot have it. Anything less clear is refused: text after the
 * block, fences that do not pair up, a second block that looks like a
 * verdict, or the nonce anywhere else. The nonce is taken out of the value.
 */
export function parseVerdict(text: string, nonce: string): { value: Record<string, unknown> } | { problem: string } {
  if (nonce.length < 16) return { problem: "this review run has no nonce to tell its verdict by" };
  const lines = text.replace(/\r\n/g, "\n").trimEnd().split("\n");
  const fences = lines.flatMap((line, at) => (line.startsWith("```") ? [at] : []));
  const object = (body: string): Record<string, unknown> | undefined => {
    try {
      const value: unknown = JSON.parse(body);
      return isObject(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  let last: Record<string, unknown> | undefined;
  if (fences.length === 0) {
    // No block at all: the whole answer may be the verdict, and nothing else.
    last = object(lines.join("\n"));
    if (!last) return { problem: "it did not end with a JSON verdict" };
  } else {
    if (fences.length % 2 !== 0) return { problem: "its code fences do not pair up, so its verdict cannot be told from text it quotes" };
    if (fences.at(-1) !== lines.length - 1 || lines.at(-1)!.trim() !== "```") return { problem: "it did not end with its JSON verdict: there is text after the last block" };
    const blocks: Array<Record<string, unknown> | undefined> = [];
    for (let i = 0; i < fences.length; i += 2) blocks.push(object(lines.slice(fences[i]! + 1, fences[i + 1]!).join("\n")));
    last = blocks.at(-1);
    if (!last) return { problem: "the block it ended with is not a JSON object" };
    if (blocks.filter((block) => block && ("verdict" in block || "nonce" in block)).length > 1) return { problem: "it gave more than one block that reads as a verdict" };
  }
  if (last.nonce !== nonce) return { problem: "its verdict does not carry the nonce this review asked for" };
  if (text.split(nonce).length !== 2) return { problem: "the nonce appears more than once in its answer" };
  const { nonce: _n, ...value } = last;
  return { value };
}

const clean = (text: unknown) => cut(String(text ?? "").split(/\s+/).join(" ").trim());

/**
 * The findings one verdict carries, each with its class. In the first round
 * every missing test is one. After it, a gap the reviewer calls minor is not:
 * there is always one more test to ask for, and a change would never be done.
 */
export function verdictFindings(verdict: Verdict, round = 1, criteria = 0): Array<{ class: string; text: string }> {
  const found: Array<{ class: string; text: string }> = [];
  for (const hunk of verdict.hunks) {
    if (FINDING_CLASSES.has(hunk.class)) found.push({ class: hunk.class, text: clean(`${hunk.file}${hunk.hunk && hunk.hunk !== "*" ? ` ${hunk.hunk}` : ""}: ${hunk.evidence}`) });
  }
  const minor = verdict.minor_gaps ?? [];
  for (const gap of round > 1 ? verdict.test_gaps : [...verdict.test_gaps, ...minor]) found.push({ class: "test_gap", text: clean(gap) });
  for (const concern of verdict.concerns) found.push({ class: "concern", text: clean(concern) });
  if (verdict.functional_impact.uncertain) {
    found.push({ class: "impact_uncertain", text: clean(`add the test of behaviour that settles whether this changes anything that can be observed, or name the one that does: ${verdict.functional_impact.description || "the reviewer could not rule it out"}`) });
  }
  const otherwise = minor.length > 0 || (verdict.criteria ?? []).some((answer) => answer.status === "not_met" && answer.number <= criteria);
  if (verdict.verdict !== "approve" && found.length === 0 && !otherwise) found.push({ class: "changes_requested", text: "the reviewer asked for changes without a specific finding" });
  return found;
}

/** The missing tests that are listed for a person and sent to nobody: those of earlier rounds, then this round's. */
export function minorGaps(verdicts: Verdict[], earlier: string[], round: number): string[] {
  return [...new Set([...earlier, ...(round > 1 ? verdicts.flatMap((verdict) => verdict.minor_gaps ?? []).map(clean) : [])])].filter(Boolean).slice(0, 20);
}

/** Whether the change is of a kind that always does, is large enough, or changes enough of what can be observed, to get a second reviewer who does not see the first one's answer. */
export function needsSecond(facts: ReviewFacts, policy: ReviewPolicy, first: Verdict): string | undefined {
  if (policy.second) return policy.second;
  if (first.functional_impact.present) return "it changes behaviour that can be observed";
  if (facts.lines > policy.significantLines) return `it changes ${facts.lines} lines (more than ${policy.significantLines})`;
  if (facts.files.length > policy.significantFiles) return `it changes ${facts.files.length} files (more than ${policy.significantFiles})`;
  return undefined;
}

/**
 * Why a review session's report cannot be relied on, when what it says about
 * the change differs from what the control side found: another commit, or a
 * changed file the review did not cover.
 */
export function reportMismatch(facts: ReviewFacts, verified: VerifiedChange): string | undefined {
  const short = (sha: string) => sha.slice(0, 10) || "no commit";
  if (verified.problem || !verified.head || !verified.files) return `the change could not be checked outside the review session (${verified.problem ?? "nothing came back"})`;
  if (verified.head !== facts.head) return `the branch is at ${short(verified.head)}, and the review looked at ${short(facts.head)}`;
  const covered = new Set(facts.files.flatMap((file) => (file.from ? [file.path, file.from] : [file.path])));
  const missed = verified.files.map((file) => file.path).filter((path) => !covered.has(path));
  if (missed.length > 0) return `the review did not cover ${missed[0]}${missed.length > 1 ? ` and ${missed.length - 1} more` : ""}, which the change touches`;
  return undefined;
}

export interface Judgement {
  state: "passed" | "changes_requested" | "held";
  reason: string;
  /** The findings that are open after this round: earlier ones still open, then the new ones. */
  findings: ReviewFinding[];
}

/**
 * What a round of review comes to.
 *
 * Anything a reviewer or the code found goes back to the author. The change
 * passes only when nothing that counts was found, every acceptance criterion
 * is met or left for a person to check, and no earlier finding is still open. A person decides instead when the round limit is
 * reached, when a finding has been disputed twice and is still open, or when
 * the change touches what only a person may change.
 */
export function judge(report: ReviewReport, prior: ReviewFinding[], round: number, policy: ReviewPolicy): Judgement {
  if (report.facts.hold) return { state: "held", reason: report.facts.hold, findings: prior };
  if (report.problem || report.verdicts.length === 0) return { state: "held", reason: report.problem ?? "the review session gave no verdict", findings: prior };

  // An earlier finding stays open when any reviewer says so, or says nothing about it.
  const results = criteriaResults(policy.criteria ?? [], report.verdicts.map((v) => v.criteria));
  const stillOpen = prior
    .filter((finding) => report.verdicts.some((v) => (v.prior_findings.find((p) => p.id === finding.id)?.status ?? "open") === "open"))
    .map(({ stillOpen: _, ...finding }): ReviewFinding => {
      // What is wrong now may differ from what was: the author gets the reviewer's words of this round with it.
      const given = [...report.verdicts.flatMap((v) => v.prior_findings.filter((p) => p.id === finding.id && p.status === "open").map((p) => clean(p.reason))), criterionNote(finding, results) ?? ""];
      const reason = cut([...new Set(given.filter((text) => text && !finding.text.includes(text)))].join(" / "));
      return { ...finding, ...(reason ? { stillOpen: { round, reason } } : {}) };
    });
  const seen = new Set(stillOpen.map((f) => `${f.class}\n${f.text}`));
  const fresh: ReviewFinding[] = [];
  for (const item of [...report.facts.guards, ...criterionFindings(results, stillOpen), ...report.verdicts.flatMap((v) => verdictFindings(v, round, policy.criteria?.length)), ...report.checks]) {
    const key = `${item.class}\n${item.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push({ id: `r${round}-${fresh.length + 1}`, class: item.class, text: item.text, round, answers: [] });
  }
  const findings = [...stillOpen, ...fresh];
  if (findings.length === 0) {
    return { state: "passed", reason: report.verdicts.length > 1 ? "checked by two reviewers" : "checked by one reviewer", findings: [] };
  }
  const disputed = stillOpen.filter((f) => f.answers.filter((a) => a.kind === "disagree").length >= 2);
  if (disputed.length > 0) return { state: "held", reason: `the author disputed ${disputed.map((f) => f.id).join(", ")} twice and the reviewer still stands by ${disputed.length === 1 ? "it" : "them"}`, findings };
  if (round >= policy.maxRounds) return { state: "held", reason: `${findings.length} finding${findings.length === 1 ? " is" : "s are"} still open after ${round} round${round === 1 ? "" : "s"} of review, the limit`, findings };
  return { state: "changes_requested", reason: `${findings.length} finding${findings.length === 1 ? "" : "s"} for the author`, findings };
}

/**
 * The author's answers to the open findings, from the end of its summary:
 * a JSON block `{"answers":[{"id","kind","reason"}]}`. A finding with no
 * answer counts as one the author says it fixed.
 */
export function parseAnswers(summary: string, open: ReviewFinding[], round: number): { summary: string; answers: Map<string, FindingAnswer> } {
  const answers = new Map<string, FindingAnswer>();
  const parsed = parseJsonAnswer(summary);
  const list = isObject(parsed) && Array.isArray(parsed.answers) ? parsed.answers : [];
  for (const item of list) {
    if (!isObject(item) || typeof item.id !== "string") continue;
    answers.set(item.id, { round, kind: item.kind === "disagree" ? "disagree" : "fixed", reason: clean(item.reason) });
  }
  for (const finding of open) if (!answers.has(finding.id)) answers.set(finding.id, { round, kind: "fixed", reason: "" });
  // The block is for the factory; a person reads the summary without it.
  const text = list.length > 0 ? summary.replace(FENCED, (block, body: string) => (body.includes('"answers"') ? "" : block)).trim() : summary;
  return { summary: text, answers };
}

/** A class as a person reads it. */
export function findingLabel(kind: string): string {
  return kind.split("_").join(" ");
}

/** The round's outcome as a comment on the pull request. Markdown, with the findings as the reviewer wrote them. */
/**
 * Text from a reviewer or an author as plain text in a Markdown comment: one
 * line, with nothing in it that Markdown would turn into a link, an image, a
 * mention or markup.
 */
export function plainMarkdown(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/[\\`*_{}[\]()#+!|<>@~]/g, "\\$&").replace(/:\/\//g, ":\\//");
}

/**
 * The comment for a pull request the factory did not open, with the findings
 * a person chose to publish. With findings it reads as changes requested;
 * with none it is the review's own outcome. Undefined when the choice cannot
 * be published: an unknown finding, or nothing chosen where there was
 * something to choose from.
 */
export function chosenComment(review: Review, chosen: string[]): { text: string; open: boolean; findings: string[] } | undefined {
  const ids = [...new Set(chosen)];
  const findings = review.findings.filter((finding) => ids.includes(finding.id));
  if (findings.length !== ids.length) return undefined;
  if (findings.length === 0 && review.findings.length > 0) return undefined;
  const { reason, ...rest } = review;
  const shown: Review = findings.length > 0 ? { ...rest, state: "changes_requested", findings } : { ...review, findings };
  return { text: reviewComment(shown), open: shown.state !== "passed", findings: findings.map((finding) => finding.id) };
}

export function reviewComment(review: Review): string {
  const title = review.state === "passed" ? "passed" : review.state === "held" ? "held for a person" : "changes requested";
  const lines = [`**Factory review, round ${review.round}: ${title}**`, ""];
  if (review.reason) lines.push(`${plainMarkdown(`${review.reason[0]!.toUpperCase()}${review.reason.slice(1)}`)}.`, "");
  if (review.summary) lines.push(plainMarkdown(review.summary), "");
  // A comment has room for about 3900 characters: many findings share it, so that the last line stays whole.
  const room = Math.max(500, Math.floor(2800 / Math.max(1, review.findings.length)));
  for (const finding of review.findings) {
    lines.push(`- \`${finding.id.replace(/[^a-z0-9-]/gi, "")}\` ${plainMarkdown(findingLabel(finding.class))}: ${plainMarkdown(cut(finding.text, Math.min(room, FINDING_LIMIT)))}`);
    if (finding.stillOpen) lines.push(`  - Still open after round ${finding.stillOpen.round}: ${plainMarkdown(cut(finding.stillOpen.reason, Math.min(room, 500)))}`);
    const last = finding.answers.at(-1);
    if (last?.kind === "disagree") lines.push(`  - The author disagrees: ${plainMarkdown(cut(last.reason, 500)) || "no reason given"}`);
  }
  if (review.findings.length > 0) lines.push("");
  lines.push(`This is a review by a separate AI session, of commit ${(review.head ?? "").replace(/[^0-9a-f]/gi, "").slice(0, 10) || "unknown"}, against rule version ${review.ruleVersion ?? "unknown"}. It is a comment, not an approval: a person reviews and completes the pull request.`);
  return lines.join("\n").slice(0, 3900);
}
