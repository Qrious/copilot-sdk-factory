import type { FactoryConfig, PrBuild, PrFeedback, RepoConfig, VerifiedChange } from "@cf/shared";
import { FOR_FEEDBACK, collectFeedback, getPullRequestBuilds as pipelineBuilds, type BuildDetail, type CreatedPullRequest, type PullRequestDetails, type PullRequestInput, type PullRequestSeen } from "./ado.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { changeFromGit, getGitHubChange } from "./change.ts";
import { githubUpstream, proxyGit, type GitTarget, type GitUpstream } from "./gitProxy.ts";
import * as gh from "./github.ts";
import { serveSshGit, sshAccess, sshBranchTip, sshCreateBranch, type SshGit } from "./sshGit.ts";

/** A repository the broker reaches over SSH: a session's git requests are answered from the broker's copy of it. */
export interface SshUpstream {
  ssh: SshGit;
  repo: GitTarget;
}

/** Answers one git request of a session, wherever the repository is and however the broker reaches it. */
export function serveGit(req: IncomingMessage, res: ServerResponse, to: GitUpstream | SshUpstream, upstreamPath: string, pushTo?: string, stillAllowed?: () => Promise<unknown>): Promise<void> {
  // Over SSH a push can wait its turn at the broker's copy: `stillAllowed` is asked again when its turn comes.
  return "ssh" in to ? serveSshGit(req, res, to.ssh, to.repo, upstreamPath, pushTo, stillAllowed) : proxyGit(req, res, to, upstreamPath, pushTo);
}

/**
 * What the broker does with a repository's host, whichever it is: Azure
 * DevOps or GitHub. The broker's routes ask the repository's own host and
 * never name one, so a session, a goal and the board see no difference.
 */
export interface RepoHostApi {
  name: "Azure DevOps" | "GitHub";
  openPullRequest(repo: RepoConfig, input: PullRequestInput): Promise<CreatedPullRequest>;
  findPullRequest(repo: RepoConfig, branch: string): Promise<(CreatedPullRequest & { targetBranch: string }) | undefined>;
  pullRequestState(repo: RepoConfig, id: number): Promise<PullRequestSeen>;
  pullRequestDetails(repo: RepoConfig, id: number): Promise<PullRequestDetails>;
  comment(repo: RepoConfig, id: number, text: string, open: boolean): Promise<void>;
  feedback(repo: RepoConfig, id: number, want: { builds: boolean; comments: boolean }): Promise<{ feedback: PrFeedback; problems: string[] }>;
  builds(repo: RepoConfig, id: number, detail: BuildDetail): Promise<PrBuild[]>;
  branchTip(repo: RepoConfig, branch: string): Promise<string | undefined>;
  createBranch(repo: RepoConfig, branch: string, from: string): Promise<{ commit: string }>;
  /** What a branch changes, from the broker's own fetch. `repo` says which branch it is compared with. */
  change(repo: RepoConfig, branch: string, verdicts?: unknown[], openspecChange?: string): Promise<VerifiedChange>;
  /** Where git requests for a repository go: the session's own, or one alongside it. */
  git(target: GitTarget): GitUpstream | SshUpstream;
}

/**
 * GitHub, with the factory's token, and with `ssh` (`github.git: ssh`) the
 * factory's SSH key for everything git: fetch, push, a branch's tip and a
 * new branch. Pull requests, comments and builds are GitHub's API either
 * way, which has no SSH. The builds of a pull request are read
 * where the repository says they run (`ci`): GitHub's own checks, pipelines
 * in Azure DevOps that build the repository, or both. A check that Azure
 * Pipelines reports to GitHub is left out when the pipelines are read
 * themselves, so that no build shows twice.
 */
export function githubHost(config: FactoryConfig, token: string, adoPat: string, replace: Partial<RepoHostApi> = {}, ssh?: SshGit): RepoHostApi {
  const github: gh.GitHub = { url: config.github.url, apiUrl: config.github.apiUrl, token };
  const own: Omit<RepoHostApi, "feedback"> = {
    name: "GitHub",
    openPullRequest: (repo, input) => gh.createDraftPullRequest(github, repo, input),
    findPullRequest: (repo, branch) => gh.findOpenPullRequest(github, repo, branch),
    pullRequestState: (repo, id) => gh.getPullRequestState(github, repo, id),
    pullRequestDetails: (repo, id) => gh.getPullRequestDetails(github, repo, id),
    comment: (repo, id, text) => gh.commentOnPullRequest(github, repo, id, text),
    async builds(repo, id, detail) {
      const ci = repo.ci ?? ["github-actions"];
      const read: PrBuild[] = [];
      if (ci.includes("github-actions")) read.push(...await gh.getPullRequestBuilds(github, repo, id, detail, ci.includes("azure-pipelines") ? [gh.AZURE_PIPELINES_APP] : []));
      if (ci.includes("azure-pipelines") && repo.pipelines) {
        // The pipelines are in a project of Azure DevOps; the repository they build is named as GitHub names it.
        read.push(...await pipelineBuilds(config.azureDevOps.organization, { ...repo, project: repo.pipelines.project }, adoPat, id, detail, { repositoryId: `${repo.project}/${repo.repository}`, repositoryType: config.github.url === "https://github.com" ? "GitHub" : "GitHubEnterprise" }));
      }
      return read;
    },
    branchTip: (repo, branch) => (ssh ? sshBranchTip(ssh, repo, branch) : gh.branchTip(github, repo, branch)),
    createBranch: (repo, branch, from) => (ssh ? sshCreateBranch(ssh, repo, branch, from) : gh.createBranch(github, repo, branch, from)),
    change: (repo, branch, verdicts, openspecChange) => (ssh ? changeFromGit(sshAccess(ssh, repo), repo.defaultBranch, branch, verdicts, openspecChange) : getGitHubChange(github, repo, branch, verdicts, openspecChange)),
    git: (target) => (ssh ? { ssh, repo: target } : githubUpstream(github, target)),
  };
  const host = { ...own, ...replace };
  return {
    ...host,
    feedback: replace.feedback ?? ((repo, id, want) => collectFeedback(want, () => host.builds(repo, id, FOR_FEEDBACK), () => gh.getPullRequestComments(github, repo, id))),
  };
}
