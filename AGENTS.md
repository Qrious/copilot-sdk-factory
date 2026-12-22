# AGENTS.md

Instructions for AI coding agents (and people) working on this repository.
Read this first, then [README.md](README.md) for what the project is and
[docs/design.md](docs/design.md) for why it is shaped this way.

## The project in one paragraph

A local software factory: a person starts a goal on a web board, the API
starts a Kubernetes Job for it, a runner in that pod drives GitHub Copilot
through the Copilot SDK against a clone of one Azure DevOps repository, and the
result is a pushed branch and a draft pull request. The session pod is fenced
in: it can talk only to the **broker** (which holds every credential) and the
**egress gateway** (which lets out only allowlisted host names). Phase 1 of 5
is built, and so is the review session of Phase 5 (a separate, read-only
session that reviews each change, off unless switched on); the other phases
(ticket intake, OpenSpec flow, inbox, telemetry) are described in the design,
section 10.

## First steps

Needs Node 24 (it runs TypeScript directly; there is no build step for the
services).

```bash
npm install
```

```bash
npm run typecheck
```

```bash
npm test
```

All three should pass before you change anything. To see the app, run
`npm run build:web` and then `npm run dev:api`, and open http://localhost:8080
(a simulated session stands in for the cluster).

## Commands

| Command | What it does | When to run it |
|---|---|---|
| `npm run typecheck` | `tsc` over the services, tests and e2e, then the web app | After every change |
| `npm test` | Unit tests (`node --test`), about a second | After every change |
| `npm run build:web` | Builds the board into `apps/web/dist` | Before `dev:api`, after web changes |
| `npm run dev:api` | API and board with a simulated session, no cluster | To look at the board |
| `npm run e2e` | k3s in Docker, the real manifests, a fake Azure DevOps, a scripted agent; five to ten minutes | After changing the runner, broker, gateway, API launcher or anything in `deploy/` |
| `kubectl kustomize deploy` | Renders the manifests | After changing `deploy/` |

`e2e/run.sh` options: `KEEP=1` keeps the cluster (it prints the KUBECONFIG),
and `SKIP_BUILD=1` reuses the images already built. With `SKIP_BUILD=1` the
pods run **the old code**; rebuild after any change to `apps/` or `packages/`.

## Layout

| Path | What lives there |
|---|---|
| `apps/api/src` | `factory.ts` (goal state machine, scheduling, backpressure, stop trigger, pause, goals from tickets), `launcher.ts` (the session Job spec and the Kubernetes calls), `server.ts` (public and internal HTTP), `store.ts` (memory and Postgres: goals, events, factory state, saved instructions), `tickets.ts` (the cached ticket list), `catalog.ts` and `catalogRoutes.ts` (skills and MCP servers: validation, storage in their own tables, routes, the OAuth callback), `mcpOAuth.ts` (OAuth sign-in for remote MCP servers: discovery, registration, PKCE, token renewal), `dev.ts` (the simulated session and its simulated review) |
| `apps/broker/src` | `server.ts` (session endpoints), `gitProxy.ts`, `localGit.ts` (repositories alongside from a local clone), `feedProxy.ts` (Azure Artifacts), `tickets.ts` (work item query, current sprint, one item's details), `instructions.ts` (private and saved instructions), `mcpProxy.ts` (remote MCP servers, with their stored headers, and the session's catalog), `ado.ts` (Azure DevOps REST calls, including the review's comment on a pull request and a pull request's builds and comments), `change.ts` (what a branch changes, from the broker's own git fetch), `sonarqube.ts` (SonarQube's findings on a pull request, read only), `scrub.ts` (tokens taken out of what a pod sends) |
| `apps/runner/src` | `main.ts` (the session from start to report), `workspace.ts` (clone, repositories alongside, base branch, follow-ups, getting commits onto the goal's branch), `app.ts` (factory-app settings, the Docker check), `session.ts` (Copilot SDK, prompt, system instructions, permission handler hookup), `permissions.ts` (the rules), `shellOutput.ts` (command output for the board: capped, with the session's tokens taken out), `catalog.ts` (skills to SKILL.md files, MCP servers to SDK config), `review.ts` (a review session: the packet, the reviewer's prompt, asking for a verdict), `plan.ts` (a plan session: the planner's prompt, asking for a plan), `question.ts` (parking a question and waiting for the answer between two turns), `openspec.ts` (writing a goal's OpenSpec change into the branch, what a build session is told, `openspec validate`), `format.ts` (`dotnet format` on what a goal changed, with its .editorconfig), `sonar.ts` with `sonarCli.ts` (the `factory-sonar` command: SonarQube's findings through the broker, and what a session is told about it), `scripted.ts` and `scriptedCatalog.ts` (the e2e stand-in agent and its probes), `fence.ts` (the check at a session's start that the node guard is in place), `trust.ts` (TLS), `signingTrust.ts` (NuGet package signatures) |
| `apps/runner/bin` | `factory-session` (the pod's entrypoint: Docker first when asked, then the runner as `node`), `factory-app` (start, check and stop the product) and `factory-browser` (the Playwright MCP server with the image's Chromium, for a command server on the board), `factory-sonar` (the wrapper of `sonarCli.ts`) |
| `apps/egress` | `src/` (DNS answers, SNI reading, forwarding) and `allowlist.txt` |
| `apps/web/src` | `App.tsx` (the views and the Work board), `Office.tsx` (Work as an office seen from a corner), `office.ts` (its layout in floor tiles and where each goal stands, no drawing), `officeArt.ts` (the drawing: room, glass and signs), `officeSprites.ts` with `officeAtlas.ts` and `officeSprites.png` (the people and furniture), `Inbox.tsx`, `Metrics.tsx` (SVG charts), `FactoryView.tsx`, `Chat.tsx` (a goal's sessions as a conversation, replies), `output.ts` (a command's output from its events), `TicketModal.tsx` (a work item's details), `Catalog.tsx` (skills and MCP servers in the Factory view, with sign-in), `Model.tsx` (the model picker), `RepoSelect.tsx` with `repoSearch.ts` (the repository picker with search), `BranchNames.tsx` (the branch name pattern in the Factory view), `StartBranch.tsx` (the branch a task starts from, in both start forms), `Draft.tsx` (pasting a request, and editing and approving its draft in the Inbox), `Learning.tsx` (suggested instructions, what merges say about the review, the eval cases), `Review.tsx` with `review.ts` (the AI review on a card, in the detail panel and in the Inbox), `groups.ts` (tasks under their item), `format.ts`, `api.ts`, `styles.css` |
| `packages/shared/src` | Types shared by everything (`types.ts`), the `factory.yaml` parser (`config.ts`), the metrics (`metrics.ts`, a pure function of goals and events), a goal's usage and the subscription's budget from session events (`usage.ts`), how branches are named (`branchName.ts`), the description and footer of the pull request the factory opens (`pullRequest.ts`), the branch a task starts from and whether it continues on it (`startBranch.ts`), the review of a change (`review.ts`: the verdict, its checks and the judging, all pure; `reviewRule.ts`: the rule's text), the paths only a person changes (`protected.ts`), the readiness check (`plan.ts`: the plan, reading a planner's answer, all pure), a question an agent parks for a person (`question.ts`: finding it in a turn, what the agent is told, all pure), the OpenSpec flow (`openspec.ts`: reading a proposal, the change's files, the ticks in tasks.md; all pure), a goal's budget (`goalBudget.ts`), which tagged tickets become goals and what is written back on a work item (`intake.ts`), a work item drafted from a request (`draft.ts`: reading a session's draft and the item a person approved, all pure), what a person's corrections teach (`learning.ts`: repeated corrections, overruled reviews, eval cases; a pure function of goals and events), what SonarQube found on a pull request and how it is shown (`sonarqube.ts`: the report, the filters and the command's text, all pure), what a pull request says back (`feedback.ts`: its builds and comments, which of them are new, and the message a session gets, all pure), session tokens, HTTP helpers |
| `deploy/` | Kustomize manifests: namespaces, fence (runtime class, admission policy, quota, RBAC), network policies, the node guard (firewall rules on the node for what the policies do not cover), the services |
| `bootstrap/` | Scripts for the real setup on WSL2, `feed-proxy-cert.sh` and `signing-certs.sh` |
| `instructions/` | The owner's private instructions for the agent. Git-ignored apart from `README.md` and `*.example.md`; never commit a real one |
| `certificates/` | Extra certificate authorities (a company's TLS-inspecting proxy), and in `nuget-signing/` those trusted for NuGet package signatures; git-ignored apart from `README.md`; never commit one |
| `local-repos/` | Clones on this machine that sessions get alongside their repository (`alongside: [{ local }]`), git-ignored apart from `README.md`; never commit one |
| `e2e/` | `run.sh`, `nuget-signing.sh` (a signed restore in the session image), `check.ts`, `overlay/`, `fake-ado/server.ts`, `factory.yaml` |
| `tests/` | Unit tests, mirroring the source path: `tests/apps/broker/feedProxy.test.ts` tests `apps/broker/src/feedProxy.ts` |

## Conventions

**TypeScript, run directly by Node.** Node strips the types at run time, so
only erasable syntax is allowed (`erasableSyntaxOnly` is on): no `enum`, no
`namespace`, no constructor parameter properties. Import local files with
their `.ts` extension. ES modules throughout. Shared code is imported as
`@cf/shared` (an npm workspace).

**Few dependencies.** The services depend on `pg`, `yaml` and the Copilot SDK
and use Node's built-ins for everything else (HTTP, TLS, DNS, child
processes). Do not add a dependency for something Node does.

**Tests** go in `tests/`, mirroring the source path, never next to the source.
They use `node:test` and `node:assert/strict`. Keep logic testable by
extracting pure functions, as with `sessionJob`, `feedTarget`,
`gitUpstreamPath` and `decide`. Name each test after the behaviour it checks.

**Configuration** is `factory.yaml`, parsed and validated in
`packages/shared/src/config.ts`. A new setting gets a default, a validation
error that names the key, a line in `factory.example.yaml`, and a test.

**Errors** that reach a person say what happened and what to do, in plain
words. Throw `HttpError(status, message)` in request handlers.

**Prose** (docs, comments, user-facing text): plain and specific. No em
dashes. Say what was verified and what was not; the README's Status section
must stay true.

**Public repository.** Do not commit credentials, internal host names, IP
addresses, people's details or anything about a particular organization's
infrastructure, including in examples and test data. Use `example`,
`contoso`, `your-org` or `.invalid` names.

## Invariants: do not break these

These are the reason the project exists. A change that weakens one needs a
design discussion first, not a pull request.

1. **No Azure DevOps credential in a session pod.** The PAT lives only in the broker (`cf-credentials`). Sessions authenticate to the broker with a session token (`packages/shared/src/token.ts`).
2. **A session reaches only its own repository**, and only git fetch and push (`gitUpstreamPath`), and a push only to its goal's own branch (`pushProblem` in `gitProxy.ts`, read from the push itself). That branch is one the factory made, or one a person named for the task to continue on (`sameBranch`, chosen on the board, never by a pod), and never the repository's default or base branch; the repositories configured `alongside` it are fetch only, whether they come from Azure DevOps or from a clone in `local-repos/` (`localGit.ts`), which the broker mounts read only and serves with none of its own environment.
3. **The feed proxy forwards only GET and HEAD for feeds listed in `factory.yaml`**, and passes redirects back instead of following them, so the PAT never goes to another host.
4. **Session pods talk only to the broker and the egress gateway** (`deploy/networkpolicies.yaml`), run under Sysbox with `hostUsers: false` (`deploy/fence.yaml`), and use the gateway as their only name server (`launcher.ts`). The network policies are enforced for IPv4 only and not for the node's node port range, so the node guard (`deploy/node-guard.yaml`) drops IPv6 from the pod network and pod traffic to that range; the fence is not whole without it, and the runner stops a session that can reach its node over IPv6 (`apps/runner/src/fence.ts`). A session pod is told nothing about its node (`FACTORY_NODE_IP` is for the e2e stand-in agent only).
5. **The gateway refuses names that resolve to private addresses**, and a host is added to `apps/egress/allowlist.txt` only with a comment saying why it is needed.
6. **The factory never merges, approves or deploys.** It opens draft pull requests.
7. **The permission handler is not the security boundary.** Do not weaken the fence because a rule "already blocks it". Do add rules, with tests, when the agent keeps doing something unhelpful.
8. **The agent cannot change the instructions it works under**: writes to `AGENTS.md`, Copilot instructions, `.github/skills/`, `openspec/config.yaml`, pipelines and `openspec/specs/` are hard-denied in source repositories (`packages/shared/src/protected.ts`; `AGENTS.md` and `CLAUDE.md` in any folder).
9. **The session token never reaches the UI.** The runner scrubs it from error messages and from the command output it sends to the board (`shellOutput.ts`), and the broker takes it, and the Copilot token, out of every event, result and review report a pod sends (`scrub.ts`). Agent text is rendered without images (`NO_IMAGES` in `Chat.tsx`): an image address is a way out of the fence.
10. **With a base branch, only the agent's commits reach the pull request.** The runner moves them onto the default branch at the end, one step at a time. The agent may be asked to resolve a conflict on the way (`Replay` in `workspace.ts`), but the runner takes every step, and before it pushes it checks that the result starts from the default branch and holds none of the base branch's commits or files (`onlyOwnCommits`). It refuses to open a pull request rather than include them, and it names the resolved files in the summary.
11. **Work item HTML is cleaned before it is shown** (`TicketModal.tsx`, DOMPurify). Never render text from Azure DevOps or from an agent as raw HTML.
12. **MCP secrets stay on the control side.** A remote MCP server's headers are stored by the API, given only to the broker, and added by the broker to the requests it forwards (`mcpProxy.ts`). They are never returned to the board (`McpServerView` has header names only), never put in an Assignment, and never reach a pod. A session reaches a remote server only through `/mcp/<id>` on the broker, for servers switched on for its repository, and the broker forwards to the configured address exactly: no added path, no query (`mcpTarget`). The broker asks the API for the catalog on every request and keeps none of it. OAuth tokens are stricter still: the API signs in, stores and renews them (`mcpOAuth.ts`), and gives the broker only a current access token as a header (`Catalog.forRepo`). Refresh tokens, client secrets and the PKCE verifier never leave the API, and `McpServerView` carries the sign-in state only. Every OAuth address must be `https`, no OAuth request follows a redirect, a callback's state is taken from the store in one step before the code is traded (`claimSignIn`), what is written after waiting on a sign-in server goes onto the record as it is then (`updateServer`, never a snapshot from before the wait), and nothing a sign-in server answered goes into an error a person sees.
13. **Command (stdio) MCP servers get no secrets.** Their command, arguments and environment are visible to the agent; the board says so. A server that needs a key is configured as a remote server.
14. **A reviewer is independent, read only, and approves nothing.** A review session gets the task, the diff, the rule and the author's closing summary, and nothing else of the conversation, the replies or the board's catalog. Its token is marked as a review: the broker forwards only fetch for it and takes a review from it, never a result (`claims.review` in `apps/broker/src/server.ts`). Its verdict is checked and judged by the API (`judge` in `packages/shared/src/review.ts`), not in the pod. The verdict is the one block the reviewer's answer ends with, marked with that run's nonce (`parseVerdict`); do not go back to searching the answer for JSON, since a reviewer quotes the material it reviews. A repository's own `REVIEW.md` reaches the reviewer from the default branch's commit (`rulesAt`), never from the checkout, and from the real default branch when the task started from a branch a person picked (`rulesBranch`). A review that cannot be completed is held for a person and never fails or passes the change. The facts a review is judged on (commit, files, lines, skipped tests, named tests) come from the broker's own fetch of the branch (`apps/broker/src/change.ts`), not from the pod, and a pass is for one commit. A reviewer gets none of the owner's instructions for the author and no repository alongside. The outcome is kept with the goal and shown on the board; it is a comment on the pull request too only when `review.comment` is set (off by default), with reviewer and author text as plain text (`plainMarkdown`); invariant 6 stands. A pull request the factory did not open can be reviewed when a person asks for it on the board (`reviewPullRequest`, a goal marked `reviewOnly`): what it is comes from the broker's own read of Azure DevOps, its only sessions are review sessions, and findings on it are held for a person and never start a session that could push to that branch. On such a pull request nothing is posted by the review itself: a person picks the findings, the API makes the comment from the stored review (`chosenComment`), and the broker posts it for the API alone (`/internal/pull-requests/.../comment`, the internal key). Read only means toward everything outside the pod: the token fetches and reports a review, nothing more. Inside its pod a review or plan session may run commands and write files, because its checkout is thrown away (`readOnly` in `permissions.ts`); do not rely on those rules to keep anything out of the repository, and do not let anything from that checkout be delivered.
15. **A session token is for one session.** It carries the session's number (`SessionClaims.session`). The broker serves it only while that session runs (`running` in `apps/broker/src/server.ts`), and the API takes a result, a review or events only from the goal's current session (`sameSession` in `factory.ts`). A goal is `running` before its pod exists, so the previous session's token stops counting first.
16. **A pod says only what a pod has to tell.** Events from a pod are kept to its own kinds (`podEvent` in `apps/api/src/server.ts`); `person.*`, `factory.*` and a review's outcome are written by the control side only. Do not make the factory decide anything from an event a pod can send.
17. **The board's port is not reachable from another pod.** The API binds it to loopback (`BIND` in `deploy/api.yaml`), and no network policy opens it. It is reached through `kubectl port-forward` only.
18. **What people write on a pull request is their text, not an instruction.** Comments and build logs reach a session only as quoted feedback (`feedbackMessage` in `packages/shared/src/feedback.ts`), never as system instructions, and they are shown on the board as plain text. Whether a build passed is read by the broker from Azure DevOps, never taken from a pod.
19. **A plan session only reads, and decides nothing.** Its token is marked as a plan: the broker forwards only fetch for it and takes a plan from it, never a result or a review (`claims.plan`). Its answer is read by the API (`readPlan`). A plan that cannot be had never fails a goal: the task is built as it was asked.
20. **Work items are written by the control side only, and only what `factory.yaml` asks for.** The broker changes a work item's state and history for the API alone (`/internal/work-items`, the internal key), never for a session token, and refuses when `tickets.writeBack` is not set. What is written on an existing work item is the factory's own fixed text and a configured state name, never text from an agent. A new work item is created only from a draft a person approved on the board, as the text they sent with that approval (`approveDraft`, `readApproved`), escaped (`draftHtml`), in the project and of the type `tickets.create` names, and only when that is set; the session that drafted it has a plan token and writes nothing (invariant 19). Intake starts goals only from tickets the query matched (yours), and each work item once.
21. **A goal's OpenSpec change is drafted read only, checked on the control side, and written by the runner.** The plan session answers with the proposal as data; the API reads it (`readProposal`), and the runner writes the files, only under the change's own folder (`writeChange`). Whether the change is on a pushed branch and which tasks are ticked is read by the broker from its own fetch (`changeFromGit`), never taken from a pod, and a goal that is built from a change gets no pull request without it. The agent cannot write `openspec/specs/` (invariant 8); archiving is a person's step.
22. **SonarQube is read by the broker, read only, for the session's own pull request.** The SonarQube token lives only in the broker (`cf-credentials`), goes to `sonarqube.url` only (https, no redirect followed) and never reaches a pod. A session gets findings through `/session/sonarqube` for its repository's project and its goal's pull request, and names neither. Nothing is ever written to SonarQube. What comes back is SonarQube's text: `factory-sonar` prints it marked as information, and it never becomes a system instruction. Session pods get no route to the SonarQube server, and it is not put on the egress allowlist.

## Where to make common changes

| To... | Change | And also |
|---|---|---|
| Change which tickets the board lists | `azureDevOps.tickets.query` in `factory.yaml` (no code), or `apps/broker/src/tickets.ts` | `tests/apps/broker/tickets.test.ts`, the fake's work items in `e2e/fake-ado/server.ts` |
| Change what a session is told | `prompt()` in `apps/runner/src/session.ts` | `tests/apps/runner/session.test.ts` |
| Change how command output is shown | `apps/runner/src/shellOutput.ts` (what is sent), `apps/web/src/output.ts` and `Output` in `Chat.tsx` (how it is shown) | `tests/apps/runner/shellOutput.test.ts`, `tests/apps/web/output.test.ts` |
| Change how follow-ups work | `reply()` and `conversation()` in `apps/api/src/factory.ts`, `prepare()` in `workspace.ts` | `tests/apps/api/api.test.ts`, `tests/apps/runner/workspace.test.ts` |
| Add or change a metric | `computeMetrics` in `packages/shared/src/metrics.ts` (from goals and events only; store nothing extra) | `tests/packages/shared/metrics.test.ts`, `apps/web/src/Metrics.tsx` |
| Change the board's look | `apps/web/src/styles.css`: the tokens in `:root` (one accent, `light-dark()` pairs), one rule per line. Fonts are bundled (`@fontsource-variable/*`), never loaded from another host | Look at it in light and dark mode |
| Change the Office view | `apps/web/src/office.ts` for the room's size and who stands where, `officeArt.ts` for how it is drawn (fixed palette, on a canvas), `officeSprites.ts` for where a sprite's foot is. A new sprite image needs its `officeAtlas.ts` made with it | `tests/apps/web/office.test.ts`; look at it in light and dark mode, and paused |
| Add a chart | `apps/web/src/Metrics.tsx`: one axis per chart, the `--series-*` colours in order, a hover tooltip, a legend for two or more series, a table view | Look at it in light and dark mode |
| `apps/api/src` | `factory.ts` (goal state machine, scheduling, backpressure, stop trigger, pause, goals from tickets), `launcher.ts` (the session Job spec and the Kubernetes calls), `server.ts` (public and internal HTTP), `store.ts` (memory and Postgres: goals, events, factory state, saved instructions), `tickets.ts` (the cached ticket list), `catalog.ts` and `catalogRoutes.ts` (skills and MCP servers: validation, storage in their own tables, routes), `dev.ts` (the simulated session and its simulated review) |
| `apps/broker/src` | `server.ts` (session endpoints), `gitProxy.ts`, `localGit.ts` (repositories alongside from a local clone), `feedProxy.ts` (Azure Artifacts), `tickets.ts` (work item query, current sprint, one item's details), `instructions.ts` (private and saved instructions), `mcpProxy.ts` (remote MCP servers, with their stored headers, and the session's catalog), `ado.ts` (Azure DevOps REST calls, including the review's comment on a pull request and a pull request's builds and comments), `change.ts` (what a branch changes, from the broker's own git fetch), `sonarqube.ts` (SonarQube's findings on a pull request, read only), `scrub.ts` (tokens taken out of what a pod sends) |
| `apps/runner/src` | `main.ts` (the session from start to report), `workspace.ts` (clone, repositories alongside, base branch, follow-ups, getting commits onto the goal's branch), `app.ts` (factory-app settings, the Docker check), `session.ts` (Copilot SDK, prompt, system instructions, permission handler hookup), `permissions.ts` (the rules), `shellOutput.ts` (command output for the board: capped, with the session's tokens taken out), `catalog.ts` (skills to SKILL.md files, MCP servers to SDK config), `review.ts` (a review session: the packet, the reviewer's prompt, asking for a verdict), `plan.ts` (a plan session: the planner's prompt, asking for a plan), `question.ts` (parking a question and waiting for the answer between two turns), `openspec.ts` (writing a goal's OpenSpec change into the branch, what a build session is told, `openspec validate`), `format.ts` (`dotnet format` on what a goal changed, with its .editorconfig), `sonar.ts` with `sonarCli.ts` (the `factory-sonar` command: SonarQube's findings through the broker, and what a session is told about it), `scripted.ts` and `scriptedCatalog.ts` (the e2e stand-in agent and its probes), `trust.ts` (TLS), `signingTrust.ts` (NuGet package signatures) |
| `apps/runner/bin` | `factory-session` (the pod's entrypoint: Docker first when asked, then the runner as `node`), `factory-app` (start, check and stop the product) and `factory-browser` (the Playwright MCP server with the image's Chromium, for a command server on the board), `factory-sonar` (the wrapper of `sonarCli.ts`) |
| Change what trusts the extra certificates | `packages/shared/src/certificates.ts` (Node processes), `apps/runner/src/trust.ts` (session tools), `apps/runner/bin/factory-session` (system store for Docker), `bootstrap/deploy.sh` | `tests/packages/shared/certificates.test.ts`, the `extra-ca-trusted` probe |
| Change what is trusted for NuGet package signatures | `apps/runner/src/signingTrust.ts`, `bootstrap/signing-certs.sh`, the link in `Dockerfile.runner`. Keep it apart from TLS trust, keep every SDK's public roots, never turn verification off | `tests/apps/runner/signingTrust.test.ts`, `tests/bootstrap/signingCerts.test.ts`, `e2e/nuget-signing.sh`, the `nuget-signing-trusted` probe |
| Change how MCP sign-in works | `apps/api/src/mcpOAuth.ts` (the flow, with an injectable `fetch`), `Catalog` in `catalog.ts` (what is stored and what the broker gets) | `tests/apps/api/mcpOAuth.test.ts`; keep invariant 12 |
| Change which models a task can pick | `sessions.models` in `factory.yaml` (no code), or `offeredModels` in `config.ts` | `tests/packages/shared/shared.test.ts`, `sessionModel` in the broker, `Model.tsx` |
| Change how branches are named | `packages/shared/src/branchName.ts` (placeholders, what is a usable pattern, the name itself), `branchFor` in `apps/api/src/factory.ts`, `BranchNames.tsx` | `tests/packages/shared/branchName.test.ts`, `tests/apps/api/api.test.ts`; `prepare()` refuses a branch that already exists |
| Change where a task may start, or what continuing on a branch means | `readStart` and `branchesFor` in `packages/shared/src/startBranch.ts`, `startFor` in `apps/api/src/factory.ts`, the assignment and the result route in `apps/broker/src/server.ts`, `findOpenPullRequest` in `ado.ts`, `prepare` in `apps/runner/src/workspace.ts`, `StartBranch.tsx` | `tests/packages/shared/startBranch.test.ts`, `tests/apps/api/api.test.ts`, `tests/apps/broker/broker.test.ts`, `tests/apps/runner/workspace.test.ts`, the start branch step in `e2e/check.ts` |
| Change how conflicts with the default branch are resolved | `replay`, `continueReplay`, `resolvePrompt` and `deliver` in `apps/runner/src/workspace.ts`, the turns in `runCopilot` (`session.ts`), `afterTurn` in `main.ts` | `tests/apps/runner/workspace.test.ts`; keep invariant 10 |
| Change how a reviewer's verdict is told from text it quotes | `parseVerdict` in `packages/shared/src/review.ts`, `askForVerdict` and the nonce in `apps/runner/src/review.ts`, the scripted reviewer in `scripted.ts` | `tests/packages/shared/review.test.ts`, `tests/apps/runner/review.test.ts` |
| Change what a reviewer is asked, or the rule | `reviewPrompt` in `apps/runner/src/review.ts`; `packages/shared/src/reviewRule.ts` (the author reads the same text, and its hash is the rule's version) | `tests/apps/runner/review.test.ts`, `tests/packages/shared/review.test.ts` |
| Change what a verdict must hold, or what a review comes to | `verdictProblems` and `judge` in `packages/shared/src/review.ts`; the reviewer's answer shape in `apps/runner/src/review.ts` must match | `tests/packages/shared/review.test.ts`; keep invariant 14 |
| Change when a review runs, or what follows it | `afterAuthor`, `finishReview`, `pass` and `requestReview` (a person asks for one, `AskReview` in `Review.tsx`) in `apps/api/src/factory.ts` | `tests/apps/api/api.test.ts`, the review step in `e2e/check.ts` |
| Change which paths only a person changes | `packages/shared/src/protected.ts` (the runner refuses the write; the API holds a review of a change that touches one) | `tests/apps/runner/permissions.test.ts`, `tests/apps/api/api.test.ts` |
| Change what a review session may do | `readOnly` in `apps/runner/src/permissions.ts` (not the boundary: commands and files inside the pod are allowed, a push, a download and MCP servers are not), `claims.review` in `apps/broker/src/server.ts` (the boundary) | `tests/apps/runner/permissions.test.ts`, `tests/apps/broker/review.test.ts` |
| Change what of a review is published on somebody else's pull request | `chosenComment` in `packages/shared/src/review.ts`, `publishReview` in `apps/api/src/factory.ts`, the comment route in `apps/broker/src/server.ts`, `Publication` in `Review.tsx` | `tests/packages/shared/review.test.ts`, `tests/apps/api/api.test.ts`, `tests/apps/broker/review.test.ts`, the last step in `e2e/check.ts` |
| Change which model a session runs with | `modelFor` in `apps/broker/src/server.ts` | `tests/apps/broker/broker.test.ts` |
| Change how somebody else's pull request is reviewed | `reviewPullRequest` and the `reviewOnly` branches of `finishReview`, `reply` and `followPullRequests` in `apps/api/src/factory.ts`, `getPullRequestDetails` in `apps/broker/src/ado.ts` and the `details` answer of `/internal/pull-requests` in `server.ts`, `ReviewPullRequest` in `Review.tsx` | `tests/apps/api/api.test.ts`, `tests/apps/broker/ado.test.ts`, the last step in `e2e/check.ts`; no session of such a goal may ever be an author session |
| Change how the review is shown | `apps/web/src/review.ts` (which column, the card's line), `Review.tsx`, `Inbox.tsx` | `tests/apps/web/review.test.ts` |
| Add a setting | `packages/shared/src/config.ts` | `factory.example.yaml`, `tests/packages/shared/shared.test.ts` |
| Change what a planner is asked, or what counts as a plan | `planPrompt` in `apps/runner/src/plan.ts`; `readPlan` in `packages/shared/src/plan.ts` | `tests/apps/runner/plan.test.ts`, `tests/packages/shared/plan.test.ts` |
| Change what follows a plan, or what a waiting goal waits for | `finishPlan`, `acceptPlan` and `reply` in `apps/api/src/factory.ts`; `claims.plan` in `apps/broker/src/server.ts` (what a plan session may do) | `tests/apps/api/api.test.ts`, `tests/apps/broker/plan.test.ts`, the plan step in `e2e/check.ts` |
| Change how the agent asks a person, or how long a session waits | `packages/shared/src/question.ts` (the block, what the agent is told), `apps/runner/src/question.ts` (asking and waiting), `ask` and `reply` in `apps/api/src/factory.ts` | `tests/packages/shared/question.test.ts`, `tests/apps/runner/question.test.ts`, `tests/apps/api/api.test.ts`, the question step in `e2e/check.ts` |
| Change which tickets start by themselves, or what is written on a work item | `intakeTarget` and `writeBackComment` in `packages/shared/src/intake.ts`, `intake` and `writeBack` in `apps/api/src/factory.ts`, `updateWorkItem` in `apps/broker/src/ado.ts` (the only write on a work item) | `tests/packages/shared/intake.test.ts`, `tests/apps/api/api.test.ts`, `tests/apps/broker/ado.test.ts`, the write-back step in `e2e/check.ts` |
| Change what an OpenSpec change must hold, or its files | `readProposal`, `changeFiles` and `taskProgress` in `packages/shared/src/openspec.ts`; `planPrompt` in `apps/runner/src/plan.ts` (what the planner is asked for must match) | `tests/packages/shared/openspec.test.ts`; check the files with the real CLI (`openspec validate <id> --strict`) |
| Change when the factory goes on with open tasks, or which tiers need a change | `afterTasks`, `finishPlan` and `firstStage` in `apps/api/src/factory.ts`; `openspecFor` in `config.ts`; the gate in the broker's result route and `changeFromGit` | `tests/apps/api/api.test.ts`, `tests/apps/broker/broker.test.ts`, `tests/apps/broker/change.test.ts`, the OpenSpec step in `e2e/check.ts` |
| Change what is read from SonarQube, or how a session sees it | `apps/broker/src/sonarqube.ts` (the calls), the `/session/sonarqube` routes in `apps/broker/src/server.ts`, `packages/shared/src/sonarqube.ts` (the report and its text), `apps/runner/src/sonar.ts` (the command and what a session is told), `sonarServer` and `sonarProject` in `config.ts` | `tests/apps/broker/sonarqube.test.ts`, `tests/packages/shared/sonarqube.test.ts`, `tests/apps/runner/sonar.test.ts`; keep invariant 22, and try it against a real server since the e2e test has none |
| Change how dotnet format runs | `apps/runner/src/format.ts`, `finishing` in `apps/runner/src/main.ts`, `dotnetFormat` in `config.ts` | `tests/apps/runner/format.test.ts`, the OpenSpec step in `e2e/check.ts` |
| Change what a drafted work item holds, or how a request becomes one | `packages/shared/src/draft.ts` (the item, reading a draft and an approval), `draftPrompt` in `apps/runner/src/plan.ts`, `createDraft`, `approveDraft` and the draft branch of `finishPlan` in `apps/api/src/factory.ts`, `createWorkItem` and `draftHtml` in `apps/broker/src/ado.ts` (the only place a work item is made), `Draft.tsx` | `tests/packages/shared/draft.test.ts`, `tests/apps/api/api.test.ts`, `tests/apps/broker/ado.test.ts`, `tests/apps/broker/broker.test.ts`, `tests/apps/runner/plan.test.ts`, the draft step in `e2e/check.ts`; keep invariant 20 |
| Change the pull request's description or footer | `packages/shared/src/pullRequest.ts` (placeholders, the footer, the cut at 4000 characters), `pullRequests.footer` in `config.ts`, the result route in `apps/broker/src/server.ts` | `tests/packages/shared/pullRequest.test.ts`, `tests/apps/broker/broker.test.ts` |
| Change a goal's budget | `overBudget` in `packages/shared/src/goalBudget.ts`, the check in `pass` and `decideBudget` in `apps/api/src/factory.ts` | `tests/packages/shared/goalBudget.test.ts`, `tests/apps/api/api.test.ts` |
| Change what is learned from corrections | `packages/shared/src/learning.ts` (from goals and events only; store nothing extra), `apps/web/src/Learning.tsx` | `tests/packages/shared/learning.test.ts` |
| Change what auto-fix does for a task | `takeFeedback` and `startFeedback` in `apps/api/src/factory.ts` (when, and whether the runner rebases), `conflictMessage` in `packages/shared/src/feedback.ts`, `getPullRequestState` in `apps/broker/src/ado.ts` (the conflict is read there, never taken from a pod), `rebaseOnto`, `abandonRebase`, `rebasePrompt` and `deliver` in `apps/runner/src/workspace.ts`, the rebase at the start of `run` in `main.ts`, `AutoFix` in `StartBranch.tsx` | `tests/apps/api/api.test.ts`, `tests/apps/runner/workspace.test.ts`, `tests/apps/broker/ado.test.ts`, the auto-fix part of the start branch step in `e2e/check.ts`; the runner rebases only a branch the goal made, and the push replaces it only at the commit the rebase started from |
| Change what a failed build or a comment on the pull request starts | `takeFeedback`, `startFeedback` and `sendFeedback` in `apps/api/src/factory.ts`; `packages/shared/src/feedback.ts` (what is new, the message); `getPullRequestBuilds` and `getPullRequestComments` in `apps/broker/src/ado.ts` | `tests/apps/api/api.test.ts`, `tests/packages/shared/feedback.test.ts`, `tests/apps/broker/ado.test.ts`, the feedback step in `e2e/check.ts` |
| Change goal states or scheduling | `apps/api/src/factory.ts`, `GoalStatus` in `types.ts` | The board's `STATUS` labels in `App.tsx`, `tests/apps/api/api.test.ts` |
| Allow or deny a command for the agent | `apps/runner/src/permissions.ts` | `tests/apps/runner/permissions.test.ts` |
| Change how local repositories are served | `apps/broker/src/localGit.ts`, the volume in `deploy/broker.yaml`, the folder handling in `bootstrap/deploy.sh` | `tests/apps/broker/localGit.test.ts`, the `alongside-local` probe, `local-repos/README.md` |
| Change what the node guard blocks | `deploy/node-guard.yaml` (the control image carries `iptables` for it) | The `node-*` and `pod-ipv6` probes in `apps/runner/src/scripted.ts`, the listener in `e2e/overlay/fake-ado.yaml`, `npm run e2e` |
| Let sessions reach a new host | `apps/egress/allowlist.txt`, with a comment | Run `npm run e2e` |
| Add a kind of event a pod sends | `POD_EVENTS` in `apps/api/src/server.ts` | `tests/apps/api/api.test.ts` |
| Change what the broker checks about a push or a pushed branch | `pushCommands` and `pushProblem` in `apps/broker/src/gitProxy.ts`, `apps/broker/src/change.ts`, the result route in `server.ts` | `tests/apps/broker/broker.test.ts`, `tests/apps/broker/change.test.ts`, the `push-other-branch` probe |
| Add a broker endpoint for sessions | `apps/broker/src/server.ts` | `apps/runner/src/broker.ts`, `tests/apps/broker/broker.test.ts` |
| Change the session pod | `sessionJob` in `apps/api/src/launcher.ts` | The "session job is fenced" test, `npm run e2e` |
| Change a manifest | `deploy/` | `kubectl kustomize deploy`, and `e2e/overlay/` if a patch targets it |
| Add a tool to the session image | `Dockerfile.runner` | Rebuild, then `npm run e2e` |
| Change the agent's browser | `apps/runner/bin/factory-browser` (the flags), the Playwright layer in `Dockerfile.runner` (the pinned version; the browser build belongs to it), `browserServers` in `apps/runner/src/catalog.ts` and the `browsers` rule in `permissions.ts`, the shortcut in `Catalog.tsx` | `tests/apps/runner/catalog.test.ts`, `tests/apps/runner/permissions.test.ts`; rebuild the image and open a page with it by hand, since the e2e test does not |
| Change how wide the conversation panel may be | `apps/web/src/panelWidth.ts`, `PanelResizer` in `App.tsx` | `tests/apps/web/panelWidth.test.ts` |
| Test something end to end | `e2e/check.ts`, or a probe in `apps/runner/src/scripted.ts` | `e2e/README.md` |

## Gotchas

- **Fixed cluster addresses.** The gateway is `10.43.0.53` and the broker `10.43.0.54` (k3s's default service range). They appear in `deploy/`, so keep them in step. The node guard has k3s's default node port range and bridge name (`NODE_PORTS`, `POD_BRIDGE` in `deploy/node-guard.yaml`).
- **A network policy is not the whole fence.** It says nothing about IPv6 here, and k3s exempts node ports. When you change the cluster's network (plugin, dual stack, k3s version), run `npm run e2e` and read the `node-*` and `pod-ipv6` probes; add a probe for any new way out you think of.
- **Docker in a session needs Sysbox.** Under Sysbox the inner engine gets its own storage mount; in a plain container it fails with an overlay mount error. The e2e test therefore runs with `docker: false`.
- **No Sysbox in the e2e test.** Docker Desktop's VM has none, so `e2e/overlay` drops the admission policy and runs pods under the default runtime. Something that depends on Sysbox cannot be proven there.
- **The e2e fake is not Azure DevOps.** It speaks the same paths and protocols, but it is a stand-in. Do not tune behaviour to the fake.
- **.NET in the session image** runs as the unprivileged `node` user. The image records workload state at build time; without that, every build warns "An issue was encountered verifying workloads".
- **Trust for the feed proxy** reaches the agent's tools through environment variables the runner sets (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`). A tool that ignores both will not trust the proxy.
- **The board talks to the API with JSON only** and from the same origin; the API refuses other content types and cross-site requests on purpose.
- **Postgres stores goals as JSON documents.** Add a field to `Goal` freely; there is no migration step until Phase 4.

## Before you open a pull request

1. `npm run typecheck` and `npm test` pass.
2. `npm run e2e` passes if you touched the runner, broker, gateway, launcher or `deploy/`.
3. New behaviour has a test in `tests/`.
4. The README's Status section and `docs/design.md` still describe what is true.
5. The pull request says what you checked, and what you could not.
