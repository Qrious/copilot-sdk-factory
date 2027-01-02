# Copilot Factory: design

Status: draft for review, 2026-12-19; loop principles added 2026-12-20

A local software factory that takes goals (mostly Azure DevOps PBIs, sometimes ad hoc)
through Anthropic's AI-native SDLC stages, with GitHub Copilot doing the work in
sandboxed pods and a person holding every gate that matters.

It uses a common shape for sandboxed coding agents on Kubernetes (namespaces
with a fence, Sysbox session pods, an egress gateway as the only way out, a
broker that holds the credentials), with the GitHub Copilot SDK as the agent and
a local web app as the place where people watch and decide.

## 1. Goals and non-goals

Goals

- Work is goal-oriented: every run starts from a written, accepted proposal, not a prompt.
- Tickets live in one Azure DevOps project, source code in four or five others. The factory treats that as normal. A repository can also be on GitHub (section 5).
- A wizard turns a rough idea into a PBI that is worked out well enough to analyze, and writes it to Azure DevOps.
- Ad hoc tasks go through the same pipeline with a shorter path.
- Sessions run in k3s inside WSL2, under Sysbox, with held network egress.
- A web app on Windows shows the state of the factory and is where gates are approved.
- Telemetry shows where time, tokens and rework go, per stage and per skill version.

Non-goals (v1)

- Merging PRs or deploying. The factory opens PRs; people merge and release.
- The Maintain stage (production signals opening new changes). Left as a later phase.
- Multi-user or multi-machine use. One developer, one workstation.

## 2. The pipeline

The stages are Anthropic's (Plan, Design, Build, Test, Deploy, Maintain). The
artifacts and the mechanics are OpenSpec's: every goal is one OpenSpec **change**
in the source repo, and the factory moves it through OpenSpec's own flow
(explore → proposal → specs and design → tasks → apply → verify → archive).
Each artifact is committed when it is accepted, and that commit starts the next stage.

| Stage | OpenSpec step | Artifact in `openspec/changes/<id>/` | Who acts | Gate |
|---|---|---|---|---|
| Plan | explore, then the proposal | `proposal.md` (Intent, Scope, Approach) + the PBI | You with Copilot, in the wizard | You accept the proposal (PBI gets `factory:ready`) |
| Design | continue: delta specs, then design | `specs/<capability>/spec.md` (ADDED / MODIFIED / REMOVED requirements with scenarios), `design.md` | Copilot | `openspec validate --strict` passes, then you approve |
| Build | continue: tasks, then apply | `tasks.md`, the diff, tests; checkboxes ticked as work lands | Copilot | You accept `tasks.md` |
| Test | verify, plus the repo's build, test and lint commands | verify report, test results | Copilot | Commands pass; no CRITICAL verify finding |
| Deploy | PR, review, archive | PR + findings; on approval the change is archived, which merges the deltas into `openspec/specs/` | Copilot, then people | People approve and merge in Azure DevOps |
| Maintain | Not in v1 | | | |

How the playbook's artifacts map: `intent.md` is `proposal.md`, `spec.md` is the
delta specs plus `design.md`, and `plan.md` is `tasks.md`.

Rules:

- Nothing is implemented without accepted tasks. If the implementation departs from them, the artifacts change in the same commit (OpenSpec's update step), never silently.
- The agent cannot approve its own work and has no route to the main branch.
- Review findings inform; they never approve or block on their own. The review session checks the diff against the delta specs' scenarios.
- The PBI's acceptance criteria become scenarios in the delta specs, so there is one testable statement of each, and the PBI links to it.

### How the factory drives OpenSpec

The state machine does not guess where a change stands; it asks the CLI.

| Need | Command |
|---|---|
| Create the change for a goal | `openspec new change <id> --json` |
| Which artifact is next, what is blocked | `openspec status --change <id> --json` |
| What to give the agent for the next artifact | `openspec instructions <artifact> --change <id> --json` |
| Deterministic check before a human gate | `openspec validate <id> --strict --json` |
| Close the change | `openspec archive <id> --yes` |

The agent does the writing through the skills OpenSpec generates for Copilot
(`.github/skills/openspec-*`, from `openspec init --tools github-copilot`). The
factory uses the expanded profile, because its one-artifact-at-a-time `continue`
step is what lets a gate sit between artifacts; `propose` (everything in one
step) is not used.

**What is built of this, and how it differs.** The flow above has the agent write each artifact through OpenSpec's skills, with a gate between them. What is built is narrower and keeps the session that drafts read only: the plan session answers with the proposal, the deltas and the tasks as data, the API checks them (`readProposal`), a person accepts them when `openspec.approve` is on, and the runner writes the files (`changeFiles`). So there is one gate, on the whole change, and the agent never authors the proposal it is then held to. Of the CLI only `validate --strict` is used, by the runner before delivery. Build sessions take the tasks a few at a time, and the broker reads the ticks from its own fetch of the branch to decide whether another session follows. Archive and `openspec init` are left to a person: the main specs are a protected path.

Conventions:

- Change id: `<work-item-id>-<slug>`, for example `48213-order-export-csv`.
- `.openspec.yaml` in the change carries `x-tracker: AB#48213` and `x-goal` (OpenSpec ignores `x-` keys).
- A change with no behaviour change (refactor, tooling) sets `skip_specs: true`; the wizard asks, the agent does not decide this itself.
- Archive is the last commit on the PR branch, made after the review pass. Main then always has specs that match the code, and two changes that touched the same requirement show up as an ordinary merge conflict in `openspec/specs/`.
- A repo that has no `openspec/` yet gets a one-off onboarding PR (`openspec init`, a `config.yaml` with the repo's context and rules). Specs start empty and grow one change at a time.

### One mode

The first design gave every goal a risk tier (exploration, routine, critical),
with more gates and a stricter permission handler per tier. In use the
stricter tiers refused harmless commands (changing directory, listing package
sources, reading a package index) and bought no safety, because the handler is
not the boundary: the pod, the broker and the egress gateway are. So the
tiers are gone and the factory has one mode, which is what exploration was. A
session may run any command and call any configured tool; what that reaches
is the fence's to decide.

What the tiers decided besides permissions has its own switch now: whether a
repository's goals are built from an OpenSpec change (`openspec.enabled`, a
repository's `openspec`, and per task on the board), and whether a proposal
waits for a person (`openspec.approve`, or `plan.gate: ask`).

### The unit of work: the backlog item, with Tasks as scope

A goal is one backlog item (a PBI or a Bug): one OpenSpec change, and one pull
request per repository, reviewed against that item's acceptance criteria.
Azure DevOps Tasks are not goals of their own:

- The intent and the acceptance criteria live on the backlog item; a Task on its own is a fragment without them.
- Several sessions on Tasks of one item would edit the same code and undo each other's work (the "avoid cycles" principle: one writer per piece of work).
- The agent's own plan is `tasks.md`, accepted at the Build gate. Existing Tasks are context for the proposal, and the factory keeps them in step as work lands (and adds one per repository for a multi-repo goal).
- A Task can also be started as a goal of its own when `tickets.startTasks` is on (for Tasks that are good-sized units on their own). Its goal carries the parent item's description and acceptance criteria as context, is told to do that Task only, and links its pull request to both. Tasks of one item run one after another, never at the same time, so they do not edit the same code at once.

The board's Plan column follows this: Tasks are grouped under their item,
with the item's progress, and an item that is not yours shows as context for
the Tasks of yours under it.

### Tickets, and goals that span repos

Azure DevOps stays the source of truth for the ticket; the change folder in the
source repo is the source of truth for what will be built. They are linked both
ways: the PBI links to the branch, the change folder and the PR, and the change
carries the work item id. This survives the tickets/source split, since work
items and PRs link across projects within one organization.

A goal that touches several repos gets one change per repo with the same
work-item id, a child Task per repo, and one session per repo. The proposal is
written once and copied; the delta specs, design and tasks are each repo's own.
OpenSpec's stores (a shared spec repo with `references:`) would fit this better
but are beta, so they are left for later.

### The factory as a loop

Besides Anthropic's playbook, the design follows the
[principles of loop engineering](https://jonathannen.com/principles-of-loop-engineering/).
The post is about loops that run, judge their own output and correct
themselves. This factory holds a person at every gate and never merges, so not
every principle applies as written. Here is where each one lands:

| Principle | In this factory | Phase |
|---|---|---|
| Backpressure | Review is the slow end. No new session starts while `sessions.maxOpenPullRequests` draft PRs wait for a person; a merged or abandoned PR frees its place. With no automerge, review capacity *is* the factory's throughput, so this limit matters more here than in the post. | 1 |
| Avoid cycles | One goal owns one change folder and one branch; no two sessions write the same branch. Two goals in one repo can still collide in code, so merge conflicts between open factory PRs are counted and pause intake for that repo past a threshold. | 1 (ownership), 2 (conflicts) |
| Close the loop | The factory follows each PR to merged or abandoned, and writes back to the PBI. Telemetry ties each goal to what happened after merge: reverts, bugs linked to the PBI. | 1 (PR state), 2, 4 |
| Give loops a purpose | One session does one stage of one goal in one repo. Review, docs and refactoring are separate sessions with their own prompts, not extra duties of the build session. | 2, 5 |
| The codebase is the harness | The factory's skills, rules and prompts live in this repo (`skills/`), versioned by commit; repo context lives in each source repo's `AGENTS.md` and `openspec/config.yaml`. A correction made twice becomes a rule, not a fix. | 2, 3 |
| A loop has to be able to subtract | A refactoring or cleanup goal is an ordinary goal; the harness is pruned too (rules and skills with no trigger or no effect in telemetry are removed). | 4, later |
| Slow feedback makes a loop unstable | The session runs the repo's lint and build commands from a post-tool-use hook after each write, with messages written for the agent, so a mistake is fixed in the turn that made it, not at the PR. | 3 |
| The loop cannot rewrite its own instructions | Sessions cannot edit `skills/`, the factory's rules or another stage's accepted artifacts (hard deny in the handler). Changes to instructions come from a person, or from a separate supervisor step that a person approves. The review session runs on a different model from the one that wrote the code. | 1 (deny), 3, 5 |
| Stop triggers and a kill switch | Pause button on the board (start nothing; optionally stop running sessions), a stop button per goal, and a stop trigger: `sessions.pauseAfterFailures` failed sessions in a row pause the factory until a person resumes it. A pause survives a restart. | 1 |

### Follow-ups, instructions and base branches (built ahead of their phases)

- **Follow-ups.** A session does not wait for a person. When it has ended, a person can reply on the board, which starts a follow-up session on the same goal: same branch, same pull request, with the conversation so far (the person's replies and how each session ended) in the prompt. Replies are a stopgap: they are capped per goal (`sessions.maxFollowUps`), counted on the board, and a reply can be saved as an instruction for the repository, so a correction becomes harness instead of conversation. In the dark factory this aims at, the count trends to zero.
- **Instructions.** The owner's private guidance lives in git-ignored files (`instructions/_all.md`, `instructions/<repo-id>.md`), loaded into a ConfigMap only the broker reads, plus the instructions saved from replies. They reach the agent as appended system instructions. Sessions cannot write either.
- **Running the product.** A repository can name repositories that go `alongside` it (for example an Aspire AppHost), cloned next to it read only through the broker, and a `run` command that the session's `factory-app` helper starts, waits for and stops. With `docker: true` the pod starts a Docker engine for the product's containers: the pod begins as root (an unprivileged user on the host under Sysbox and `hostUsers: false`), starts the engine and runs the agent as `node`. The nested containers stay inside the pod's network policy and the egress gateway; container registries are on the allowlist for pulls.
- **Local repositories.** A repository alongside can come from a clone on the factory's own machine instead of Azure DevOps (`alongside: [{ local }]`), for changes a person can read but not push. The git-ignored `local-repos/` folder is mounted into the broker read only, through a persistent volume because the namespace refuses host paths in pods. The broker runs `git upload-pack` on the named folder, with none of its own environment, and answers only the two fetch requests; a session still talks only to the broker, and only sessions of the repository that names the clone get it. This puts a `git` binary and a host folder within the broker's reach, which is why the mount is read only and one folder.
- **Base branch.** A repository can name a `baseBranch` that carries what the code needs to build and run in a session. Sessions start from it; at the end the runner rebases only the agent's commits onto `defaultBranch` and pushes those (asking the agent, in the same session, to resolve a commit that does not apply there, and checking that nothing of the base branch came along), and a follow-up re-applies them on top of the base branch. Work that only applies on top of the base branch is pushed to a side branch and no pull request is opened.

### The review session (built ahead of its phase)

With review on, a change is reviewed by a second session before its pull request waits for a person. The parts, and why each is there:

- **A reviewer that did not write the change.** The review is its own pod and a new Copilot session. It is given the task, the diff, the rule and the author's closing summary as a claim to check. It gets none of the author's conversation, none of a person's replies and none of the board's skills or MCP servers, so nothing the author was told or talked itself into reaches the reviewer.
- **Read only where it counts.** The session token says it is a review. The broker forwards only git fetch for it, gives it no MCP server and accepts a review from it, not a result. The permission rules allow reading and read-only commands; that keeps the work sensible, and the token is the boundary.
- **One rule, read by both sides, with a version.** The author's prompt and the reviewer's prompt carry the same text. Every hunk gets one class: in scope (the task asks for it, or the task's change needs it), or a finding (a refactor, an unrelated fix, churn, a new dependency or abstraction, a suppression), and for tests either an honest change or one that makes a test easier to pass. A hash of the text is recorded with each review.
- **A verdict in a fixed shape, judged by code.** The reviewer ends with a JSON verdict, and nothing after it. The block carries a random text from that run's prompt, which is in none of the material under review, so JSON the reviewer quotes from the diff, the task or the author's summary cannot be taken for its verdict; a second block that reads as a verdict makes the answer unusable. The runner checks the verdict is whole, names only classes of the rule, covers every changed file and decides every open finding, and asks a fresh reviewer once more if not. The API checks it again and decides: anything found goes back to the author; the change passes only when every reviewer approves, nothing was found and nothing is open.
- **The facts come from outside the pod.** The broker fetches the branch itself with git and works out the commit, the changed files, the line count, the skipped tests and whether named tests exist. The API judges the review on those and holds it when the session looked at another commit or the fetch failed. Protected paths and the need for a second reviewer are decided on the control side. A pass belongs to one commit and becomes a hold when the pull request moves on.
- **A push is read before it is forwarded.** The broker forwards a push only when it updates the goal's own branch, and looks at the delivered branch before it opens a pull request.
- **One token, one session.** A session token carries the number of the session it was made for. The author's token stops counting when its session reports, so it cannot push or report during the review that follows.
- **Checks no model is asked for.** Added lines that skip a test, named covering tests that do not exist in the reviewed commit, deleted tests whose code is still there, and changes to paths only a person may change (these are held, not reviewed).
- **A second reviewer for what matters more.** A large change, one of a kind that always does (an architecture change, a breaking bump), or one that alters what can be observed, gets a second reviewer that does not see the first one's verdict and is asked to find the reason not to pass it.
- **A bounded loop with a way out to a person.** Findings go back to the author's session, which fixes or disputes each. A reviewer whose answer has the wrong form corrects it once in its own session, and only then is a fresh one asked. A round limit, a finding disputed twice, an unusable reviewer or a lost pod all end with the review held for a person. A failed review never fails the change.
- **Nothing is approved.** The outcome is a comment on the draft pull request and a state on the board. The factory still does not vote, merge or publish the draft.

What it does not do yet: run the build or the tests (it reads them), review against OpenSpec delta specs, or learn from reviews a person overturned.

### The readiness check (built ahead of its phase)

This is the useful core of the Plan and Design stages without the whole OpenSpec flow. Before a task is built, a session that only reads looks at the task and the code and answers with a plan (steps, files) or with questions. The goal sits in Design meanwhile.

- **Decided outside the pod.** The session reports the planner's answer as text; the API reads it (`readPlan`), and an answer that says "ready" without steps or "unclear" without a question is no answer.
- **A gate that only stops what is unclear.** A clear plan is built at once (`plan.gate: auto`) or waits to be accepted (`ask`). An unclear task always waits, with status `waiting`, and a person's reply sends it back for another look. The checks are bounded.
- **The kind of task decides who looks.** The planner names the kind (`taskKind.ts`: reach, dependency, contract, database) and the API decides what follows from it (`kindWaits`): an architecture change, a breaking bump, a contract change and a plan without a kind wait for a person whatever `plan.gate` says. A person's correction outlives later checks. The first and the second also get two reviewers whatever their size (`kindSecond`), which the API checks again. The planner's word is a prediction; after the build the changed files are held against it (`designChecks`), and a difference is shown.
- **A missing test has to earn another round.** Reviewers that try a change by taking pieces out of it always find one more test to ask for, so a large change never passed. From the second round on, only a gap in what the task asks for, or in what the author just changed, sends it back. The rest is a list for the person. The API applies this by the round it counted itself.
- **Done is judged criterion by criterion.** One verdict on a whole change hides which part of the task is missing. A reviewer answers each acceptance criterion by its number, the API holds that against the criteria on the goal, and one that is not met is a finding whatever the verdict says. "Could not settle it here" is an answer of its own, so that a reviewer without a real server does not have to guess.
- **What cannot be met goes to a person, not round again.** An author that cannot fully meet a criterion and a reviewer that holds it to it would use up every round and settle nothing. So the planner asks about such a criterion before the build, and the author reports one after it (`unmet.ts`); the API holds the goal for a person before a review. Their decision becomes part of the criterion, because the reviewer sees none of the replies and would otherwise judge by the old words. A pod can only make a goal wait this way, never pass it.
- **A finding that stays open says why.** What is wrong after a fix is often not what was wrong before it. The reviewer's reason of the last round (`stillOpen`) goes to the author, the next reviewer and the board with the finding; the original text stays as it was raised.
- **A new test has to pass every time, and not only here.** A test that waits for something in the background can pass in one folder and fail in the next, because some frameworks take the order of the tests from the path. In a trial an author saw such a test pass every time, and both reviewers, each in a checkout of its own, saw it fail in most of their runs. So the author is told to run such tests about ten times and in another order too, and a reviewer to run them again and say how often they failed. These are instructions; the factory itself does not run the tests.
- **How much a bump is worth testing is a person's choice.** A one-line bump of a package nobody tests can bring hundreds of lines of tests with it. That can be right, and it is a lot to read. So the planner describes the set (`newTests.ts`) and a person chooses with the plan. The choice travels as data from the control side: a reviewer sees none of the replies, and would otherwise ask for the very tests a person turned down. A pod can only describe the set, never choose.
- **Design is advice, not a gate.** Whether code is coherent or follows an existing flow is a judgement, and a gate on it would send authors round in circles. So one design reviewer looks, once the change goes to a person (it passed, or its last round is over), and its notes go to the person. It is the only reviewer that gets the accepted plan, and it gets it after the others have answered, so that they judge the change on the task alone.
- **A diagram is data, and it is checked before a person checks it.** For an architecture change the planner gives parts and links (`diagram.ts`), never a picture or markup. One that contradicts itself is not shown; where it and the plan's files disagree, the board says so. Accepting the plan is accepting the diagram.
- **It never fails a goal.** No usable answer, or a lost pod, from the first check means the kind of task is not known, so the goal waits for a person, who has it looked at again or built as it was asked. When a later check fails, the goal is built only if an earlier one came to a kind that does not wait.
- **Read only at the broker.** The token is marked as a plan: fetch only, no result, no review, no MCP servers.

- **The work item leads.** What the item's own fields say is read by rule before any session (`readiness.ts`): ready, thin or vague. `plan.workItems` sends the ones that do not say what done is to the check even where checks are off. The planner answers with the acceptance criteria as well, and proposes them, as a question to a person, where the item states none.
- **Criteria become tests first.** With `sessions.testsFirst` the session that builds is told to write a failing test per criterion and commit it before the change. This is an instruction and not yet a gate: the broker does not check the order of the commits.
- **The question can go where the item is.** A person may send what the check left open to the work item as a comment (`tickets.writeBack.questions`), in the words they leave in the box, and have the item read again when it is answered. The factory posts nothing there by itself: text a planner wrote reaches Azure DevOps only through a person. Whether it should ever post on its own is an open decision.

The same `waiting` status carries the other things a person is asked: a question the agent parked, and a goal whose budget is used up.

### Drafting a work item from a request

Intake by tag takes tickets that exist; this makes one. A request a person pastes is drafted into a backlog item by a session with a plan token, so it is read only and can report nothing but its answer. The API reads the draft (`readDraft`) and holds it for a person. Only the approval creates anything: the API takes the item as the person sent it (`readApproved`), and the broker creates the work item for the API alone, where `tickets.create` says. That is the one place text a model had a hand in reaches a work item, and it gets there as text a person approved, escaped. The goal then ends as `drafted`, or goes on as a goal from that work item.

### A start branch per task

A person can start a task from a branch other than the repository's own start, in two ways. On a branch of its own, the start branch takes the default branch's place for that goal: the clone, the pull request's target and what the change is compared with (`branchesFor`). Or on the start branch itself, which then is the goal's branch: the first session checks it out instead of making it, and the broker uses the pull request the branch already has before it opens one. The choice is made on the control side and the broker still forwards a push only to the goal's one branch, never the default or base branch. The repository's own review rules still come from the real default branch, since a start branch can hold anything.

A start branch that is not there yet can be made for the task (`createFrom`). That is done by the control side, not by a session: the API asks the broker when the task is started, and the broker makes the branch through Azure DevOps at a commit that is already in the repository, telling it the branch must be new. It is the one place the factory writes to a repository outside a session's push, so it is kept narrow: a person's choice on the board, an existing commit, never over a branch, never the default or base branch, and no commit of the factory's own. After that the goal is a goal with a start branch like any other. A person can also name the task's own branch (it is then simply the goal's branch, and must be new) and the branch the pull request goes into (`targetFor`), which changes where the broker opens the pull request and nothing else.

### dotnet format by the runner

Formatting is deterministic, so the runner does it, not the agent: `dotnet format` on the files the goal changed, after the session and before delivery, as a commit of its own. The `.editorconfig` may come from a repository alongside, so that one shared style serves many repositories without being copied into them. A copy sits in the folder above the repository for the whole session, where tools find it and git does not, so the agent's own builds follow it too; the runner's run at the end puts it in the root for that run, so a repository's own `root = true` does not switch the shared style off.

### A budget per goal

Every loop in the factory is bounded by a count (follow-ups, review rounds, feedback sessions), and together they can still add up. `goalBudget` is the one cap over all of them: sessions, tokens or premium requests per goal, checked by the API before it starts a session (`overBudget`). A goal at its limit waits for a person, who allows one more budget or leaves it.

### Questions from the agent (built ahead of its phase)

Phase 3 planned parked permission requests; the same shape serves a question. The SDK session is kept open between turns, so the agent can end a turn with a question and get the answer as its next message, with everything it knows still there. The runner sends the question through the broker to the API, which puts it on the goal, and asks for the answer every few seconds for a bounded time. With no answer the agent is told so and finishes what is certain; the goal then waits (`waiting`, for a question) and the answer starts a follow-up session on the branch. The count per session and the session check are enforced by the API, not the pod.

### Interactive sessions

The factory is not yet good enough to do every task alone, and a follow-up session is a slow way to steer: a new pod, a fresh clone and a model that has to read everything again. An interactive task keeps its build session open instead. It is the same mechanism as a parked question, made the normal case: after each turn the runner asks the broker for the person's next message and sends it as the next turn of the same SDK session. The API keeps the messages a person sent that the session has not taken yet on the goal (`chat`), hands them over between two turns, and passes on two requests: stop the turn that runs (the runner aborts it and waits again), and finish. Only on finish, or after `chat.idleMinutes` without a message, or at `chat.maxMinutes`, does the session go on to what every session ends with, so nothing is pushed in the middle of a conversation. The pod's deadline and the token's expiry are longer for such a session and nothing else about the fence differs. Sessions the factory starts by itself for the goal (review, the answer to a review, feedback, open tasks) are never conversations. A goal that ran by itself can be taken over the same way ("Open chat"): it becomes interactive, a session starts on its branch, and the person says with one click why they step in (`CHAT_REASONS`); the reason is kept as a `chat.opened` event. The reasons are counted in the Learning view. No AI review follows a conversation by itself: the person was there for all of it, and asks for a review on the board when they want one.

### Learning from corrections (built ahead of its phase)

A person's corrections are the factory's best signal, and they are already in the event log. `packages/shared/src/learning.ts` reads four things from goals and events, storing nothing: corrections repeated across goals of a repository (suggested as a saved instruction), reviews a person overruled or that missed something (by finding class), why a person opened a conversation on a goal that had run by itself (by the reason they gave; only "the build fails", "the review is wrong" and "wrong approach" count against the factory), and the corrected goals as eval cases. A replay of those cases against a changed prompt or rule is the missing half and belongs with the telemetry phase. A conversation is read once more when it ends: a session in the same pod that only reads (`chat.retro`) names what the factory was missing in one of seven categories and the smallest change that would have made the conversation unnecessary, and the runner keeps the change made in the conversation next to it (`packages/shared/src/retro.ts`). Both are events from a pod, so they are shown and decide nothing; an instruction suggested there is saved only by a person.

### Reviewing a pull request the factory did not open

A person names a repository and a pull request; the broker reads it from Azure DevOps, and it becomes a goal marked `reviewOnly`. The reviewer is the one the factory's own changes get: independent, read only, judged on the control side from the broker's own fetch, with a comment as the outcome. What differs is what follows. The factory's own change goes back to its author session when the reviewer finds something; here there is no author session and there must never be one, because the branch belongs to somebody else. So findings are held for a person, a reply is refused, and nothing the pull request says back starts a session. Acting on the findings is a separate, explicit choice: a task that continues on that branch. What the pull request's author gets to see is a choice too: the review posts nothing, and a person publishes the findings they agree with as one comment, or none.

### Auto-fix (a switch per task)

A person switches it on when starting a task. The factory then answers two things about that task's pull request without being asked: a conflict with the target branch, and a failed build. The order is fixed: tooling first, a model only where tooling stops.

The broker reads whether Azure DevOps could merge the pull request (`mergeStatus`); a pod is never asked. On a conflict the API starts a session marked `rebase`, and the runner rebases the goal's branch onto the target before any agent exists. A clean rebase is pushed and the session ends there. A rebase that stops hands the agent the files in conflict; the runner continues it after each turn, checks that no conflict marker is left, and gives it up otherwise, leaving the branch as it was. The push replaces the branch only if it is still at the commit the rebase started from, and it goes through the broker's usual check: the goal's own branch and nothing else.

The rebase is for a branch the goal made. On a branch a person named to continue on, the agent merges the target instead and the rule against forced pushes stays. With a repository base branch the conflict waits for a person. Each conflict is acted on once per commit of the branch, and the sessions count against `feedback.maxSessions`, so the loop is bounded.

### SonarQube

Fixing SonarQube issues is not a flow of its own. The broker reads SonarQube Server's web API (issues, quality gate, hotspots, rule texts) for a session's own project and pull request, and the session sees it through a command in the pod, `factory-sonar`. So any task can be about them, and a task that continues on an existing pull request's branch can clean up a pull request the factory did not open. The token stays in the broker, nothing is written to SonarQube, and the text that comes back is marked as information. Not built: batching by code, waiting for the next analysis, and a check that holds a change which adds suppressions. Those were considered and left out in favour of the plain task; they can be added if the plain task turns out to wander.

### Feedback from the pull request (built ahead of its phase)

A pull request answers back in two ways, and a person should not have to carry either to the board by hand.

- **A failed build.** The broker, which holds the credential, lists the builds of the pull request's merge ref with the state of the pull request. For a failed one it reads the failed steps, their errors and the end of the first one's log. The API starts the author's next session with that as its follow-up, once per build and only for the commit the pull request is at.
- **A session that asks.** The same read is behind `factory-ci`, a command in the pod: a session, an interactive one above all, sees the builds of its own pull request (running ones too), the failed steps and the end of their logs. The broker reads them for the goal's pull request; the session names none, and nothing about a build can be changed.
- **Comments.** The broker reads the open threads, without system notes and without the factory's own review comments. The API keeps the new ones on the goal. A person sends them from Needs you, or they are sent as they come when set to `auto`.

Both become a follow-up session on the same branch, counted apart from a person's replies and bounded per goal. The text is somebody else's: it is quoted in the prompt as reviewers' words, with the statement that it changes no instructions, and it goes through the same fence as everything else. The verification is the pipeline's own result, read by the control side; the author's pod reports nothing about it, and the reviewer never sees it.

## 3. Architecture

```
Windows                         WSL2 (Ubuntu, systemd)
┌──────────────┐  localhost     ┌─────────────────────────────────────────────────┐
│ Browser      │───────────────▶│ k3s (single node)                               │
│ factory UI   │   :8080        │                                                 │
└──────────────┘                │  cf-control      api+ui · orchestrator · broker │
                                │                  postgres · otel-collector      │
                                │  cf-sessions     one pod per session (Sysbox):  │
                                │                  runner + Copilot runtime + repo │
                                │  cf-egress       egress gateway (DNS + SNI      │
                                │                  allowlist)                     │
                                └───────────────┬─────────────────────────────────┘
                                                │ only allowlisted hosts
                                  Copilot API · dev.azure.com · package feeds
```

The web app is served from the cluster and reached from Windows through WSL2's
localhost forwarding. Nothing is installed on Windows besides WSL itself, and
nothing listens on the LAN.

### Components

| Component | Namespace | Does |
|---|---|---|
| `api` + UI | cf-control | REST and a live event stream for the UI; serves the web app; owns the goal state machine |
| `orchestrator` | cf-control | Polls Azure DevOps for ready work, creates session pods, enforces the concurrency limit, cleans up |
| `broker` | cf-control | The only holder of Azure DevOps credentials. Proxies git fetch and push for each session's assigned repo and read-only package restore from the listed feeds, opens PRs, writes work items and links. Hands sessions a short-lived Copilot token |
| `postgres` | cf-control | Goals, stage transitions, gate decisions, permission decisions, session events |
| `otel-collector` | cf-control | Receives OTLP from runners; writes to Postgres; optional export to the monitoring system work already uses |
| session pod | cf-sessions | `runtimeClassName: sysbox-runc`, `hostUsers: false`. The runner drives one Copilot session for one stage of one goal in one repo |
| egress gateway | cf-egress | Sessions' only nameserver and only route out. Allowlist by host name; denials are logged and shown in the UI |

### The fence

- NetworkPolicies: session pods accept nothing and send only to the egress gateway and the broker. The gateway sends only to public 80/443 and DNS.
- A node guard (`deploy/node-guard.yaml`) for what the policies leave open, both found by probing from a session pod. k3s's policy controller writes IPv4 rules only, but pods and the node keep link-local IPv6 addresses, on which the kubelet, the cluster's API, Postgres and the API's internal port all answered; and the controller lets the node port range on the node through before any policy. The guard is a DaemonSet in the node's network namespace with NET_ADMIN only. It keeps two rules in the mangle table's PREROUTING chain: drop all IPv6 from the pod network's bridge, and drop new connections from the pod range to the node's own addresses in the node port range. The end-to-end test probes both on every run, and every session checks at its start that its node does not answer over IPv6 (`apps/runner/src/fence.ts`), since the rules are gone after a reboot until the guard is back. A different network plugin, or a dual-stack cluster, needs this looked at again.
- An admission policy requires Sysbox and `hostUsers: false` for every pod in `cf-sessions`.
- Quota on `cf-sessions` caps concurrent sessions (start with 2) and memory, sized to what WSL2 is given in `.wslconfig`.
- No Azure DevOps credential ever enters a session pod. The pod's git remote points at the broker's git proxy, which adds the credential and forwards fetch and push for the session's assigned repo only. The agent pushes its own branch as it works.
- Package restore from Azure Artifacts works the same way, without changing the repo's `nuget.config`: the egress gateway hands connections for `pkgs.dev.azure.com` and `<org>.pkgs.visualstudio.com` to the broker's feed proxy instead of the internet. The proxy presents a certificate from the factory's own certificate authority. Session pods trust that authority, it is name-constrained to those two hosts, and its key is deleted once its one certificate is signed. The proxy adds the PAT and forwards only GET and HEAD requests for the feeds listed in `factory.yaml`. Sessions can restore packages; they cannot publish. Package downloads that Azure Artifacts redirects to its blob storage (`*.vsblob.vsassets.io`, signed addresses that need no credential) go out through the gateway directly.
- Production branches are protected by Azure DevOps branch policies, so a push can only ever land on a working branch. The factory relies on that and does not add its own branch rules. A session can write a bad branch; it cannot touch anything else.
- The Copilot token in the pod is short-lived and useless outside the allowlisted Copilot hosts.
- Behind a network that inspects TLS, the company's root certificate goes in the git-ignored `certificates/` folder. `deploy.sh` loads it into a ConfigMap; the broker adds it to its trusted authorities at start, and the runner adds it to the trust bundle of the session's tools (and to the system store when the session runs Docker). It is a certificate, not a credential, so it may enter a pod.
- Trust for NuGet package signatures is a separate opt-in (`certificates/nuget-signing/`, its own ConfigMap, session pods only). A TLS-inspecting proxy's authority must not be able to vouch for packages, so neither folder's certificates count for the other purpose. NuGet reads one system bundle in place of the SDK's code-signing roots, so the runner writes the public roots of every installed SDK plus the opted-in ones, and stops the session on any mistake, since NuGet would silently ignore a bad bundle. Verification stays on, and timestamp roots and SDK files are not touched. The agent controls its own environment, so this helps honest work and is not part of the fence.

The fence, not the permission handler, is the security boundary. The handler is
about keeping the work sensible and the person informed.

## 4. The runner and the permission handler

The Copilot CLI's approval model is interactive. Headless, a request that needs
approval and finds no handler is denied (`user-not-available`). The SDK lets the
runner answer those requests in code, which is the reason to use it.

The runner is a small program in the session image. It:

1. Reads its assignment (goal, change id, the artifact or step to do, repo) from the broker.
2. Starts a Copilot session with the stage's system message, the factory's skills, the repo as working directory, and its hooks and permission handler.
3. Streams every session event to the collector and the API.
4. Ends by pushing the branch with the stage's artifact and handing back a result record.

### Decision ladder

**What is built of this.** Rung 1, and then everything else is allowed: the
factory has one mode (see One mode above), so there is no tier policy, no
classifier and no asking a person. The ladder below is the first design, kept
for the reasoning; rungs 3 and 4 are not built and are not planned as written.

Each tool call goes through `onPreToolUse` and the permission callback. The
handler resolves it at the first rung that has an answer:

1. **Hard deny.** Never allowed: changing remotes, credential files wherever they are, `az`, `kubectl`, deploy and publish commands, editing protected paths (pipelines, `openspec/specs/**` before the archive step, other goals' change folders, and artifacts of stages already accepted unless the update step is running).
2. **Rule allow.** Reads and writes inside the workspace; the repo's declared build, test, lint and format commands; git, including `git push` to the assigned repo; package restore through the feed proxy and the allowlisted public registries.
3. **Tier policy (first design, not built).** Exploration allows unknown shell commands inside the workspace. Routine allows them if a classifier call (a cheap model, given the command, the plan and the tier) rates them consistent with the plan. Critical skips the classifier.
4. **Ask a person.** The request is parked, shows up in the UI's inbox with the command, the plan step it belongs to and the classifier's view, and waits up to a timeout. No answer means deny, and the agent is told why so it can try another way.

Answers given in the inbox can be saved as a rule for that repo ("always allow
`dotnet ef migrations script`"), which is how the rule set grows from real use
instead of guesses. Every decision, at every rung, is recorded with the rung,
the verdict and the time waited.

Start in shadow mode for rung 3: the classifier's verdict is logged but a person
still decides, until the logged agreement rate justifies trusting it.

## 5. Azure DevOps

### Configuration

One file, `factory.yaml`, mounted into the control plane:

```yaml
azureDevOps:
  organization: https://dev.azure.com/<org>
  tickets:
    project: <TicketsProject>
    readyQuery: "[System.Tags] CONTAINS 'factory:ready' AND [System.State] <> 'Done'"
    workItemType: Product Backlog Item
  feeds:                                            # Azure Artifacts feeds sessions may restore from
    - { project: <SourceProjectA>, name: <feed> }
  repos:
    - id: orders-api
      project: <SourceProjectA>
      repository: orders-api
      defaultBranch: main
      match: { areaPath: "Tickets\\Orders" }        # how a PBI finds its repo
      commands: { build: "dotnet build", test: "dotnet test", lint: "dotnet format --verify-no-changes" }
    - id: portal-web
      project: <SourceProjectB>
      ...
```

### Routing a ticket to code

A PBI finds its repos by, in order: an explicit `factory:repo=<id>` tag, the
area-path match, then a suggestion from the Design agent that you confirm.
The mapping is confirmed in the wizard and stored on the goal, so a ticket never
starts a session against a guessed repo.

### Intake, write-back, credentials

- The board lists your tickets from every project in the organization: one WIQL query (`azureDevOps.tickets.query`, by default everything assigned to the PAT's owner that is not finished), polled every few minutes because a laptop cannot receive service hooks. Tickets can live in any project, not only the tickets project.
- "Current sprint" is decided by dates, not by a team: Azure DevOps ties `@CurrentIteration` to one team, and the tickets span projects and teams. A ticket is in the current sprint when today, in `tickets.timeZone`, falls between its own iteration's start and finish dates. The board filters on that by default.
- Listing a ticket does not start work on it. A person starts it on the board, or, with `tickets.intake`, tags it in Azure DevOps: a ticket of yours with the intake tag becomes a goal at the next fetch, in the repository the tag names. A work item is taken in once; the factory does not tag or claim anything itself, it remembers by the goal it made. (Built, simpler than first drawn: one tag, no `factory:claimed`.)
- The factory writes back, when `tickets.writeBack` is set: a state and a history comment when the first session starts, when the draft pull request opens and when it is merged. The API decides the moment and the broker writes, so the credential stays where it is. A comment per OpenSpec stage and child Tasks for multi-repo goals come with those phases.
- PRs are opened in the source project with the PBI linked, as draft until the review pass has posted.
- Credentials: Azure DevOps is reached with a personal access token (PAT). One PAT covers the tickets project and the source projects, with scopes Work Items (read, write), Code (read, write), which also covers opening PRs and posting review threads, and Packaging (read) for restoring from Azure Artifacts feeds. It is stored as a Kubernetes Secret in `cf-control`, read only by the broker, and set once through the Settings screen or `kubectl`. It never reaches a session pod or a log.
- Where an organization's conditional access policy refuses PATs (`VS403463`), the broker uses a Microsoft Entra ID token in its place (`azureDevOps.auth: entra`). The token comes from the owner's own `az` sign-in on the machine: a script outside the cluster asks the Azure CLI for one and writes it to a Secret the broker mounts as a file, about every hour. The broker never signs in itself and holds nothing that can renew a sign-in. A service principal would need no person's sign-in, and is the better answer where an administrator allows one.
- A PAT is tied to you and expires. The Factory screen shows the days left, and work pauses with a clear message, not failed sessions, when the token is rejected. Everything the factory writes shows up in Azure DevOps under your name.

### Repositories on GitHub

Built after the rest of this chapter, for repositories that are not in Azure
DevOps. `factory.yaml` has a `github` section beside `azureDevOps`, each with
its own `repos`; a factory can have both, or GitHub alone (then there are no
work items and no feeds, which stay Azure DevOps things).

- **One shape for both hosts.** The broker's routes ask the repository's own host (`RepoHostApi` in `apps/broker/src/hosts.ts`): open or find a pull request, read its state, details, comments and builds, post a comment, look up or make a branch, fetch a branch for the broker's own look at a change, and where git goes. Nothing above the broker knows which host a repository is on, apart from showing it; a session does not know at all.
- **The same fence.** Git goes through the same proxy with another upstream, so a push is read and refused by the same rule, and the repositories alongside are fetch only. The token is the broker's alone.
- **The credential** is a fine-grained personal access token limited to the listed repositories, typed in at deploy time like the PAT. A GitHub App would need no person's token and would give the factory a name of its own on GitHub; it is the better fit once more than one person uses a factory, and is not built.
- **Builds** are read where a repository says they run (`ci`): the jobs of GitHub Actions, pipelines in Azure DevOps that build the GitHub repository (read from Azure DevOps, in the project `pipelines` names, with the PAT), or both. The Actions API is used for the jobs, not the checks API, because it gives the failed steps and the log and because a fine-grained token is sure to reach it; what other apps reported as checks is added when the token may read checks.
- **What GitHub does not have** is mapped to the nearest thing: a draft pull request is a draft; a review's comment is one comment in the conversation (there is no thread to close); whose turn a pull request is comes from the last review of each reviewer and from who is still asked; a conflict is GitHub's own `mergeable`; comments that were resolved, hidden or written by a bot are not passed on.
- **Work items** are linked by text: `AB#123` in the pull request's description, which Azure Boards turns into a link when the repository is connected to it. Nothing is written to Azure DevOps for that.
- **No redirect is followed** with the token. GitHub redirects a renamed repository; the broker refuses and says so. A job's log is the one place GitHub answers with a redirect by design, to a signed address on another host: that address is fetched without the token.
- **Git over SSH** (`github.git: ssh`), for an organization that allows no other way to its repositories. The key is the broker's, like the token; a session keeps speaking HTTP to the broker and learns nothing of it. Two ways were weighed. One translates each of git's HTTP requests into an SSH connection as it comes: no disk, but the broker would speak git's wire protocol to GitHub by hand, which could not be tried against GitHub here. The other, which is built, uses git itself on both sides: the broker keeps a mirror of the repository, fetches into it over SSH before it lists the branches, answers a session's fetch from the mirror, and takes a push into the mirror with a `pre-receive` hook that sends the same update to GitHub first (only from where the session saw the branch) and refuses the push when GitHub does. The price is a full copy of each repository on the node and a first fetch as slow as a clone. The copy is a cache with a session on the other side of it, so it is given limits (a largest push, a longest time per request, a bound on what waits and runs, a size limit on the volume), a push is one update that is asked about again when its turn comes, and nothing is decided from what objects the copy holds: only from what GitHub's own branches and tags reach. The host's keys are pinned at setup and checked strictly; nothing of a person's SSH configuration is read. Pull requests, comments and builds stay on the token: GitHub's API has no SSH. A deploy key per repository would tie the factory to no person, and is not built: the key is one on the owner's account.

## 6. The web app

Five views. In a dark factory the Line matters less over time, and the
Metrics view is how you see whether it is getting darker: fewer touches by a
person per merged pull request.

| View | Shows |
|---|---|
| Line | What needs you, as a card each, on top. Then the line: your backlog (Tasks grouped under their item, each item with what its own fields say about building from it), and goals under Check, Build, Review, Yours and With reviewers (a pull request a person published, until a reviewer asks for changes or approves), with what ended this week. A work item opens next to "Ready for the factory?", where it is started. A goal opens as a page: where it stands, its sessions as a conversation, the acceptance criteria, the AI review. |
| Needs you | Everything waiting on you, in full, and nothing that waits on somebody else; anything can be taken off with a reason and put back: gates to approve, pull requests to review, parked permission requests, readiness problems on incoming PBIs (Phase 3) |
| Learning | The autonomy rate per week, what was said more than once, what merges say about the review, what the factory was missing in a conversation and the change made in it |
| Metrics | Speed (ready to merged, time per stage, time waiting on a person against time waiting on the agent), quality (pull requests abandoned or reverted), autonomy (follow-ups, refusals and person touches per merged pull request), cost (tokens per goal), all as weekly trends and per repository; later the skills table (section 7) |
| Settings | Session pods, queue, limits, pause, egress denials, PAT expiry, instructions, component health |

The goal view (proposal, delta specs, design and tasks beside the PBI, with
task checkboxes filling in live) and Settings (repo mapping, learned rules)
arrive with Phases 2 and 3.

### The goal wizard

A conversation with a form filling in beside it, not a form with a chat bolted on.

1. **Source.** Start from an existing PBI, a new idea, or an ad hoc task.
2. **Interview.** This is OpenSpec's explore step: it thinks with you and writes no code. The agent asks what an analyst would ask: the problem, the outcome wanted, who and what is affected, constraints, what success looks like. It reads the candidate repos (read-only session) so its questions are about the real code.
3. **Readiness check.** A goal is ready when it has: a problem statement, a measurable outcome, acceptance criteria that can each be tested, named repos, and no open question marked blocking. The wizard shows what is missing and keeps asking until it is not, or you overrule it.
4. **Size check.** Too big (several independent outcomes) gets a proposal to split into PBIs under a Feature. Too small for a ticket is offered as ad hoc.
5. **Write.** Creates or updates the PBI (title, description, acceptance criteria, area path, tags), creates the OpenSpec change and commits `proposal.md`. You accept, and Design starts.

Ad hoc tasks take the same steps with a shorter interview, and by default
still create a PBI so the work is traceable.

## 7. Telemetry

The runner turns SDK session events and hook calls into OpenTelemetry spans and
sends them to the collector. One trace per session; spans for turns, tool calls
and permission decisions. Every span carries: goal, work item, repo, stage,
model, and the skills (name and version) loaded in the session.

### What is measured

Per stage (the playbook's leading and lagging measures):

| Stage | Leading | Lagging |
|---|---|---|
| Plan | first conversation → accepted proposal | proposals accepted vs. closed; proposal edits after the specs exist |
| Design | proposal commit → specs and design accepted; `validate` failures before the gate | spec or design edits after tasks exist |
| Build | tasks accepted → PR opened; tasks ticked over time; share of first-pass successes | rework cycles; tasks added or rewritten during apply |
| Test | first-pass green rate; verification loops per change; verify findings by severity | |
| Deploy | PR opened → approvals complete; time waiting at each gate | PRs reverted or abandoned |

Factory-wide: tokens and cost per goal, tool failure rate, permission decisions
by rung, time parked in the inbox, egress denials.

Pick one speed number and one quality number as the headline (for example:
median days from ready PBI to merged PR, and reverted PRs over merged PRs), and
record a baseline from the last one to three months of Azure DevOps history
before switching anything on.

### Whether a skill is earning its place

For each skill version, across the sessions that loaded it:

- **Trigger rate**: sessions where it loaded, over sessions where it should have (by stage and repo). Low means the description is wrong.
- **Outcome**: first-pass success, rework cycles, and gate rejections, compared with the previous version and with sessions without it.
- **Cost**: tokens, turns and wall time per session.
- **Friction**: tool failures and permission asks in sessions using it.
- **Findings citing it**: review findings about the policy the skill encodes. This should fall toward zero; if it does not, the skill is not triggering or its text has drifted.

Skill loads are captured exactly by serving skills through the SDK's skill
provider (the runner sees each read) rather than inferred from transcripts.

Session transcripts where you corrected the agent are kept as candidate eval
cases. Rerun the eval set whenever a skill, rule or model changes.

## 8. Skills and instructions

- Repo context: `AGENTS.md` / `.github/copilot-instructions.md` in each source repo, kept under a page: build, test and lint commands, conventions, what the agent gets wrong. A correction made twice goes in here.
- The stage work is done by OpenSpec's generated skills in each source repo (`.github/skills/openspec-*`), pinned to one OpenSpec version across repos and refreshed with `openspec update`. Repo-specific guidance for them goes in `openspec/config.yaml` (`context`, and `rules` per artifact).
- The factory's own skills live in this repo under `skills/` (`goal-interview` for the wizard, `reviewer`) and are versioned by commit. They are mounted into every session, so a change reaches the next session without touching the source repos.
- Skills and MCP servers are also managed on the board (Settings), per repository or for all, and switched on or off without a deploy. They are stored on the control side. A skill becomes a `SKILL.md` in a folder outside the repository, given to the session as a skill directory (`skills.directories` in the Copilot SDK); the chat shows when one is used. An MCP server goes in the session's `mcp.servers`. A remote one (streamable HTTP) is reached only through the broker: the session gets a broker path and calls it with its own session token, and the broker forwards to the server with the server's stored headers, so an API key never enters a pod and the server needs no place on the egress allowlist. The broker forwards to the configured address exactly (a session cannot add a path or a query), only while the session runs, and asks the API for the repository's servers on every request instead of keeping them. A remote server can also use OAuth sign-in: a person signs in from the board in their own browser, the API runs the flow (metadata discovery, client registration where the server allows it, PKCE; `https` only and no redirect followed; the callback's state is taken from the store in one step before the code is traded, so it works once) and keeps and renews the tokens, and the broker is handed only a current access token as an `Authorization` header. A server nobody is signed in to is left out of a session. A local one (a command in the pod) gets no secrets and reaches only allowlisted hosts. Every MCP tool call goes through the permission handler: only configured servers, and of those every tool a session sees.
- The session image carries the pinned `openspec` CLI with its telemetry and update check switched off (`OPENSPEC_TELEMETRY=0`, `OPENSPEC_NO_UPDATE_CHECK=1`).
- Policy that must always hold is a hook or a handler rule, not a skill. Skills are advisory.

## 9. Repository layout

```
bootstrap/        WSL2 setup: systemd, k3s, Sysbox, RuntimeClass, .wslconfig notes
deploy/           kustomize: namespaces, policies, quota, admission, services
apps/web/         the UI
apps/api/         API, state machine, orchestrator
apps/broker/      Azure DevOps and Copilot token handling
apps/runner/      the session image: runner + Copilot runtime
apps/egress/      the gateway and its allowlist
skills/           the factory's own skills (wizard interview, reviewer)
docs/             this design, spikes, decisions
factory.example.yaml
```

One language for the apps (TypeScript) so the UI, API and runner share the event
types. The Copilot SDK also ships for .NET, Python and Go; the runner is the only
piece that would move if another one fits better.

## 10. Phases

**Phase 0: spikes, on the Windows machine.** Each ends in a short note under `docs/spikes/`.

| Spike | Question | If it fails |
|---|---|---|
| S1 | Does Sysbox run under k3s's containerd on the WSL2 kernel? | Plain pods with `hostUsers: false` and no nested Docker, or k3s in a Hyper-V Ubuntu VM |
| S2 | Does the Copilot SDK run headless in a pod with a token, through the gateway? Exact permission request shape, usage events, required hosts | Adjust the handler and telemetry design to what the SDK exposes |
| S3 | PAT scopes (work items, code, packaging read), restore from an Azure Artifacts feed through the feed proxy (including the host its package downloads redirect to, and feeds a nuget.config names by GUID rather than by name), and cross-project links between the tickets project and a source project; confirm branch policies reject a direct push to each listed repo's production branches | Fall back to hyperlinks in comments; add a branch rule in the git proxy for any repo without policies |
| S4 | Does WSL2 reach Copilot and Azure DevOps through the corporate network (proxy, TLS inspection, VPN)? | Gateway chains to the corporate proxy and trusts its CA |
| S6 | Do OpenSpec's Copilot skills load and run headless through the SDK, and does `continue` stop cleanly after one artifact? | Drive each artifact from `openspec instructions` output with the factory's own prompt |
| S5 | Is headless SDK use allowed by the Copilot licence in use and its organization's policy? | Stop and ask before building further |

**Phase 1: walking skeleton.** Bootstrap, the fence, control plane, one ad hoc task end to end: session pod → branch → draft PR. The board shows goals and sessions; the only controls are the loop's own: pause and resume, stop a goal, and the backpressure and stop-trigger limits. PRs are followed to merged or abandoned. An end-to-end test (`e2e/run.sh`) runs the whole chain in k3s in Docker against a fake Azure DevOps, with a scripted agent in place of Copilot and without Sysbox.

**Phase 2: tickets, the wizard and the OpenSpec flow.** Intake polling, repo routing, the wizard with the readiness check, the change state machine on `openspec status`, Plan/Design/Build gates in the UI, write-back to Azure DevOps.

**Phase 3: the handler.** Inbox and learned rules. The decision ladder's tier policy and classifier were dropped with the tiers.

**Phase 4: telemetry.** Collector, stage metrics, skills table, baseline import from Azure DevOps.

**Phase 5: review and evals.** Review session against the delta specs and `REVIEW.md`, archive on approval, eval set from corrected transcripts, classifier out of shadow mode if the numbers support it. The review session itself is built, ahead of Phases 2 to 4 (see "The review session" in section 2): it reviews against the task and the review rule, since there are no delta specs yet.

## 11. Open points

- The Copilot SDK is `@microsoft/copilot-sdk` (2.0.16 at the time of writing; `@github/copilot-sdk` is deprecated in its favour). Its types confirm what the design needs: permission requests carry the full shell command or file path, `assistant.usage` events carry tokens and cost, and `skill.invoked` events report skill use, so skill telemetry does not depend on the experimental skill provider. Still open for S2: whether the runtime allows a program to approve requests under the organization's Copilot policy (`hostAutoApprovalAllowed`). Where it does not, the handler denies and reports it; it does not approve in a person's place.
- Sysbox officially supports CRI-O; the containerd path works on Ubuntu servers, but nothing found covers WSL2.
- The playbook's Test, Deploy and Maintain details above come from a summary of the page, not its full text.
- OpenSpec's GitHub docs call themselves partly out of date and point to openspec.dev, and mention an upgrade to 2.0; the version to pin, what `validate --strict` checks, and how two changes to the same requirement merge are not confirmed. S6 covers these.
- Which existing monitoring system, if any, should receive the OTLP export.

## Sources

- [The AI-native SDLC playbook](https://claude.com/resources/articles/the-ai-native-sdlc-playbook) (Anthropic, 2026-08-21)
- [The path to an AI-native SDLC: where and how to start](https://claude.com/resources/articles/the-path-to-an-ai-native-sdlc-where-and-how-to-start) (Anthropic, 2026-12-17)
- [Copilot SDK repository](https://github.com/github/copilot-sdk) and [Working with hooks](https://docs.github.com/en/copilot/how-tos/copilot-sdk/use-copilot-sdk/working-with-hooks) (GitHub Docs)
- [k3s and Sysbox](https://docs.k3s.io/blog/2025/09/27/k3s-sysbox) (k3s blog)
- [Principles of loop engineering](https://jonathannen.com/principles-of-loop-engineering/) (jonathannen.com, 2026-12-14)
- [OpenSpec](https://github.com/Fission-AI/OpenSpec) README and docs (commands, CLI, concepts, supported tools)
