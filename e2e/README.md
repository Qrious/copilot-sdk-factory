# End-to-end test

`e2e/run.sh` (or `npm run e2e`) runs the factory as `deploy/` describes it,
on a laptop, and checks that one ad hoc task goes all the way to a draft pull
request. Needs Docker, kubectl, openssl and Node 24. Takes about five to ten minutes,
most of it building the images (the runner carries the .NET SDK).

## What it sets up

- **k3s in a Docker container** (`rancher/k3s`, the version `wsl-setup.sh` pins), with its network policy controller on.
- **The factory from `deploy/`**, through `e2e/overlay`, which changes three things:
  - Session pods run under the default runtime, because Docker Desktop's VM has no Sysbox. The admission policy that requires Sysbox is removed for that reason; everything else in the fence stays, including `hostUsers: false`.
  - The API starts sessions with `SESSION_AGENT=scripted`, so the runner uses `apps/runner/src/scripted.ts` instead of Copilot. It calls no model: it probes the fence, asks the permission handler about `az account show`, and makes one commit.
  - The fake Azure DevOps's certificate authority is loaded as an extra authority (`cf-extra-ca`), the way a company's TLS-inspecting proxy would be: the broker trusts it through the same mechanism, and a probe checks it is in the session's trust bundle. Session pods get 1.5 GiB instead of 4 GiB.
- **Private instructions** from `e2e/instructions/`, `baseBranch: linux` for the seeded repository, and a stand-in Aspire AppHost (`Platform/orders-aspire`, a script that starts a web server and prints Aspire's ready line) cloned alongside it, with a `run` command for `factory-app`. Docker is off: the cluster has no Sysbox.
- **A listener on the node** (`node-listener` in `e2e/overlay/fake-ado.yaml`): a pod in the node's own network namespace on port 31000, standing in for any program on the machine that listens in the node port range.
- **A fake Azure DevOps** (`e2e/fake-ado/server.ts`). It serves git's smart HTTP protocol through `git http-backend` and the pull request calls the broker makes, at Azure DevOps's own paths, and answers a wrong PAT with a sign-in page (HTTP 203) the way Azure DevOps does. It also answers the work item queries the broker makes for the board (three tickets in two projects, one in the current sprint), and serves two Azure Artifacts NuGet feeds: `Source/internal`, which `e2e/factory.yaml` lists, and `Source/secret`, which it does not. The broker's `packagesUrl` points at the fake, but sessions still ask for `pkgs.dev.azure.com`, as a real `nuget.config` would. The seeded repository is a .NET console app that needs a package from `internal` and Newtonsoft.Json from nuget.org. Test-only endpoints under `/_e2e/` list pull requests and branches, and complete a pull request as if a person merged it.
- **A fake GitHub**, in the same server: git under `/github/<owner>/<repository>.git` and, under `/github-api`, the REST and GraphQL calls the broker makes (pull requests, branches, comments, the runs and jobs of GitHub Actions, a job's log by way of a redirect to a signed address). It has a token of its own, which is not the PAT, answers a wrong one with 401, and counts two things the test then asks about: the PAT turning up on the GitHub side, and a credential on the log's signed address. Its pull requests are numbered from 501, so that one is never taken for one in the fake Azure DevOps. `e2e/factory.yaml` lists one repository there (`web`, with `web-style` alongside), built by GitHub Actions and by a pipeline in the Azure DevOps project `Source`.

## What it checks (`e2e/check.ts`)

1. Tickets: the details of one work item (description and discussion) come through, and an unknown one is a 404. The board lists the work items the fake returns for an `@Me` query (PBIs, a Bug and Tasks, from two projects), plus as context the parent of a Task of mine and a colleague's Task under my PBI, with only the one whose iteration dates include today marked as the current sprint.
2. Two tasks with `maxConcurrent: 1`: the first runs, the second waits.
3. The first ends in a draft pull request whose source branch carries the agent's commit. The session started from the base branch `linux` (which adds `LINUX_ONLY.md`), but the pull request branch is `main` plus the agent's one commit, without that file. Both instruction files in `e2e/instructions/` were used.
4. A reply (also saved as an instruction) starts a follow-up session that gets the saved instruction and adds one commit to the same branch and pull request.
5. From inside the session pod: the repository alongside is cloned into its folder and a push to it is refused (nothing reaches the fake). A second one comes from a clone on the cluster's own machine (`alongside: [{ local }]`, made by `run.sh`): its branch, which exists nowhere else, arrives with the committed file and without the uncommitted one, and a push to it is refused too. And `factory-app` starts the stand-in app, waits for it, reaches it on localhost and stops it. Also: the broker and an allowlisted name (`registry.npmjs.org`) are reachable; an unlisted name, a cluster service name, the Kubernetes API and a public address dialled directly are not. The node is out of reach too: the kubelet and the cluster's API on the pod's gateway address and on the node's own address, a listener on the node in the node port range (the overlay runs one on 31000, and `run.sh` checks that it answers on the node itself), and the node and the other pods over link-local IPv6. The last two are the node guard's doing (`deploy/node-guard.yaml`); the probes say `PROBE BROKEN` and fail the run when they have no address to try. A push to a branch that is not the goal's own is refused by the broker. The handler refuses `az`.
6. .NET and feeds: `dotnet run` restores from the private feed through the feed proxy and from nuget.org through the gateway, builds and runs. An unlisted feed gets a 403 and a publish gets a 405.
7. Backpressure: with `maxOpenPullRequests: 1`, the second task stays queued while the first PR is open, and the board says why.
8. Completing the first PR in the fake Azure DevOps marks the goal merged, and the second task then runs to its own PR.
9. Feedback from the pull request: a failed pipeline run on the second pull request (played by the fake) starts a session by itself, which is told the failed step and its error and pushes a second commit to the same pull request; the same build starts nothing twice. A colleague's comment then shows on the goal and starts nothing until it is sent, after which a third commit follows.
9. Kill switch: a paused factory starts nothing; a queued goal can be stopped; resume works.
10. Metrics: two merged, one follow-up (0.5 per merged pull request, half merged without one), the stopped goal, and the sessions are counted from the run.
11. A goal started from task #104 (tickets.startTasks is on) carries its PBI #101 as context, a second start is refused while it is active, and its pull request is linked to both work items.
12. Review: a goal in a second repository entry with `review: true` goes through two rounds. The scripted reviewer finds the packet (task, diff without the base branch's file, the author's summary) and the rule, quotes a JSON block before its verdict and marks the verdict with the prompt's nonce, and its push and its attempt to report a result are refused. Round 1 sends two findings back; the scripted author adds a test for one and disputes the other; round 2 passes. Both outcomes are on the pull request as comments, which is still a draft, and none of these sessions counts as a follow-up.
12. Skills and MCP servers: created through the board's API at the start (a skill, a remote server with a secret header, a command server). The board never gets the header value back. The session writes the skill's `SKILL.md`, builds the MCP configuration (the remote server as a broker path), and calls the remote server through the broker; the fake server (`/_e2e/mcp`) sees only its own header, never the session token, and the secret is not in the session's assignment or environment.

13. The readiness check: a goal in a third repository entry with `plan: true` starts with a plan session. The scripted planner finds its prompt, and its push and its attempt to report a result are refused. It answers with a question, the goal waits, and nothing is built. After a reply the second check gives a plan, and the session that builds gets the plan and the answer. Neither the checks nor the answer count as a follow-up.

14. A question from the agent: a reply that says "ask me" has the scripted agent park a question through the runner's own code. The goal shows it while the session runs, the answer reaches the session within its wait, and it is worked into the commit. The answer does not count as a follow-up.

15. Write-back and intake: the work item of the goal started from a task has the states `tickets.writeBack` names and a comment for the start, the pull request and the merge. A ticket then gets the intake tag through the fake, and the next fetch makes it a goal in the repository its tag names, once.

16. OpenSpec and dotnet format: a goal in a repository entry with `openspec: true` starts with a plan session without `plan` being on. The scripted planner drafts a proposal with one requirement and two tasks; the runner writes the change, the real OpenSpec CLI in the session image validates it, and two sessions take one task each, the second started by the factory. The first session also commits a badly formatted class, which the runner's `dotnet format whitespace` puts right by an `.editorconfig` from the repository alongside (two spaces), without committing that file.

17. A start branch: a task started from `linux` gets its own branch cut from it and a pull request into `linux`. The task has auto-fix on: a colleague's commit lands on `linux`, the pull request is marked as conflicting, and the runner rebases the branch and pushes it without an agent turn. Continuing on `main`, or on a branch a going task has, is refused. Then a pull request is opened by hand for that branch, a second task continues on it, and its commit shows there with no second pull request.

18. Drafting a ticket: a pasted request is drafted by a plan session (which can read and cannot push or report a result), drafted again after a reply, and created as a Product Backlog Item in the stand-in only on approval, with the edited title, the text escaped, and assigned to the token's owner. A second approval is refused.

19. Somebody else's pull request: a branch and a pull request made by hand are reviewed by a review session on request. Nothing is posted by the review itself; one of the two findings is then published by choice and the comment holds that one only. The review is held, the branch is left as it was, and a reply to the goal is refused.

20. An interactive session: a task started as interactive stays open after its first turn, two messages sent from the board are answered by the same pod (one session, one commit each), nothing is delivered meanwhile, and Finish makes it push and open the pull request.

21. A repository on GitHub: a task in `web` ends in a draft pull request on the fake GitHub and none in the fake Azure DevOps, with the branch pushed there. The session's probes hold as for Azure DevOps: the repository alongside (on GitHub too) is cloned and a push to it refused, a push to another branch is refused, and the app builds. A pipeline in Azure DevOps that passed and a GitHub Actions job that failed are then played on the pull request: the failed job starts a session by itself, which is told the failed step, the annotation and the end of the log, reads both builds with `factory-ci`, and pushes a second commit. A colleague's comment on a line reaches the board with its file and line. The log's signed address got no credential, the PAT never reached GitHub, a pull request that is not there is said so, and merging on the fake marks the goal merged.

The run can share the machine with another checkout's run: `E2E_CLUSTER`, `E2E_API_PORT`, `E2E_ADO_PORT`, `E2E_KUBE_PORT` and `IMAGE_TAG` keep the two apart.

A probe also checks that an authority for package signatures (`cf-nuget-signing-ca`) is in the bundle NuGet reads, with the SDKs' public roots and without the TLS authority.

## Package signatures (`e2e/nuget-signing.sh`)

A separate check of under a minute, without a cluster: it signs a package with a throwaway authority and restores it in the session image, with verification required and every installed SDK. It must be refused with nothing opted in, refused with the authority trusted for TLS only, and restored once opted in, while a package from nuget.org keeps verifying. Run it after changing `signingTrust.ts` or the .NET part of `Dockerfile.runner`. `IMAGE` names another runner image; `OFFLINE=1` leaves out the timestamp and the nuget.org package.

## Options

- `KEEP=1` leaves the cluster running and prints its KUBECONFIG. Delete it with `docker rm -f cf-e2e`.
- `SKIP_BUILD=1` uses the images already built. Rebuild after changing the code, or the old code runs.

## What it does not cover

Sysbox (spike S1), Copilot (S2), real Azure DevOps (S3) and a corporate network (S4). The node probes show what holds for this cluster's network (k3s with flannel and its own policy controller, in a container); the WSL2 machine runs the same k3s, but its kernel, its bridge and Sysbox's view of the node are not tested here. Those need the Windows machine; see the design's Phase 0.
