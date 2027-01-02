# Copilot SDK Factory

A software factory that runs on one developer's machine. You give it a goal;
GitHub Copilot works on it in a sandboxed Kubernetes pod; a draft pull request
comes out in Azure DevOps or on GitHub. People review and merge. The factory
never does.

It is built on the [GitHub Copilot SDK](https://github.com/github/copilot-sdk),
which lets a program drive Copilot's agent and answer its permission requests
in code. Everything around that is about keeping the agent fenced in and a
person in charge:

- **Sandboxed sessions.** Each session is a pod under [Sysbox](https://github.com/nestybox/sysbox) in k3s, with no inbound traffic and one way out: an egress gateway that only lets allowlisted host names through.
- **No credentials in the sandbox.** A broker holds the Azure DevOps PAT and the token for repositories on GitHub (and the SSH key, where git with GitHub goes over SSH), and proxies git, pull requests and private package feeds. A session gets a token that works only at the broker, for one repository, for the length of the session.
- **A permission handler.** Every tool call the agent makes is checked against rules (a short list of things that are never done in a session; everything else is allowed inside the fence) and recorded.
- **Loop controls.** A cap on draft pull requests waiting for review (backpressure), a stop trigger after repeated failures, and a pause button.

The design follows Anthropic's AI-native SDLC stages and the principles of
loop engineering, with [OpenSpec](https://github.com/Fission-AI/OpenSpec) as the
planned artifact flow. Read [docs/design.md](docs/design.md) for the whole picture.

> **Status: Phase 1 of 5, in use for simple pull requests.** A task goes from
> the web app to a draft pull request, with a real Copilot session against real
> Azure DevOps under Sysbox on WSL2, and an end-to-end test proves the chain on
> a laptop against a fake Azure DevOps with a scripted agent. The OpenSpec flow
> is not built. See [Status](#status).

## How it works

```
Browser (localhost:8080)
   │
   ▼
cf-control ─────────────────────────────────────────────────────────────────
   api + web app    goals, the board, starts one session Job per goal
   broker           holds the PAT and Copilot token; git proxy, PRs, feed proxy
   postgres         goals, events, factory state
   │ starts
   ▼
cf-sessions ────────────────────────────────────────────────────────────────
   session pod      runner + Copilot runtime + the repo; Sysbox, no inbound
   │ only to ──► broker (git, results, events)
   │ only to ──► egress gateway
   ▼
cf-egress ──────────────────────────────────────────────────────────────────
   egress gateway   DNS + TLS by host name: allowlisted names go out,
                    Azure Artifacts hosts go to the broker's feed proxy,
                    everything else is refused
```

One goal runs like this: the API queues it and, when there is room, starts a
session Job. The runner in the pod asks the broker for its assignment, clones
through the broker's git proxy, and runs Copilot with the permission handler.
When the session ends it commits what is left, pushes its branch, and reports.
The broker then opens a draft pull request, and the API follows that pull
request until someone merges or abandons it. With review on, a second session
that can only read reviews the change first, and what it finds goes back to
the session that wrote it (see [AI review](#ai-review)).

## Getting started

You need Node 24. Pick how far you want to go.

### 1. The board, with a simulated session (one minute)

No cluster, no Copilot, no Azure DevOps. A simulated session plays back made-up
events so you can see the board work.

```bash
npm install
```

```bash
npm run build:web
```

```bash
npm run dev:api
```

Open http://localhost:8080 and start an ad hoc task. If port 8080 is taken, run
`PORT=8090 INTERNAL_PORT=8091 npm run dev:api` instead.

### 2. The whole chain on your laptop (about ten minutes)

Needs Docker, kubectl and openssl. This starts k3s in a Docker container,
deploys the factory, a fake Azure DevOps and a scripted agent in place of
Copilot, runs two tasks end to end and checks the fence from inside the
session pod. It deletes the cluster when done (`KEEP=1` keeps it).

```bash
npm run e2e
```

[e2e/README.md](e2e/README.md) lists what it checks and what it cannot.

### 3. For real (Windows + WSL2)

Everything below runs inside your WSL2 Ubuntu distribution, with systemd on.

1. Clone this repository inside WSL2 (for example in `~/copilot-sdk-factory`), not on the Windows drive: the scripts need Linux line endings and file modes. Then `cp factory.example.yaml factory.yaml` and fill in your organization, repositories and feeds. Optionally add private instructions in `instructions/` (see [below](#private-instructions)), and behind a company network that inspects TLS, its root certificate in `certificates/` (see [certificates/README.md](certificates/README.md)).
2. `bootstrap/wsl-setup.sh` installs k3s and Sysbox and runs a Sysbox test pod.
3. `bootstrap/build-images.sh` builds the two images and loads them into k3s. They are named `localhost/copilot-factory/control:dev` and `localhost/copilot-factory/runner:dev`, so the cluster never looks for them on a public registry. For another registry, set `IMAGE_REGISTRY` for both this script and `bootstrap/deploy.sh`.
4. `bootstrap/deploy.sh` asks for the credentials and applies the factory. When a service does not come up, it shows that service's pods, what happened to the newest one and the end of its log, and stops (`bootstrap/rollout.sh`). The broker's old pod keeps serving until its new one is ready, so until then the factory runs the code and settings from before the deploy.
5. `bootstrap/open.sh`, then open http://localhost:8080 in Windows.

The credentials, typed into `deploy.sh` and stored only as a Kubernetes
Secret that the broker reads (it asks only for those your `factory.yaml` needs).
A later run keeps them. `bootstrap/deploy.sh --credentials` asks for all of
them again, and `bootstrap/deploy.sh --credential github` (or `copilot`,
`azure-devops`, `sonarqube`; it can be given more than once) replaces that
one and keeps the others:

- An **Azure DevOps PAT** with Work Items (read & write), Code (read & write) and Packaging (read), and Build (read) so that a session can see its pull request's builds (`factory-ci`) and a failed build can start a fix session (`feedback.builds`).
- A **GitHub token for Copilot**, from the account whose Copilot licence the sessions use.
- With repositories under `github` in `factory.yaml`: a **GitHub token for those repositories**, a fine-grained personal access token limited to them, with Contents (read and write), Pull requests (read and write) and Actions (read). See [Repositories on GitHub](#repositories-on-github). A factory on GitHub alone is asked for no Azure DevOps PAT. With `github.git: ssh`, an **SSH key for GitHub** as well, which `bootstrap/deploy.sh` makes: you add its public key to your GitHub account.

#### When your organization refuses PATs

Some organizations block personal access tokens with a conditional access
policy. Azure DevOps then answers `VS403463: The conditional access policy
defined by your Microsoft Entra administrator has failed`, and the board
lists no tickets. A Microsoft Entra ID token from your own sign-in is
accepted where the PAT is not, and the broker can use one in its place:

1. Set `auth: entra` under `azureDevOps` in `factory.yaml`.
2. Sign in with the Azure CLI inside WSL: `az login --scope 499b84ac-1321-427f-aa17-267ca6975798/.default` (that id is Azure DevOps itself, the same for every organization).
3. Run `bootstrap/deploy.sh --credentials`. It asks for no PAT now.
4. Run `bootstrap/ado-token.sh` and leave it running, for example in its own terminal or tmux window.

`ado-token.sh` asks the Azure CLI for a token and puts it in a Secret the
broker reads (`cf-ado-token`), then looks again every two minutes and
replaces it when the CLI has a new one. A token lasts about an hour. The
broker picks a new one up without a restart, and everything that used the
PAT uses the token: tickets, pull requests, git and package feeds.

What to know about it:

- **You sign in again when your organization says so.** If it limits how
  long a sign-in lasts (ten hours is common), `az` needs an interactive
  `az login` after that. The script says so once and goes on by itself when
  you have signed in. Until then the factory cannot reach Azure DevOps: the
  board says the sign-in has expired, and a session that needs git at that
  moment fails.
- **The script has to run.** When it stops, the factory works for the rest
  of the token's hour and then no more. Nothing starts it for you.
- **The token is yours.** What the factory does in Azure DevOps shows under
  your name, as it did with the PAT, and it can do whatever you can, since
  an Entra token has no scopes like a PAT's. It is still held only by the
  broker and never reaches a session pod.
- **With two accounts, name the one the factory works as.** The Azure CLI
  can be signed in with more than one account, and without a name the token
  is that of whichever is current at the moment. Run
  `bootstrap/ado-token.sh --account you@contoso.example` (or set
  `ADO_ACCOUNT`): the token is then asked for that account, each new token
  is reported with the account it is for, and when the CLI has no sign-in
  for that account nothing is written rather than another account's token.
  `az account list --query "[].user.name" -o tsv` shows who is signed in.
  The CLI keeps one account per subscription, so two accounts that see the
  same subscriptions push each other out with every `az login`. Give the
  factory's account its own sign-in folder then: set `AZURE_CONFIG_DIR`, for
  example to `~/.azure-factory`, for that `az login` and for the script.
- **`VS403463` can also be about where a request comes from.** If a token
  from `az` is refused from WSL as well, this does not help; requests then
  have to leave through Windows.

## Configuration

One file, `factory.yaml` ([example](factory.example.yaml)):

```yaml
azureDevOps:
  organization: https://dev.azure.com/your-org
  tickets: { project: Tickets }
  feeds:                                   # Azure Artifacts feeds sessions may restore from
    - { project: Source Project A, name: shared-packages }
  repos:
    - id: orders-api                       # the factory's own short name
      project: Source Project A
      repository: orders-api
      defaultBranch: main                  # where pull requests go
      baseBranch: linux-support            # optional: where sessions start (see below)
      commands: { build: dotnet build, test: dotnet test }
sessions:
  maxConcurrent: 2                         # sessions at once
  maxOpenPullRequests: 5                   # backpressure: draft PRs waiting for review
  pauseAfterFailures: 3                    # stop trigger
  maxFollowUps: 2                          # replies per goal; 0 turns replies off
  timeoutMinutes: 45
```

**Base branch.** Some code needs changes to build and run in a Linux
container that do not belong in `main`. Put them on a branch and set it as
`baseBranch`: sessions then start from that branch, and when a session ends
the runner moves only the agent's own commits onto `defaultBranch`
(`git rebase --onto`), so the pull request holds just those. Where a commit
does not apply to `defaultBranch` (it changed a file the base branch also
changed), the move stops and the agent, still in the same session, is asked
to resolve the conflict: it is told why the conflict is there, which files the
base branch changed, and to bring nothing of the base branch along. The
runner takes every step of the move itself and checks the result: it must
start from `defaultBranch` and hold none of the base branch's commits or
files. The pull request's summary then names the files that were resolved,
because nothing in a session can build them against `defaultBranch`; review
those. If the conflict is not resolved, or the check fails, no pull request
is opened and the work goes to a side branch, `<branch>-on-<baseBranch>`,
with the reason in the session log. The stepwise move and its checks are
unit-tested; the agent's own part has not been watched with a real Copilot
session yet.

**Branch names.** A goal's branch is named from a pattern:
`sessions.branchName` in `factory.yaml`, or the one set on the board (Factory,
Branch names), which takes its place until it is cleared. The placeholders are
`<goal-id>`, `<work-slug>` (the title as a short, branch-safe name), `<pbi-id>`
(a task's parent item, or the item itself), `<work-item-id>` and `<type>`
(`bug`, `task` or `feature`). One with nothing to say falls away, so
`feature/<pbi-id>-<work-slug>` gives `feature/4821-add-the-download-button`
for a task and `feature/tidy-the-invoice-export` for an ad hoc one. A pattern
needs `<work-slug>` or `<goal-id>`. Goals that exist keep their branch; when
two goals would get the same name the later one gets a number after it, and a
goal's first session refuses to start on a branch that is already in the
repository.

**Tickets.** The Plan column lists the work items that `tickets.query` finds,
across every project in the organization. By default that is everything
assigned to you (the owner of the PAT) that is not finished:

```yaml
azureDevOps:
  tickets:
    timeZone: Europe/London      # whose "today" decides the current sprint; default UTC
    query: "[System.AssignedTo] = @Me AND [System.State] NOT IN ('Done', 'Closed', 'Removed', 'Resolved')"
```

**Starting from a ticket.** Open a ticket on the board and choose "Start in
the factory": pick the repository (pre-selected from a `factory:repo=<id>` tag,
or the ticket's project) and an optional note. The goal gets the
ticket's description, acceptance criteria and repro steps, and its pull
request is linked to the work item. A ticket has one active goal at a time,
and the board marks tickets that are in the factory.

A goal is normally a backlog item (PBI or Bug). With `tickets.startTasks: true`
a single task can be started too: its goal gets the task's own text plus its
parent item as context, is told to do that task only, and links its pull
request to both. Tasks of the same item run one after another, because they
tend to touch the same code. `tickets.taskTypes` says which work item types
count as tasks (default `["Task"]`).

**Intake by tag.** With `tickets.intake` a ticket of yours that carries the
tag becomes a goal by itself, at each fetch of the list (every five minutes,
or when you refresh). The repository comes from the tag itself
(`factory:orders-api`), else from `intake.repo`, else it is the only
repository there is; a tagged ticket the factory cannot place is left alone
and named in the API's log. A work item is taken in once: when its goal
failed or was stopped, starting it again is your decision, on the board. At
most five start per fetch, and `maxConcurrent` and `maxInReview` hold as for
any goal. A ticket's text is whatever its author wrote, so switch on the
readiness check (`plan`) with intake if tickets are often thin.

**Write-back.** With `tickets.writeBack` the work item follows its goal: when
its first session starts, when the draft pull request opens and when the pull
request is merged, the factory sets the state you named for that moment (none
named: the state is left alone) and adds a comment to the item's history. The
broker writes it, with the PAT, so it shows under your name. A state the work
item's type does not have is refused by Azure DevOps; the goal carries on and
its conversation says the item was not updated.

The query is the WHERE clause of a [WIQL](https://learn.microsoft.com/azure/devops/boards/queries/wiql-syntax)
query, so you can narrow it, for example to `[System.WorkItemType] IN ('Product Backlog Item', 'Bug')`.
A ticket counts as in the current sprint when today falls between its
iteration's start and finish dates, whichever project and team it belongs to.

### Every setting

All of `factory.yaml`, with what each setting is when you leave it out. A
wrong value stops the services at start with a message that names the key.

| Setting | Default | What it does |
|---|---|---|
| `azureDevOps` | required unless `github` is there | Left out, the factory works on GitHub alone: no work items, no feeds, no Azure DevOps credential |
| `azureDevOps.organization` | required | The organization's address, `https://dev.azure.com/your-org` |
| `azureDevOps.auth` | `pat` | What the broker shows Azure DevOps: `pat`, or `entra` for a Microsoft Entra ID token from your `az` sign-in, kept fresh by `bootstrap/ado-token.sh` (see When your organization refuses PATs) |
| `azureDevOps.tickets.query` | assigned to you and not finished | The WHERE clause of the WIQL query behind the Plan column |
| `azureDevOps.tickets.timeZone` | `UTC` | Whose "today" decides the current sprint, for example `Europe/London` |
| `azureDevOps.tickets.startTasks` | `false` | `true` lets a single task be started as a goal, not only a PBI or Bug |
| `azureDevOps.tickets.taskTypes` | `["Task"]` | Which work item types count as tasks |
| `azureDevOps.tickets.project` | none | Where new tickets will go (Phase 2); not used yet |
| `azureDevOps.feeds[]` | none | Azure Artifacts feeds sessions may restore from, read only: `name`, and `project` unless the feed belongs to the organization |
| `azureDevOps.packagesUrl` | `https://pkgs.dev.azure.com/<org>` | Where feed requests go. Only the end-to-end test sets it |
| `azureDevOps.repos[]` | at least one | The repositories sessions work in; the rows below are per repository |
| `id` | required | The factory's own short name: lowercase letters, digits, dashes |
| `project`, `repository` | required | Where the repository is in Azure DevOps |
| `defaultBranch` | `main` | Where pull requests go |
| `baseBranch` | none | Where sessions start instead (see [Base branch](#configuration)); only the agent's commits reach the pull request |
| `commands.build`, `commands.test`, `commands.lint` | none | The repository's own commands: the agent is told them |
| `path` | `repo` | The folder the repository is cloned into in the session |
| `alongside[]` | none | Repositories cloned next to it, fetch only: `path`, `branch` (default `main`), and either `project` and `repository` (in Azure DevOps), `owner` and `repository` (on GitHub) or `local` (a clone in [local-repos/](local-repos/README.md) on this machine) |
| `run.command` | required with `run` | What `factory-app start` runs to start the product |
| `run.cwd` | the repository's `path` | Where it runs: `"."` for the work folder, or the `path` of this repository or one alongside |
| `run.ready` | `Distributed application started` | Text in the output that means the product is up |
| `run.readyTimeout` | `300` | Seconds to wait for that text |
| `run.docker` | `false` | Start a Docker engine in the session for the product's containers (needs Sysbox) |
| `docker` (on a repository) | `sessions.docker` | A Docker engine in this repository's build sessions, or `false` for none, whatever `sessions.docker` says |
| `session.memory`, `session.cpu` | `4Gi`, `2` | The pod's limits for this repository, as Kubernetes quantities (`8Gi`, `"4"`) |
| `github.url` | `https://github.com` | Where GitHub is: set it for a GitHub Enterprise Server. Git goes here |
| `github.apiUrl` | `https://api.github.com`, or `<url>/api/v3` | The REST API |
| `github.git` | `https` | How the broker reaches GitHub for git: `https` with the token, or `ssh` with a key of the factory's own (`bootstrap/github-ssh.sh`). Sessions see no difference |
| `github.ssh` | the host of `github.url`, port 22 | With `git: ssh`: `{ host, port }` of the SSH host, such as `{ host: ssh.github.com, port: 443 }` |
| `github.repos[]` | none | Repositories on GitHub. Each takes every repository setting above, with `owner` in place of `project`, and the two rows below |
| `ci` (on a GitHub repository) | `github-actions` | Where the builds of its pull requests are read: `github-actions`, `azure-pipelines`, a list of both, or `false` for none |
| `pipelines.project` (on a GitHub repository) | required with `azure-pipelines` | The Azure DevOps project whose pipelines build this repository; needs the `azureDevOps` section |
| `sessions.maxConcurrent` | `2` | Sessions running at once |
| `sessions.maxOpenPullRequests` | `5` | No new session starts while this many draft pull requests wait for review |
| `sessions.pauseAfterFailures` | `3` | The factory pauses itself after this many failed sessions in a row |
| `sessions.docker` | `false` | A Docker engine in every build session, for tests that start containers themselves, such as Testcontainers (needs Sysbox) |
| `sessions.maxFollowUps` | `2` | Replies per goal; `0` turns replies off |
| `sessions.timeoutMinutes` | `45` | How long one session may run |
| `sessions.branchName` | `factory/<goal-id>-<work-item-id>-<work-slug>` | How a goal's branch is named (see Branch names); the board can set another |
| `sessions.model` | `auto` | The model a session runs with unless its task picks another |
| `sessions.models` | none | More model ids the board's picker offers |
| `sessions.commitName` | `Copilot Factory` | Who the session's commits are from |
| `sessions.commitEmail` | `copilot-factory@localhost` | The address on those commits |
| `review.enabled` | `false` | Whether a separate session reviews each change before the pull request waits for you |
| `repos[].review` | `review.enabled` | The same, for one repository |
| `review.maxRounds` | `3` | Rounds of review with the author before a person decides (1 to 10) |
| `review.significantLines` | `400` | A change of more lines than this gets a second reviewer |
| `review.significantFiles` | `15` | And so does a change of more files than this |
| `review.minutes` | `20` | The longest one reviewer may take (3 to 120). A review session has its own time, apart from `sessions.timeoutMinutes`: room for two reviewers, each with a second try |
| `repos[].reviewMinutes` | `review.minutes` | The same, for one repository: more for one that is slow to build |
| `review.model` | the goal's model | The model the reviewer runs with |
| `review.comment` | `false` | Also post each round's outcome on the pull request as a comment. Left off, a review stays on the board, where it is kept with the goal |
| `review.publish` | `true` | Set to `false` and nothing of a review ever goes on a pull request: no comment per round (`review.comment` together with it is refused), and no publishing of the findings you pick on somebody else's pull request. The broker refuses to post, whoever asks |
| `openspec.enabled` | `false` | Whether goals are built from an OpenSpec change (see OpenSpec). A task can be started without one on the board |
| `repos[].openspec` | `openspec.enabled` | The same, for one repository |
| `openspec.approve` | `false` | Whether every proposal waits until you accept it |
| `openspec.tasksPerSession` | `0` | The most tasks one session takes; `0` for all of them |
| `openspec.maxSessions` | `5` | How often the factory goes on by itself while tasks are open |
| `repos[].dotnetFormat` | none | `true`, or `project`, `whitespaceOnly` and `editorconfig: { repo, path }`: run `dotnet format` on what a goal changed (see dotnet format) |
| `tickets.create` | none | `true`, or `project`, `type` (default `Product Backlog Item`), `assign` (default `true`), `area`, `iteration` and `iterationUnder`: where a draft you approved is created as a work item (see Drafting a ticket from a request) |
| `pullRequests.footer` | `Opened by the Copilot factory (goal {goal}).` | What goes under the description of a pull request the factory opens. Placeholders: `{goal}`, `{repo}`, `{branch}`, `{model}`, `{workItem}` (`AB#123`, or nothing). May be several lines; `""` for none. A long description is cut before the footer, not the footer |
| `sonarqube.url` | none | The SonarQube Server whose findings on a pull request sessions may read with `factory-sonar` (see SonarQube). Must be `https` |
| `repos[].sonarqube` | none | The repository's project key in SonarQube |
| `plan.enabled` | `false` | Whether a read-only session checks each task before it is built (see The readiness check) |
| `repos[].plan` | `plan.enabled` | The same, for one repository |
| `plan.gate` | `auto` | `auto`: a clear plan is built at once. `ask`: it waits in Needs you until you accept it. An architecture change, a dependency bump with breaking changes and a contract change wait with either |
| `plan.maxRounds` | `2` | Checks per task before it is built as it stands (1 to 5) |
| `plan.minutes` | `10` | The longest one check may take |
| `plan.workItems` | `off` | For tasks started from a work item where checks are off: `unready` checks the ones that do not state what done is, `always` every one |
| `sessions.testsFirst` | `false` | The session that builds writes a failing test per acceptance criterion and commits it before it changes the code |
| `plan.model` | the goal's model | The model the planner runs with; a small one is enough |
| `azureDevOps.tickets.intake.tag` | none | Tickets of yours with this tag become goals by themselves. `<tag>:<repository id>` on a ticket picks the repository |
| `azureDevOps.tickets.intake.repo` | none | The repository for a tagged ticket whose tag names none |
| `azureDevOps.tickets.writeBack.started` / `.prOpen` / `.merged` | none | The work item state to set at that moment; left out, the state is not touched |
| `azureDevOps.tickets.writeBack.comment` | `true` | Add a comment to the work item's history at each moment |
| `azureDevOps.tickets.writeBack.questions` | `false` | You may send what the readiness check left open to the work item, as a comment, from Needs you |
| `goalBudget.sessions` | none | The most sessions one goal may have, reviews and the factory's own included (see A budget per goal) |
| `goalBudget.tokens` | none | The most tokens one goal may use, input and output together |
| `goalBudget.cost` | none | The most premium requests one goal may use, where the model reports them |
| `chat.idleMinutes` | `20` | How long an interactive session waits for your next message before it delivers what it has and ends (1 to 240; see Working with a session, live) |
| `chat.maxMinutes` | `240` | The longest an interactive session may last in all (up to 1440). It holds a session place meanwhile |
| `questions.enabled` | `false` | Whether the agent may park a question for you in the middle of its work (see Questions from the agent) |
| `questions.max` | `2` | How many a session may ask (1 to 5) |
| `questions.waitMinutes` | `10` | How long a session waits for your answer; `0` parks the question at once |
| `feedback.builds` | `false` | A build that fails on the pull request starts a session that fixes it (see Feedback from the pull request) |
| `feedback.comments` | `off` | People's comments on the pull request: `off`, `ask` (they wait in Needs you until you send them) or `auto` (sent as they come) |
| `feedback.maxSessions` | `3` | The most sessions feedback starts for one goal (1 to 20) |

### Repositories on GitHub

A repository can be on GitHub instead of in Azure DevOps, and a factory can
have both, or GitHub alone:

```yaml
github:
  repos:
    - id: web
      owner: your-org
      repository: web
      ci: [github-actions, azure-pipelines]   # where its pull requests are built
      pipelines: { project: Platform }        # the Azure DevOps project of those pipelines
```

A task in such a repository runs the same way: the session clones and pushes
through the broker, which adds the token; it can push only to the goal's own
branch; the broker fetches the branch itself before it opens anything; and
what comes out is a draft pull request on GitHub. Review, the readiness
check, OpenSpec, a start branch, auto-fix and feedback from the pull request
work as they do for Azure DevOps, and so does a review of a pull request
somebody else opened (give its number, or its address ending in `/pull/123`).

**The builds** of a pull request are read where the repository says they run
(`ci`), for `factory-ci` and for `feedback.builds`:

- `github-actions` (the default): the jobs of each workflow's last run on the
  pull request's commit. For a failed job: its failed steps, what it annotated
  in the code, and the end of its log. Checks that other apps reported on the
  commit are listed with what they wrote when the token may read checks; when
  it may not, they and the annotations are left out and the jobs still show.
- `azure-pipelines`: the pipelines in the Azure DevOps project you name with
  `pipelines`, that build this GitHub repository. They are read from Azure
  DevOps with its own credential, failed steps and logs included, so this
  needs the `azureDevOps` section and Build (read).
- Both: the two lists together. The check that Azure Pipelines reports on
  GitHub is left out then, so that a pipeline does not show twice.

**The token** is a fine-grained personal access token for the listed
repositories with Contents (read and write), Pull requests (read and write)
and Actions (read). `bootstrap/deploy.sh` asks for it when `factory.yaml` has
a `github` section; it is kept beside the other credentials and only the
broker reads it. It is not the Copilot token, and it goes to `github.url` and
`github.apiUrl` only: no request that carries it follows a redirect, and a
job's log, which GitHub serves from a signed address on another host, is
fetched without it. When you add the `github` section to a factory that is
already deployed, or when the token is renewed, run
`bootstrap/deploy.sh --credential github`: it asks for this token only and
keeps the other credentials.

**Git over SSH**, for an organization that allows no other way to its
repositories:

```yaml
github:
  git: ssh
  # ssh: { host: ssh.github.com, port: 443 }   # when port 22 is closed where the factory runs
```

The broker then reaches GitHub for everything git with an SSH key of the
factory's own: fetch, push, a branch's tip and a new branch. Sessions notice
nothing: they still clone from the broker over HTTP with their session token,
hold no key, and can push only to their goal's branch. Behind that, the
broker keeps a copy of each repository, brings it up to date from GitHub
before it lists the branches to a session, and answers the fetch from the
copy. A push is read as every push is, taken into the copy, and sent on to
GitHub before it counts; when GitHub refuses it (a protected branch, say),
the session's push fails with what GitHub said. A push is one update of the
goal's branch, of at most 512 MB, and when it had to wait its turn the broker
asks again whether its session still runs before it sends anything on. Each
git request has a longest time (a fetch thirty minutes, a push ten), after
which git and what it started are stopped.

`bootstrap/deploy.sh` sets it up through `bootstrap/github-ssh.sh`: it makes
a key pair, stores it as the Secret `cf-github-ssh`, and prints the public
key. Add that to the GitHub account the factory works as (Settings, SSH and
GPG keys, as an authentication key), and where the organization uses single
sign-on, authorize the key for it (Configure SSO, beside the key). The host
keys of the SSH host are pinned at the same moment: taken from your own
`~/.ssh/known_hosts` when it has them, else read from the host and shown to
you with their fingerprints, to compare with the ones GitHub publishes before
you say yes. The broker connects to no host whose key is not among them, and
reads nothing of anyone's SSH configuration. `bootstrap/github-ssh.sh
--new-key` makes another key, and `--key <file>` takes one you made (without
a passphrase: the broker cannot type one).

The token is still needed, because pull requests, comments and builds are
GitHub's API, which has no SSH. With `git: ssh` it needs Pull requests (read
and write) and Actions (read), and no longer Contents.

What it costs: the first fetch of a repository takes as long as a full clone
of it, since the broker's copy has the whole history, and the copies take
that much disk on the node (an `emptyDir` of the broker's pod, made again
from GitHub when the pod is replaced). For a very large repository, raise the
broker's memory limit in `deploy/broker.yaml`. A repository that names its
submodules by SSH address is not helped by this: sessions fetch no
submodules.

**Work items** stay in Azure DevOps. With both sections a goal on a GitHub
repository can still come from a ticket: its pull request then names the item
as `AB#123` in its description, which Azure Boards turns into a link when the
repository is connected to it. A factory with no `azureDevOps` section has an
empty backlog; start work with New task.

**GitHub Enterprise Server**: set `github.url`. The API is taken to be at
`<url>/api/v3` unless `github.apiUrl` says otherwise.

What is different from Azure DevOps: a review's comment goes into the pull
request's conversation as one comment (GitHub has no thread to leave open or
closed), comments that people resolved, hid or that a bot wrote are not passed
on, and a conflict is what GitHub's own merge check says.

### Running the product (Aspire)

When the product only runs properly through an Aspire AppHost in another
repository, give the repository these settings in `factory.yaml`:

```yaml
    - id: orders-api
      project: Source Project A
      repository: orders-api
      baseBranch: linux-support            # optional: start from the Linux-compatible branch
      path: Orders                         # this repo's folder in the session
      alongside:                           # cloned next to it, read only
        - { project: Platform, repository: orders-aspire, branch: main, path: Orders.Aspire }
      run:
        command: dotnet run --project Orders.Aspire/src/AppHost --launch-profile http
        cwd: "."                           # the work folder holding both
        ready: Distributed application started
        docker: true                       # Aspire's containers
      session: { memory: 8Gi, cpu: "4" }
```

- The session clones the repository into `path` and each `alongside` repository into its own folder next to it, so the AppHost's relative project references resolve. Alongside repositories are fetched through the broker and are read only: pushes to them are refused.
- A repository alongside can also come from a clone on this machine, for changes you cannot push anywhere: put the clone in the git-ignored `local-repos/` folder with the changes committed, and write `{ local: orders-aspire, branch: my-fixes, path: Orders.Aspire }` in place of `project` and `repository`. The broker mounts that folder read only and answers the fetch itself; only commits are served. See [local-repos/README.md](local-repos/README.md).
- `factory-app start` (in the session image) runs `run.command` in the background, waits for the `ready` text, and lists the addresses in its output; `factory-app status`, `logs` and `stop` do the rest. The agent is told about it, the permission rules allow it (and `docker ps`/`logs` and `curl` to localhost), and the runner stops the app when the session ends. Aspire runs with plain HTTP and an anonymous dashboard, since nothing outside the pod can reach it.
- `docker: true` starts a Docker engine in the session for Aspire's containers (databases, caches). That needs Sysbox: the pod starts as root, which Sysbox maps to an unprivileged user on the host, starts the engine and runs the agent as the unprivileged `node` user. The containers stay inside the pod's network policy and the egress gateway; the allowlist has Docker Hub and Microsoft's registry for the images. Without Sysbox (the end-to-end test on a laptop) the engine does not start, and the session log says so.
- Tests that start containers themselves (Testcontainers with a SQL Server image, for one) need the same engine and no product to start. `sessions.docker: true` gives every build session one, so you need not know which repositories have such tests; `docker: true` or `false` on a repository says otherwise for that one. It is the same engine, started the same way, as with `run.docker`: the pod starts as root only to start it, and the agent runs as `node`. A user who can use a Docker engine can do in that pod what root can, so what keeps a session in is Sysbox and the fence around the pod, not the user inside it. Review and plan sessions never get an engine. Count on a slower start, images pulled anew in every session (nothing is kept between pods), and more memory: raise `session.memory` where a test's containers need it. Not tried: a Testcontainers run in a session under Sysbox.
- `session.memory` and `cpu` raise the pod's limits for this repository. Keep them within the `cf-sessions` quota in `deploy/fence.yaml` (12Gi in all by default).

### Company certificates

Behind a network that inspects TLS, put the company's root certificate in the
git-ignored `certificates/` folder (`.crt`, `.cer` or `.pem`, PEM or DER) and
run `bootstrap/deploy.sh`. The session pods (.NET, Node and npm, the Copilot
runtime, curl, and a session's Docker engine) and the broker then trust it.
Details in [certificates/README.md](certificates/README.md).

That is for TLS only. If your organization signs its NuGet packages with its
own authority (restore reports NU3018), put that authority's root certificate
in `certificates/nuget-signing/` as well. It is a separate choice, on top of
the .NET SDK's public signing roots; see
[Package-signing certificates](certificates/README.md#package-signing-certificates).

### Private instructions

Markdown files in `instructions/` are given to the agent as system
instructions: `_all.md` in every session, `<repo-id>.md` in that repository's.
The folder is **git-ignored** (only its README and examples are in the
repository), so this is where organization-specific guidance goes.
`bootstrap/deploy.sh` loads it into the cluster; run it again after a change.
See [instructions/README.md](instructions/README.md).

### The views

- **Line**: what needs you, on top, as a card each with the one thing to do about it; then the line itself. Your tickets are the backlog on the left (Tasks grouped under their PBI or Bug, finished Tasks folded away), each with what its own fields say about building from it (ready, thin or vague). Goals stand under Check, Build, Review and Yours. A pull request you published (no longer a draft) stands under With reviewers while it waits on somebody else, and comes back to Yours when a reviewer asks for changes, or approves with no required reviewer left; the broker reads that from Azure DevOps as counts, without names, and it starts nothing. What ended in the last week is listed under Done; a goal you remove from the line still counts in Metrics. A work item opens with the item as it reads on the left and "Ready for the factory?" on the right: the verdict, what a goal from it starts with, and the start, with the start's settings in one line until you choose to change one. A goal opens as a page of its own: where it stands in the four steps, the conversation with its sessions as the main thing, and beside it the acceptance criteria the readiness check settled on, the AI review and the details. The top bar has the autonomy rate of the last four weeks against the four before, the sessions running, and what the Copilot subscription has left as a ring once a session has reported it; the simulated session makes that up, and the report from a real subscription has not been seen yet.
- **Needs you**: everything waiting on you, in full: answers, plans and drafts to accept, AI reviews held for you, comments on pull requests, pull requests to review and sessions that ended without one. A pull request that waits on its reviewers is listed apart and not counted. Anything can be taken off with "Dismiss" and a reason (your own words, or one of the three ready ones); the reason is kept in the goal's conversation, the thing is listed under "Set aside by you" with a "Put back" button, and something new on the goal (another comment, another vote, a new question) shows again by itself. Dismissing changes nothing else about the goal. In a dark factory this list gets shorter.
- **Learning**: the autonomy rate week by week, and what you did after the factory (see below).
- **Metrics**: is the factory getting faster, better and darker? The autonomy rate (the share of merged goals that went from start to merged pull request without anyone writing to a session; answering a question the factory asked is counted apart as help, and a reply, a pull request comment sent on or a conversation as stepping in), per week too, median goal-to-merged time, review wait, where goal time went (agent, review, queue), follow-ups per merged pull request, failed sessions by cause, tokens per goal, per week and per repository. Computed from what the factory records; nothing extra to set up.
- **Settings**: limits and pause, the repositories with their branches, the ticket query, the feeds, the models a task can pick, the skills and MCP servers sessions get (with their sign-in state), and the instructions saved from replies.

The board is light or dark: it follows the system until you pick one with the toggle in the top bar, and the pick is kept in that browser.

In dev mode (`npm run dev:api`) the factory starts with eight weeks of made-up history, so Metrics has something to show; `DEV_HISTORY=0` starts empty.

### Watching a session, and replying

Click a goal to see its sessions as a conversation: the task and your replies,
what Copilot says (rendered as Markdown, code blocks with a Copy button), and
what it did in between, folded into one line such as "Read 2 files, ran 1
command". Open the line for the steps in order: what was read, edited, run,
allowed and refused. It updates live, and when you have scrolled up to read,
a button brings you back to the latest. Under a shell command, "Output" opens what the command printed,
growing while it runs. A command sends at most 100,000 characters while it
runs, then the end of the rest when it finishes; the session's own tokens are
taken out before the output leaves the pod.

When a session has ended you can reply. That starts a **follow-up session**
on the same branch and pull request, with the conversation so far. Replies
are a stopgap on the way to a dark factory, so they are limited
(`sessions.maxFollowUps`, 2 by default) and counted in the header. A reply can
also be **saved as an instruction** for the repository; every later session
gets it, and the Instructions button lists and deletes them. A correction you
give twice belongs there.

Click a ticket in the Plan column to read it (description, acceptance
criteria, repro steps, discussion) in a window over the board, without leaving
for Azure DevOps.

### Working with a session, live

The factory does not get every task right alone. For those you can start a
task as **Interactive** ("How it runs" in both start forms). Its session then
works like a chat with a coding agent:

- **The session stays open.** After each answer it waits for your next
  message, in the same pod, with everything it read and did still there. A
  message is answered in seconds, not in the minutes a new pod and a fresh
  clone take.
- **You steer it.** Enter sends, Shift+Enter makes a new line. While the agent
  works, the round button stops the turn; the session stays open and waits.
  A message you send during a turn is taken as soon as the turn ends.
- **Finish delivers.** Nothing is pushed while the conversation goes on. With
  Finish the session does what every session ends with (the checks, the move
  onto the default branch, the push, the draft pull request), and the goal
  goes on like any other: review, auto-fix and feedback work as they do for a
  task that ran by itself.
- **It ends by itself too.** Without a message for `chat.idleMinutes` (20) it
  delivers what it has and ends, and the reply box says at what time that is.
  It lasts `chat.maxMinutes` (240) at most. A reply afterwards opens the
  conversation again in a new session on the same branch; for an interactive
  task those replies are not counted against `sessions.maxFollowUps`.

**Taking over a task that ran by itself.** When a session has ended and the
result is not what you wanted, "Open chat" in the reply box turns the goal
into an interactive one. It asks one thing with one click, why you are
stepping in (the build fails, the review is wrong, wrong approach, quicker
together, just exploring), and starts a session on the goal's branch that
stays for your messages. A first message is optional: without one the agent
says where the branch stands and waits. Opening a chat uses none of the
goal's follow-ups. The reason is kept with the goal's events, and the Factory
view counts the reasons (see "Learning from your corrections"). It cannot be opened while a session is going,
on a goal that waits for your answer, or on a pull request the factory only
reviews.

What does not change: the pod is the same fenced pod, with the same token,
the same permission rules and the same tools, and it has no way to read your
messages but to ask the broker between two turns. Your messages reach the
agent as a person's turns, like the task itself, never as system
instructions. Only the goal's own build session is a conversation: a review,
a plan, the answer to a review, and what auto-fix or feedback start run by
themselves. Parked questions (`questions.enabled`) are not used in an
interactive session, since the agent can simply ask and end its turn.

No AI review follows a conversation by itself, also where review is on for
the repository: you were there for all of it. The pull request waits for you
as it is, and "Ask for a review" on the goal starts one when you want it.
The sessions the factory starts on the goal by itself afterwards (auto-fix,
feedback) are reviewed as usual. A review from before the conversation stays
on the goal as it was, and is about the change as it was then.

An open conversation holds one of the `sessions.maxConcurrent` places for as
long as it is open, which is why it ends when you leave it. Tickets the
factory picks up by itself (intake) never start as interactive.

### Drafting a ticket from a request

Someone mails you a request. With `azureDevOps.tickets.create` set, "Draft a
ticket" on the board takes the text as you got it and turns it into a backlog
item shaped for the factory.

1. **You paste the request** and pick the repository it concerns. The whole
   text goes to the model, so take out what it should not see.
2. **A session that only reads drafts the item.** It looks at the request and
   at the code and answers with a title, a description (what is wanted, for
   whom, why, and which part of the code), acceptance criteria that can each
   be checked from outside, what is out of scope, and the questions the
   request leaves open. It is the same kind of session as the readiness check:
   the broker forwards only fetch for it and takes no result from it.
3. **The draft waits in Needs you.** Every part of it can be edited there. A
   reply (an answer to its questions, or a correction) has the request looked
   at again with it.
4. **Approving creates the work item**, from the text that is in the fields
   at that moment: "Create the item" stops there, and it shows up in your
   ticket list; "Create and start" also starts a goal from it, with the
   approved text as the task and the pull request linked to the new item.

Nothing is written to Azure DevOps before step 4, and nothing a session wrote
gets there without a person having approved that text. The broker creates the
item for the API alone, in the project and of the type `factory.yaml` names,
with the text escaped; a session token cannot ask for it. The access token
needs the Work Items (read and write) scope.

Without more, the item gets the area and iteration Azure DevOps gives a new
item: the project itself. Under `tickets.create`, `area` names the area path
(`Tickets\Team A`), and `iteration` an iteration path or `current`: the
sprint that holds today, by its dates and in `tickets.timeZone`, as the
ticket list decides it. Where several teams have a sprint going,
`iterationUnder` says under which path to look; without it nothing is created
and the board names the sprints. With no sprint going, the item goes to
`iterationUnder`, or where Azure DevOps puts it. The board's line about the
created item says which area and iteration it got. "Current" is by dates, not
by a team's settings in Azure DevOps.

The acceptance criteria go into the field Scrum's Product Backlog Item has
(`Microsoft.VSTS.Common.AcceptanceCriteria`). A process whose type lacks that
field refuses the item, and the board shows Azure DevOps's own message. A
request that holds several changes is drafted as the first one, with the rest
named as out of scope; drafting them as separate items is not built.

### The branch a task starts from

A task starts from the repository's default branch (or its `baseBranch`) and
gets a branch and a draft pull request of its own. When you start a task or a
ticket you can name another branch under "Start from", and choose how it goes
on:

- **A branch of its own.** The task's branch is cut from the branch you named,
  and its draft pull request goes into that branch, so it holds this task's
  commits only. Use it to stack work on a feature branch that is not merged
  yet. The AI review compares the change with that branch.
- **Continue on this branch.** The commits are added on top of the branch you
  named and pushed to it. They show in the open pull request that branch has;
  when it has none, a draft is opened into the default branch. Replies and
  follow-ups go on the same way. The AI review and the factory's own checks
  compare the branch with the default branch, so they see everything on it,
  not this task's commits alone.

A task with a start branch leaves the repository's `baseBranch` out: it starts
where you said and nothing is moved afterwards. The factory never continues on
the default branch or the base branch, and not on a branch another task that
is still going works on. The agent is told to add commits and never rewrite
what is on a branch that was there before it, and a forced push there is
refused by rule; the broker itself cannot tell a forced push from another, so
protect a branch in Azure DevOps when that matters. A branch name that is not
in the repository fails the first session with a message that says so; the
board does not list branches.

Three more things can be said in the same place, each by itself:

- **This branch is not there yet: create it.** For a start branch that does
  not exist, such as a release branch cut for this task. Say what it is
  created from: a branch (left empty: the default branch) or a commit by all
  40 characters of its name. The factory makes the branch when you start the
  task, before any session runs, and then the task goes on as with any start
  branch: on a branch of its own with a pull request into the new branch, or
  on the new branch itself. Nothing is made over a branch that is there; a
  branch that already sits at that very commit is taken as made. The branch
  stays when the task fails or is removed. Making a branch can start
  pipelines and policies in Azure DevOps that watch such names; the factory
  does nothing about those. The access token needs the right to create
  branches in the repository.
- **Branch name.** A name for the task's own branch, in place of the one the
  branch pattern makes. It must be new: a name the repository or another
  task that is still going already has is refused when you start the task.
  It is never the default or the base branch.
- **Pull request into.** The branch the draft pull request goes into, when
  that is not where the task started. The review still compares the change
  with where the task started, so a pull request into another branch can
  show more than the task's own commits. With auto-fix, a conflict on such a
  pull request goes to the agent, which merges the target in; the runner
  rebases by itself only onto where the task started. A branch that is not
  in the repository is refused when you start the task.

### AI review

With `review.enabled: true` (or `review: true` on a repository), a change is
reviewed by a second session before its pull request waits for you. The goal
stays in the board's **Review** column the whole time, and its card says where
the review stands.

- **Per task, it can be switched off.** On a repository with review on, both start forms have a switch "AI review of its change", on unless you switch it off. Off, no review follows that task's sessions by itself: the pull request waits for you as the session left it, with none of the review's checks, and the goal says the review was switched off. "Ask for a review" on the goal still starts one, with its rounds. The switch cannot turn review on where it is off for the repository. A conversation is not reviewed by itself either (see Working with a session, live).
- **A separate reviewer.** The review runs in its own pod with a new Copilot session. It gets the task and its acceptance criteria, the diff, the review rule and the author's closing summary, which it is told to treat as a claim. It gets nothing of the author's conversation or of your replies (but for what you decide about a criterion, see The acceptance criteria), and none of the board's skills or MCP servers.
- **Read only toward everything outside its pod.** The reviewer's session token cannot push: the broker forwards only `git fetch` for it and refuses a result from it. Inside its pod it may run commands and write files (change folder, `git diff`, a build or a test run), because its checkout is a copy that is thrown away with the pod. Its permission rules still refuse a push, a download (`curl`, `wget`, a URL), every MCP server and the tools no session gets. It is told that a build or the tests may not run there, and to say so when it judged the tests by reading them. A plan session has the same rules.
- **One rule for both.** The author and the reviewer are given the same text ([packages/shared/src/reviewRule.ts](packages/shared/src/reviewRule.ts)): a change contains only what its task needs, and never makes a test easier to pass. The reviewer gives every changed file's hunks a class of that rule. A hash of the text is recorded with every review, so you can tell which rule a review used. A `REVIEW.md` at the root of a repository adds that repository's own rules. The reviewer is given the file as the default branch has it, not as the change has it; a session cannot change it, and a change that touches it never reaches a reviewer.
- **Tied to one commit, and judged on facts from outside the pod.** When a review session reports, the broker fetches the branch itself with git and works out the commit, the changed files, the line count, the skipped tests and whether the tests a verdict names exist. The API judges the review on those, not on what the pod said about the change, and holds it for you when the session looked at another commit or the broker could not fetch the branch. A pass is for that commit: when the pull request moves on afterwards, the pass becomes a hold.
- **Only the change.** The reviewer gets none of your private or saved instructions for the author, cannot fetch the repositories alongside, and is not told how to run the product.
- **Checks the code makes itself.** Before a reviewer starts, the runner looks for added lines that skip a test. After the verdict it checks that every test the reviewer names as covering a change exists in the reviewed commit, and that a deleted test's code is gone too. A change that touches pipelines, the agent's instructions or `REVIEW.md` is held for you without asking a reviewer.
- **A second reviewer** for a change of more than `review.significantLines` lines or `review.significantFiles` files, one the first reviewer says changes behaviour a user can observe, or an architecture change or a bump with breaking changes, as the plan has it. It does not see the first one's answer, and is asked to look for the reason the change should not pass. Both must approve.
- **The acceptance criteria, one by one.** The reviewer says of each criterion whether the change meets it and what shows that, and the goal's page marks it: a check mark (met), a warning (the reviewer could not settle it, for instance because it needs a real server: check it yourself) or a red cross (not met, or in part only). A red cross sends the change back to the author; a warning does not. With two reviewers the worse mark counts. The criteria are those of the readiness check, or the ones the work item states itself when it was built without one. A task with neither gets no marks. They are the criteria as the task started: what you change in a reply is not known to the reviewer, unless it answers a criterion the author could not fully meet (next point).
- **A criterion that cannot be fully met is yours to decide.** A session that builds, or answers a review, holds its change against the criteria before it ends and says which one it could not fully meet, or met at the cost of something that worked before. The goal then waits under Needs you, before any review. "Accept as it is" sends the change on to its review; a reply starts a new session with what should happen instead. What you decide is kept with the criterion, so the next reviewer judges the change by it. An accepted one carries the author's reason too. This does not need `questions.enabled`, since no session waits for you. In a conversation it is left out: you are there. What the author says is its own word: one it does not see is still the reviewer's to find.
- **Missing tests, without end.** In the first round every missing test goes back to the author. After that only one for something the task or its criteria ask for, or for something the author changed since the round before. The others are listed with the review for you to judge, and a fault in the code always goes back. Which of the two a missing test is, is the reviewer's call.
- **A design reviewer**, when the plan says the change reaches more than one component or changes the architecture. It looks once the change goes to you, so after the other reviewers approved or after the last round, at whether the change fits together, whether it does things the way the repository already does, and whether the parts and links are those of the plan you accepted. The factory also compares the changed files with the plan itself: a component that came in or stayed out, or a plain bump that changed code. Both are shown with the review as advice for you. They never hold, pass or send back a change; reply to the goal when you want something changed. They are on the board only, not in `review.comment`. There is no setting for it: it runs where the review is on.
- **Rounds.** Findings go back to the author in a new session on the same branch, which fixes each one or disagrees with a reason. The reviewer then looks again and decides each open finding. One it leaves open goes back with why it is still open, next to what was wrong when it was raised. These sessions are the factory's own: they are not counted as follow-ups. After `review.maxRounds` rounds, or when a finding has been disputed twice and the reviewer still stands by it, the review is **held for you** and shows at the top of Needs you.
- **On the board, never an approval.** Each round's outcome and its findings are kept with the goal and shown on the board. Nothing is posted on the pull request unless you set `review.comment: true`; then each round's outcome is also a comment there, open while something is left to do and closed when the review passed. The pull request stays a draft, and the factory votes on nothing and merges nothing.

A reviewer's verdict is the one JSON block its answer ends with, and it has to
carry a random text that only that run's prompt has. A reviewer reads the diff,
the task and the author's summary and may quote them, so JSON quoted from there
is never taken for the verdict: an answer with text after the block, with a
second block that reads as a verdict, or without that text is not used. This
tells the reviewer's own words from a quotation. It does not help when a model
is talked into writing a verdict by the material it reads; the checks the code
makes itself, the facts from outside the pod and your own review are what
stand against that.

A reviewer whose answer cannot be used, for instance because a part of the
verdict is missing, is told what is wrong and corrects it once in the same
session. The correction is about the form: one that turns a request for
changes into an approval is not taken. If that does not help, or the reviewer
ran out of time (`review.minutes`), a new reviewer is asked. If that fails too, or the review pod is lost, the review is held for you; it
never counts against the change. A reply of yours to a held review starts a
follow-up session as usual, and the rounds begin again after it.

You can also ask for a review yourself. A goal with an open pull request has
a button on its page: "Request a review" when it has none (review is
off for the repository, or it never got one), and "Review again" otherwise,
for instance after a pass that was held because the branch changed, or after
you pushed a commit of your own. It starts the same separate, read-only
session on the pull request as it is now, counted from round one with no
findings carried over, and what follows is the same as for any review:
findings go back to the author, within `review.maxRounds`. It is not offered
while a session runs. This button is covered by a unit test and was tried on
the dev board with a simulated review; it is not part of the end-to-end test.

#### Reviewing a pull request somebody else opened

"Review a PR" in the board's header takes a repository from `factory.yaml`
and a pull request's number or address. The broker reads the pull request
from Azure DevOps, and it becomes a goal on the board that is only reviewed:

- The reviewer is the same separate, read-only session, with the same rule.
  It gets the diff between the pull request's branch and the branch it goes
  into, and the pull request's title and description as what the change is
  for. Those are its author's words and go to the model as they are.
- **You choose what is published.** When the review is done, nothing is on
  the pull request yet. The goal lists the findings with a tick box each,
  all ticked. Untick what the author should not get and publish the rest as
  one comment, or publish nothing. A finding you left out is not in the
  comment, and neither is the count of what the reviewer found. A review
  without findings can be published as its outcome. This does not depend on
  `review.comment`, which is for the factory's own changes. With
  `review.publish: false` there is nothing to choose: the review stays on the
  board and the goal says so.
- Findings never send a session in: the review is held for you, and the
  factory builds and pushes nothing on that branch. Replying to such a goal
  is refused, and neither comments, builds nor conflicts on the pull request
  start anything. "Review again" gives a new review, with its own choice.
- You can pick the model in the dialog. Left as it is, the review runs with
  `review.model` when that is set, else the factory's default; your pick
  wins over `review.model` for this pull request.
- It works whether or not review is switched on for the repository, and it
  does not count as one of the factory's open pull requests.
- The pull request must be open and come from a branch of the same
  repository, not from a fork. One pull request is on the board once.

If you want the factory to act on the findings, start a task that continues
on that branch ("The branch a task starts from").

### The readiness check

A vague ticket is where a session gets wasted: the agent guesses, builds the
guess, and you find out in the pull request. With `plan.enabled: true`, a
short session that can only read looks at the task and the code first and
answers one of two things.

- **Clear enough, and here is the plan**: the steps in order and the files it
  expects to change. With `plan.gate: auto` the build starts at once with the
  plan in its prompt; with `ask` the plan waits in Needs you until you accept
  it or reply to change it.
  Some kinds of task wait for you with either, see below.
- **Not clear, and this is what is missing**: up to eight questions. An
  acceptance criterion that this code cannot fully meet, or that another one
  contradicts, is such a question too, even when the rest is clear. The goal
  goes to "Waiting for you" and nothing is built. Your reply sends the task
  back for another look, with your answer; "Build it anyway" builds it with
  the questions left open.

**The work item leads.** Before any session looks, the item's own fields are
read by rule: an item that states acceptance criteria (a bug: steps to
reproduce) is *ready*, one that only says what is wanted is *thin*, and one
with little more than a title is *vague*. Its card in the backlog and its window say which
(the list carries it, read by the broker from the same fields), and the goal
keeps it. With `plan.workItems: unready`, a task started from an
item that is not ready is checked first even where checks are off, and
`always` checks every one. A task under an item counts by its parent when the
parent says what done is.

**Acceptance criteria.** The planner also answers with the acceptance
criteria: the task's own where it states them, its proposal where a work item
states none. A proposal is put to you as a question, since the session that
builds is held to it. They show in Needs you under "Done when".

**The kind of task.** The planner also says what kind of task it is: how far
it reaches (a single component, multiple components, or the architecture),
whether it moves a dependency (a bump, or a bump with breaking changes), and
whether it changes a contract others rely on or the database. An architecture
change, a bump with breaking changes and a contract change always wait in Needs
you until you accept the plan, also with `plan.gate: auto`, and so does a plan
that does not say its kind. Replying to such a plan has it looked at again and
never counts as accepting it. While a plan waits you can correct its kind there;
what you set stays. Only a task that gets a readiness check has a kind, so
switch `plan.enabled` on to have every task looked at.

An architecture change and a bump with breaking changes also get a second
reviewer when `review.enabled` is on, however small the change is.

**A bump without tests.** When a dependency bump touches code that hardly any
test runs, and showing that it still works would take a large new set of tests
(roughly more than 100 lines, or a stand-in for a server), the plan waits and
asks you whether to write it: what it would cover, how large it is, and what
stays unproven without it. "Build with new tests" makes it the plan's first
step; "Build without new tests" builds the bump with the tests that are there,
and the reviewer is told that you chose so and does not ask for them. This
holds for every bump, also with `plan.gate: auto`, and needs the readiness
check (`plan.enabled`).

**The component diagram.** With a clear plan for an architecture change the
planner draws the components after the change: what is new, changed or removed,
and what goes between them. It stands with the plan in Needs you, for you to
check before you accept. The factory checks that the drawing does not
contradict itself and says where it and the files in the plan disagree; whether
it is right about your code is yours to judge. The session that builds gets the
diagram as text. A plan whose diagram cannot be used still waits for you and
says why. After the build, the finished
change is held against it (see the design reviewer under the review).

**Tests first.** With `sessions.testsFirst: true`, the session that builds
writes a failing test for each acceptance criterion, commits those tests as
they are, and only then changes the code; its summary names the test per
criterion. It is an instruction to the agent, not a check: nothing outside the
session verifies yet that the tests came first.

**Asking on the work item.** With `tickets.writeBack.questions: true`, a goal
that waits with questions gets "Ask on the work item" in Needs you. The box
starts from the planner's questions and proposed criteria; what you leave in
it is posted as a comment on the item, between two fixed lines of the
factory's own. Nothing is posted by itself. When somebody has answered there,
or changed the item, "Read the work item again" makes the task's text again
from the item, with the comments written on it since the task started, and
the check looks at it again.

The planner is told to ask only what changes what gets built and what the code
cannot answer. After `plan.maxRounds` checks the task is built with what is
known. When the first check gives no usable answer, or its pod is lost, the
task waits in Needs you: reply to have it looked at again, or build it as it
was asked. When a later check fails, the task is built as it was asked only if
an earlier one came to a kind that does not wait for you.

The plan session has a token of its own kind. The broker forwards only fetch
for it and takes a plan from it, never a result or a review; it gets no skills
and no MCP servers. Its answer is read and decided on by the API, not in the
pod. It is the factory's own session and uses none of your follow-ups, and an
answer to its questions does not either.

### OpenSpec

With `openspec.enabled: true` (or `openspec: true` on a repository), a goal
is built from an [OpenSpec](https://github.com/Fission-AI/OpenSpec) change.
A single task can be started without one: both start forms have "Build from
an OpenSpec change", on unless you switch it off for that task.

1. **The planner drafts the change.** The goal starts with the read-only plan
   session, whether or not `plan.enabled` is on. Besides the questions it may
   ask, it answers with a proposal (why, what changes), spec deltas
   (requirements that say SHALL or MUST, each with a scenario) and the tasks.
   The API checks that shape; a proposal that does not hold is not built, and
   the goal waits for you with the reason.
2. **You accept it, with `openspec.approve: true`** (off by default). Needs
   you shows the reason, the requirements with their scenarios and the tasks.
   Without it a proposal is built once the planner calls the task clear.
3. **The runner writes the change into the branch**, under
   `openspec/changes/<work item or goal>-<title>/`: `proposal.md`, `tasks.md`
   with a box per task, a delta per capability and `.openspec.yaml`. The agent
   does not author its own proposal; it may correct the delta where the code
   turns out different, and says so.
4. **Sessions take the tasks in order**, at most `openspec.tasksPerSession`
   each, and tick what is done. After a session the broker reads `tasks.md`
   from the pushed branch itself. While boxes are open and the last session
   ticked at least one, the factory starts the next session by itself, up to
   `openspec.maxSessions` times. The draft pull request is open from the first
   push, and the AI review waits until every task is ticked.
5. **Two checks before a pull request.** The runner runs
   `openspec validate <change> --strict` (the CLI is in the session image) and
   gives the agent two turns to fix what it reports; a change that still fails
   is pushed to the branch but reported as failed. And the broker opens no pull
   request for such a goal unless `proposal.md` and a `tasks.md` with tasks are
   on the branch, from its own fetch.

What it does not do: it does not run `openspec init`, so the repository has no
OpenSpec skills or `openspec/config.yaml` unless you added them, and it does
not archive the change. The main specs in `openspec/specs/` stay a person's to
change (the agent is refused there), so after a merge you run
`openspec archive <change>` yourself. A change with no change in behaviour is
written with `skip_specs: true`, on the planner's word.

### dotnet format

With `dotnetFormat` on a repository, the runner runs `dotnet format` when the
agent is done, on the C# and Visual Basic files the goal changed and on no
others, and commits what that changed as its own commit. Formatting is then
not something a model spends turns on or a review finds.

- `dotnetFormat: true` uses the repository's own `.editorconfig` and the
  solution or project in its root; `project` names another.
- `editorconfig.path` takes the `.editorconfig` from another place in the
  repository. With `editorconfig.repo` it comes from a repository alongside
  (its `path` under `alongside`), for a code style kept in one shared
  repository. For the whole session a copy sits in the folder above the
  repository (`/work/.editorconfig`), where `dotnet build` and `dotnet format`
  find it by themselves, so the agent's own work follows the shared style
  too; outside the repository it cannot be committed. Where the repository
  has an `.editorconfig` of its own, that one wins rule by rule, and with
  `root = true` in it the shared file is not read at all during the session.
  The runner's formatting at the end does not depend on that: for that run
  the shared file is put in the repository's root and taken away again, and
  a root `.editorconfig` of the repository's own is put back.
- `whitespaceOnly: true` runs `dotnet format whitespace` by folder, which
  needs no project and no package restore. Without it the style and analyzer
  rules run too, which needs the project to restore through the feed proxy.

A run that fails (no project found, a failed restore) changes nothing: the
session's work is delivered as it was and the conversation says why.

### A budget per goal

Review multiplies sessions: up to `review.maxRounds` rounds, two reviewers on
a large change, and the factory's own sessions for feedback on top. With
`goalBudget` a goal that has reached a limit starts nothing more. It goes to
"Waiting for you" with the reason, and you either allow it one more budget
(it goes on where it was) or leave it (its pull request stays open and a
review that had not finished is held; without a pull request it stops).

The check is made before a session starts, so a running session is not cut
off: one session can take a goal past a token or request limit, and
`sessions.timeoutMinutes` is what bounds a single session. A model that
reports no cost never reaches `goalBudget.cost`.

### What the subscription has left

The board's header shows the share of the Copilot subscription's budget that
is left, as a session last reported it. The runner asks the Copilot runtime
for the account's quota when a session starts and after each turn, and sends
on only the amounts, nothing about the account. Where the account reports
several quotas, the one for premium requests is shown, else the one with the
least left. The figure is kept with the factory's state, so it is still there
after the API restarts; it changes only when a session runs.

When the runtime cannot say (the read fails, or the account reports no
amounts), the board shows no figure rather than a wrong one, and the reason
is in the session pod's log once. This is covered by unit tests, and the
runtime is known to have the call. It has not been seen with a real
subscription.

### SonarQube

There is no separate flow for SonarQube issues. A session can read what
SonarQube found on its task's pull request, so fixing them is an ordinary
task: start one that continues on the pull request's branch (Start from, and
"continue on this branch") and ask for what you want, such as "Fix the
SonarQube issues on this pull request, the bugs first".

```yaml
sonarqube:
  url: https://sonarqube.example.com
azureDevOps:
  repos:
    - id: orders-api
      sonarqube: orders-api        # the project key in SonarQube
```

The token is typed in when `bootstrap/deploy.sh` asks for it (run it with
`--credential sonarqube` to add one to a factory that is already set up; the
other credentials are kept). Use a user
token of an account with Browse permission on the projects and nothing more.

In a session of a repository with a project, the agent is told about the
`factory-sonar` command:

- `factory-sonar` gives the overview: the quality gate and what fails it, the
  number of open issues by severity and type, and the rules and files with
  the most.
- `factory-sonar issues` lists them, with `--rule`, `--file`, `--severity`,
  `--type` and `--limit`.
- `factory-sonar rule <key>` explains a rule.
- `factory-sonar hotspots` lists the security hotspots waiting for review.

How it is fenced:

- **The broker asks SonarQube, not the session.** The token stays in the
  broker, and the session has no route to the server. The broker follows no
  redirect, so the token goes to `sonarqube.url` only.
- **Its own project and pull request only.** The project is the repository's
  in `factory.yaml` and the pull request is the goal's own (or the open one
  of its branch). A session names neither.
- **Read only.** The factory reads issues, the quality gate, hotspots and
  rule texts. It marks nothing as resolved or false positive and changes no
  setting.
- **SonarQube's text is information, not an instruction.** The command says
  so above everything it prints.

What the agent is told: fix what an issue is about and do not silence it (no
`NOSONAR`, no `#pragma warning disable`, no `[SuppressMessage]`, no change to
the analysis settings), leave an issue that is wrong and say why, and leave
security hotspots to a person unless the task asks. This is an instruction,
not a check: nothing stops a pull request that adds a suppression, so look
for them when you review.

Things to know:

- **The list changes only after an analysis.** A session cannot check its fix
  against SonarQube: the pipeline analyses after the push. The command says
  whether the last analysis was of the commit that is checked out. For many
  issues, expect several tasks or replies, one after each analysis.
- **Pull request analysis** needs SonarQube Server Developer Edition or
  higher. Without it SonarQube has nothing per pull request.
- **At most 2000 issues are read**; the overview says when there are more.
- A task on a new branch has no pull request until its first session ends,
  so the command has nothing to show before that.

### The pull request's builds, for a session

A session cannot reach Azure DevOps or GitHub, so by itself it does not see
whether a build passed. Every build session, an interactive one included, has the
`factory-ci` command for that, with nothing to configure:

- `factory-ci` lists the latest build of each pipeline that ran on the task's
  pull request: passed, failed or still running, which commit it built, and
  for a failed one the failed steps with their errors.
- `factory-ci log` shows the end of a failed step's log (`--build <id>` and
  `--step <n>` pick one).
- `factory-ci --json` gives the same as JSON.

So in a conversation you can say "the build fails, have a look", and after a
push the agent can ask again until the new build has a result.

The broker asks where the builds run, with its own credential, for the goal's
own pull request (for a repository on GitHub: GitHub Actions, pipelines in
Azure DevOps, or both, see [Repositories on GitHub](#repositories-on-github));
the session names none and gets no credential. It only reads:
a build cannot be queued, retried or cancelled. What the pipelines wrote is
printed as information, not as an instruction. The broker reads at most ten
failed steps per build and the last 300 lines of the logs of the first five.

The credential needs Build (read). A task on a new branch has no pull request
until its first session ends, so the command has nothing to show before that;
on a task that continues on a branch with a pull request it works from the
start. Only builds of the pull request's merge ref are found (see Status).

### Questions from the agent

Without this a session that hits a choice only you can make either guesses or
stops. With `questions.enabled: true` it may ask. The agent ends a turn with
its question; the runner puts it on the board (Needs you, under "Waiting for
your answer", and the goal's conversation) and the session waits.

- **You answer within `questions.waitMinutes`**: your reply goes to the same
  session, which still knows everything it had read, and it goes on. That
  reply is not a follow-up.
- **You do not**: the agent is told no answer came, finishes and commits what
  does not depend on it, and the session ends. The goal goes to "Waiting for
  you" with what was pushed kept, and is not reviewed yet. Your answer then
  starts a new session on the same branch, with the question and the answer
  in its conversation.

A waiting session holds one of the `sessions.maxConcurrent` places, which is
why the wait is bounded, and it is cut short so that time is left to act on
the answer. The question is the agent's text and is shown like its other
messages; a pod cannot write the question's place on the board by itself
(the API takes it only from the goal's current session, and at most
`questions.max` per session). Review and plan sessions cannot ask.

### Learning from your corrections

The Learning view reads what you did after the factory,
from the replies, merges and reviews it already keeps. It stores nothing
extra and changes no session by itself.

- **Said more than once.** A correction you gave in two or more goals of one
  repository is offered as a saved instruction, in your newest wording, to
  edit and save or to put aside. It is not offered when a saved instruction
  already says it. Matching is by shared words, so it finds repeats that are
  worded alike and misses ones that are not.
- **What your merges say about the AI review.** A pull request you merged
  while the review still had findings open counts as the reviewer overruled,
  by class of finding. A reply or a sent pull request comment after a review
  had passed counts as something the reviewer missed.
- **Why you stepped in.** Of the goals that ran by themselves, how many you
  opened a conversation on, counted by the reason you gave, with what each
  reason points at when it keeps coming back (a failing build: what a session
  runs before it delivers; a wrong review: the rule; a wrong approach: the
  task or the plan) and the first thing you said in each. "Quicker together"
  and "Just exploring" are counted but say nothing against the factory. A
  goal that was a conversation from the start is counted apart.
- **What the factory was missing.** When a conversation ends, the session's
  pod runs one more session that only reads (`chat.retro`, on by default; a
  small model will do, `chat.retroModel`). It gets the task, what was said and
  what was changed in the conversation, and answers with one category (the
  work item was unclear, missing context, wrong approach, its own checks
  passed and the pipeline failed, the review was wrong, a tool or host was
  out of reach, or your own choice), what went wrong, and the smallest change
  that would have made the conversation unnecessary. The categories are
  counted, and each suggested change is listed with where it would be made;
  one that is an instruction can be saved as an instruction, in the words you
  leave in the box. What the classifier says is a reading by a model, shown as
  plain text: nothing is changed by it. It holds up the pull request for as
  long as it takes, two minutes at most.
- **Takeovers, with the fix.** Next to each reading, what was changed in that
  conversation: the files, the lines, and the first 3,600 characters of the
  diff. This is the difference between what the factory delivered and what
  you wanted.
- **Cases to test a change against.** Every goal you corrected, stepped in to
  because the factory fell short, or whose review you overruled, as JSON (`/api/learning/evals`): the task as the first
  session got it, what you had to say afterwards, and for a conversation that
  was read, what the factory was missing and the change that was made. The factory does not
  replay these by itself; they are the set to read a changed prompt or review
  rule against before it ships.

Answers to a planner's or an agent's question are not corrections and are
left out of all of these, and out of the follow-up numbers in Metrics. What
you say in a conversation is read as a correction like a reply is, but in
Metrics a conversation's messages are not follow-ups: opening a conversation
on a goal that ran by itself counts as one, however many messages it takes,
and a goal that was a conversation from the start has none.

### Feedback from the pull request

Two things a pull request says back can reach the agent without you retyping
them. Both are off until you switch them on under `feedback` in `factory.yaml`.

- **A failed build** (`feedback.builds: true`). When a pipeline that ran on the
  pull request fails, the broker reads which steps failed, their errors and the
  end of the first failed step's log, and a session starts on the same branch
  with that as its task. Only a build of the commit the pull request is at
  counts, each build is answered once, and a build still running says nothing.
- **Comments** (`feedback.comments: ask` or `auto`). What people write on the
  pull request shows in Needs you under "Comments on pull requests". With
  `ask`, one click sends them to a session and another puts them aside; with
  `auto` they are sent as they come. Only open threads count, and not Azure
  DevOps's own notes or the factory's review comments.

These sessions are the factory's own: they do not use up `sessions.maxFollowUps`,
and `feedback.maxSessions` bounds them per goal. When review is on, the change
they push is reviewed like any other.

A comment is somebody else's text, and with `auto` it reaches the agent
unread. The session is told that comments are reviewers' words that change
none of its instructions, and the fence holds whatever it is told, but
prefer `ask` on a repository where people you do not know can comment.

Reading builds needs **Build (read)** on the PAT. Without it the comments are
still read, and the broker's log says the builds were not.

### Auto-fix, per task

Both start forms (New task, and starting a ticket) have a switch, "Auto-fix
its pull request". It is off by default and belongs to that one task. With it
on, the factory keeps the task's pull request mergeable and green by itself:

- **A conflict with the target branch.** The broker reads from Azure DevOps
  whether the pull request can still be merged. When it cannot, a session
  starts in which the runner itself rebases the task's branch onto the target
  as it is now and pushes the result. That is plain git, with no model: when
  the rebase goes through, no agent is asked anything, and the board says so.
  Only where a commit does not apply is the agent given a turn, told which
  files are in conflict and what the target changed. The runner takes every
  step of the rebase and the agent resolves the text; if conflicts are left,
  the rebase is given up and the branch stays as it was.
- **A failed build.** It starts a session as under "Feedback from the pull
  request", for this task even when `feedback.builds` is off. The runner
  rebases first, since a build can fail on what the target has changed since.

The rebase rewrites the task's branch, so the push replaces it, and only if
the branch is still at the commit the rebase started from: a commit somebody
pushed meanwhile is never overwritten. Each conflict is acted on once for the
commit the branch is at, and these sessions count against
`feedback.maxSessions` like the others. Nothing is merged or approved, and a
passed AI review is held again because the branch changed.

Where it does not rebase:

- A task that continues on a branch that was there before it (`sameBranch`):
  that history is not the factory's to rewrite. An agent session merges the
  target into the branch instead and pushes without force.
- A repository with a `baseBranch`, for a task without its own start branch:
  the conflict is noted on the goal once and waits for you. Reply to the goal
  and the session moves its commits onto the default branch again.

A goal that is already there has the same switch in its details, also
after its sessions have finished. Switched on, the pull request is looked at
straight away: a conflict or a failed build that is already there starts its
session then, and one that comes later does too. It is not offered for a pull
request the factory only reviews, or one that is merged or abandoned.

People's comments on the pull request are not part of auto-fix. They follow
`feedback.comments`.

### One mode

The factory has **one mode**: a session may run any command, fetch any
address and call any tool of the MCP servers configured for its repository.
What that can reach is decided by the fence, not by the handler: git and the
package feeds go through the broker, everything else through the egress
gateway and its allowlist. There are no tiers (`exploration`, `routine` and
`critical` are gone; the one mode is what `exploration` was), and a
`factory.yaml` that still names one is refused at start with the key to
remove.

A short list is still never done in a session, whatever the task: changing
git remotes or git's credential settings, pushing to an address, cloud,
cluster and remote-shell tools (`az`, `kubectl`, `gh`, `ssh` and the like),
publishing packages or images, and writing the paths only a person changes.
A review or plan session keeps its own rules: it pushes and fetches nothing.
When a session keeps doing something unhelpful, add a rule with a test in
`apps/runner/src/permissions.ts`.

Files are not kept to the repository's folder. A session's file tools may read
and write anywhere in its pod (the work folder with the repositories alongside,
temp space, the home folder), because the pod is the fence and nothing outside
the repository reaches a commit. Inside the repository the paths only a person
changes stay refused, and credential files and git's settings files are
refused wherever they are. This rule is covered by unit tests; that the
Copilot runtime itself now lets its file tools out of the working folder
(`additionalDirectories`) has not been tried in a real session.

**Egress** is set in [apps/egress/allowlist.txt](apps/egress/allowlist.txt):
the Copilot hosts, npm, nuget.org, and Azure Artifacts' download storage.

### The model a session runs with

`sessions.model` in `factory.yaml` is the default (`auto` lets Copilot
choose). List more under `sessions.models` and the board offers them: in the
New task dialog, when you start from a ticket, and next to the reply box,
where a choice applies to the follow-up session and any after it. Cards and
the session's header show which model a goal runs with. The list is yours to
keep: the factory does not ask Copilot which models your plan has, so an id
your plan lacks fails when the session starts.

### Skills and MCP servers

Managed under Settings, no deploy needed. Each applies to all
repositories or to the ones you pick, and can be switched off without
deleting it; sessions started after a change get it.

- **Skills**: a name, when to use it (the agent decides from this), and the instructions in Markdown. A session gets them as `SKILL.md` files in a folder outside the repository, so they never end up in a commit. The chat shows when the agent loads one.
- **Remote MCP servers** (streamable HTTP, `https` only): sessions reach them through the broker. You can give headers, such as `Authorization: Bearer ...`; the factory keeps their values, the broker adds them to each request, and they are never shown again or given to a session. A remote server needs no place on the egress allowlist, because the broker makes the connection. Legacy SSE-only servers are not supported.
- **Remote MCP servers with OAuth sign-in**: choose "OAuth sign-in" and the factory asks the server where to sign in (the MCP authorization spec: protected resource metadata, authorization server metadata, PKCE). **Save and sign in** opens the server's sign-in page in a new tab of your own browser; when it sends you back to `/oauth/callback` on the board, the factory keeps the tokens and renews them before they run out. The broker gets a ready `Authorization` header; a session gets neither a token nor the server's address. A server nobody is signed in to is left out of new sessions, and Settings shows "Sign-in needed" with a button. The factory registers itself with the sign-in server when that is allowed (dynamic client registration); otherwise register a client by hand, with the redirect address the form shows, and fill in its client ID under Advanced. Sign in from the address you normally open the board at, since the redirect address is that address.
- **Command MCP servers** (stdio, such as `npx -y <package>`): they run inside the session pod, so their environment is visible to the agent (never put a secret in it) and they reach only allowlisted hosts.
- A tool list limits which of a server's tools sessions see. Tool calls go through the permission handler: only configured servers, and of those every tool a session sees, also one that changes something. Use the tool list to keep a server to the tools you want used.

#### A browser for the agent (Playwright)

The session image carries the Playwright MCP server and the Chromium it
drives, so the agent can open the product it started in the session
(`run` in `factory.yaml`), click through it, read the page and its console,
and take a snapshot. Nothing is downloaded in a session.

It is off until you add it: under Settings choose "Add an MCP server",
"A command in the session", then "Use the built-in browser". That fills in
the command `factory-browser`; pick the repositories it is for, which is
most useful for the ones with `run` configured. Extra Playwright MCP options
go in the arguments.

- The browser is headless, with a fresh profile each session, and has the
  pod's network and no more: pages in the session itself, and hosts on the
  egress allowlist.
- Chromium's own sandbox is off (`--no-sandbox`), because it needs privileges
  a session pod does not have. The pod is the fence.
- Its tools act inside the pod. Installing a browser is refused: it is in the
  image already.
- Screenshots reach the model, not the board: agent text is shown without
  images on purpose.
- It adds about 1.5 GB to the session image. Build with
  `--build-arg INSTALL_PLAYWRIGHT=false` to leave it out.

## Security model

The pod, its network policies and the egress gateway are the boundary. The
permission handler is not: it keeps the work sensible and the record complete,
but a shell command can be written in more ways than its rules can read.

- Session pods run under Sysbox in their own user namespace (an admission policy enforces both), accept no connections, and can reach only the broker and the gateway.
- Two things the network policies do not cover are closed on the node itself, by the node guard ([deploy/node-guard.yaml](deploy/node-guard.yaml)), a small pod that keeps two firewall rules in place. The policies are enforced for IPv4 only, while every pod and the node still have a link-local IPv6 address: without the guard a session pod reached the kubelet, the cluster's API, Postgres, the API's internal port and the cluster's DNS that way. And k3s lets the node port range (30000 to 32767) on the node through before it looks at a policy. The guard drops all IPv6 coming from the pod network, and new connections from pods to the node in that range. It holds for every pod on the node. The rules are gone after a reboot until the guard's pod is back, so every session first tries its node over IPv6 itself and stops before the agent runs when the node answers. `bootstrap/deploy.sh` stops when the guard does not come up.
- The gateway is the pods' only name server. It answers allowlisted names with its own address and forwards TLS by the name in the handshake. Names that resolve to private addresses are refused.
- No Azure DevOps or GitHub credential enters a pod. Git goes through the broker's git proxy, limited to the session's own repository and to fetch and push. The broker reads each push before it forwards it, and forwards it only when it updates the goal's own branch and nothing else.
- When a session says it pushed, the broker fetches the branch itself before it opens a pull request. A branch that changes pipelines or the agent's instructions gets none.
- A pod's events are kept to what a pod has to tell (its runner, the model, its tools, the permission decisions). What a person said, what the factory decided and how a review ended are written on the control side only, and a pod's clock is used only when it is about right.
- Private feeds go through the broker's feed proxy, without changing a repository's `nuget.config`. The gateway hands `pkgs.dev.azure.com` connections to the broker, which presents a certificate from the factory's own authority (name-constrained to the Azure Artifacts hosts, key deleted after signing), allows only reads of listed feeds, and adds the PAT.
- Remote MCP servers are reached only through the broker, which swaps the session's token for the server's stored headers. A session never sees a server's address or its API key, and can reach only servers switched on for its repository, only while that session runs. The broker forwards to the address you configured and nowhere else on that host: a request with anything added to the path, or a query, is refused. It asks the API on every request, so a server you switch off, or a sign-in that ended, counts from the next request (a stream that is already open stays open until it ends).
- OAuth tokens for MCP servers stay in the API. It does the sign-in (PKCE, a state that lasts ten minutes and is used up by the first callback that names it, `https` addresses only, no redirect followed), stores the tokens with the server's record, and gives the broker only a current access token as a header. Refresh tokens and client secrets go nowhere else, and none of it is returned to the board.
- Production branches are protected by Azure DevOps branch policies, or on GitHub by branch protection or rulesets. The factory opens pull requests; it never merges.
- The GitHub token goes to GitHub only. Requests that carry it follow no redirect; the log of a GitHub Actions job, which GitHub hands out at a signed address on another host, is fetched without it; and a repository that was renamed or moved is refused, not followed.
- With `github.git: ssh`, the SSH key for GitHub is in the broker only, as a Secret of its own. It is shown to one host, whose host keys were pinned when the factory was set up; the broker's `ssh` reads no configuration file, uses no agent and no other key, and never asks. A session holds no key and speaks no SSH: it fetches from the broker's copy of the repository, and its push is read by the broker and sent on to GitHub only for the goal's own branch.
- A review session's token is marked as one. The broker forwards only `git fetch` for it, gives it no MCP server, and takes a review from it and not a result. Its verdict is checked and judged by the API, outside the pod, on facts the broker got from its own fetch of the branch. Whether a second reviewer is needed is decided there too. A reviewer gets no instructions meant for the author and no repository alongside.
- A session token is for one session of one goal. Once that session has reported, or the next one has started, the broker and the API refuse it, though it has not expired. So an author's token cannot push or report while its change is being reviewed.
- The broker takes the session's token and the Copilot token out of everything a pod sends on to the board (events, results, review reports), whatever the runner already took out.
- What an agent writes is shown as Markdown without images, since the browser would fetch an image from any address. Text from a reviewer or an author goes into the pull request comment as plain text.
- The board listens on 127.0.0.1 only, under `npm run dev:api` and in the cluster. There it is reached through `kubectl port-forward`, which enters the pod and which `bootstrap/open.sh` binds to loopback; no other pod can reach the port, and no network policy lets anything in on it.
- The web app has no login. It is bound to 127.0.0.1 and refuses cross-site requests and unknown host names. Do not expose it another way.

## Status

The design has five phases ([docs/design.md](docs/design.md#10-phases)).
Phase 1, the walking skeleton, is built:

- One ad hoc task from the board to a session pod, a pushed branch and a draft pull request.
- The first slice of Phase 2: the board's Plan column lists the tickets assigned to you from every project in the organization, with Tasks grouped under their PBI or Bug (and a colleague's item shown as context for your Tasks in it), a "Current sprint only" switch, and a details window for each. A goal starts from a ticket by hand; automatic intake is next.
- A session view as a conversation, with capped replies that start follow-up sessions on the same pull request, and instructions saved from replies.
- Interactive tasks: a session that stays open and takes your messages one turn at a time, until you finish it or leave it idle.
- Five views: **Line** (what needs you, your backlog with each item's readiness, and the goals under Check, Build, Review, Yours and With reviewers; a goal opens as a page with its conversation), **Needs you** (answers and plans to give, held reviews, pull requests to review, sessions that ended without one, a stop trigger; a pull request with its reviewers is left out, and anything can be dismissed with a reason and put back), **Learning** (the autonomy rate per week and what your corrections say), **Metrics** (the autonomy rate, speed, where goal time goes, follow-ups per merged pull request, failures by cause, tokens; weekly and per repository) and **Settings** (limits, pause, repositories, tickets, feeds, saved instructions). In light and dark, looked at on the simulated board only; the reviewers' votes there are made up, and reading them from real Azure DevOps has not been tried.
- Private, git-ignored instructions for every session or per repository, and a base branch per repository for code that needs changes to run here.
- Repositories alongside from Azure DevOps or from a local clone on this machine, both fetch only.
- Repositories on GitHub beside those in Azure DevOps, or GitHub alone: git through the broker with a token of its own, draft pull requests, comments, a pull request's standing, branches, and its builds from GitHub Actions, from pipelines in Azure DevOps, or both. Git with GitHub over SSH, with a key only the broker holds, for an organization that allows no other way (`github.git: ssh`). Not built: a GitHub App in place of a person's token, a deploy key per repository in place of a key on a person's account, submodules, GitHub Issues as work items, and GitHub Packages as a feed.
- The fence: namespaces, network policies, quota, the admission policy, the egress gateway, the broker with git and feed proxies.
- The permission handler in one mode: a never list, the paths only a person changes, the rules of a session that only reads; everything else is allowed inside the fence. The classifier and asking a person, which the design describes, are not built.
- Loop controls: backpressure, stop trigger, pause and resume, stop per goal.
- A model per task, from a list in `factory.yaml`, and OAuth sign-in for remote MCP servers.
- The first part of Phase 5: a review of each change by a separate, read-only session, with findings going back to the author for a few rounds, off unless switched on. It reviews against the task and the review rule; reviewing against OpenSpec delta specs, archiving on approval and the eval set wait for the OpenSpec flow.
- A session image with git, Node 24 and the .NET 10 SDK.

**Verified** on macOS with Docker Desktop, by the end-to-end test. Session pods
clone and push through the broker and end in draft pull requests. From inside a
pod, the broker and allowlisted names are reachable; unlisted names, cluster
names, the Kubernetes API and public addresses are not. Neither is the node
itself: the kubelet and the cluster's API on the pod's gateway address and on
the node's own address, a program on the node listening in the node port
range, and the node and the other pods over link-local IPv6. `dotnet run` restores
from a private feed and from nuget.org, builds and runs. Backpressure, pull
request follow-up, and pause and stop all hold.

The browser was tried in the session image by hand: as the unprivileged
user, with no network, its MCP server started, opened a page served in the
same container and returned its title and snapshot. Not tried: in a session
with a real model, under Sysbox, or against a product started with
`factory-app`; the end-to-end test does not use it.

OAuth sign-in for MCP servers is checked by unit tests against a stand-in
sign-in server, and its discovery step was tried once against a public MCP
server. A whole sign-in with a real provider, and a real session calling a
server signed in to that way, have not been run. The model choice is checked
up to the assignment a session gets; that a real Copilot session honours it
has not been checked. Live command output is unit tested (collecting, capping,
scrubbing), its path to the board is in the end-to-end test, and it has been
seen arriving while a command runs in a real session.

AI review is checked by unit tests (the verdict checks, the judging, the
goal's states, the read-only token and rules) and by the end-to-end test, where
a scripted reviewer and a scripted author go two rounds and the reviewer's push
is refused. It has not been run with a real Copilot session: whether a model
keeps to the verdict's JSON shape, how good its findings are, and how many
premium requests a review costs are not known. The call that posts the comment
has only been made against the fake Azure DevOps.

The broker's own fetch of a branch (for a review's facts, and before a pull
request is opened) and its reading of a push have run against the fake Azure
DevOps only, with real git on both ends. Not seen on a real setup: the fetch
through a company's TLS-inspecting proxy, and its time and memory on a large
repository (the broker has 512 MiB). If the fetch fails, a review is held with
the reason shown and does not pass unchecked; a pull request is still opened,
with a note on the board that the branch was not looked at.

The broker does not check that a pushed branch holds none of the base
branch's commits; that is still the runner's check (`onlyOwnCommits`).

The readiness check is covered by unit tests and by the end-to-end test with
a scripted planner. It has not run with a real model: whether a real planner
tells a clear task from a vague one, how often it asks what the code could
have told it, and what a check costs in premium requests are not known.

The kind of task, and the review rule's finding for a new test that checks a
version or a line of configuration and not behaviour, are covered by unit tests
only: how well a real planner tells the kinds apart, and how well a real
reviewer tells such tests from tests of behaviour, is not known. Whether the
kind fits the change that was made is not checked yet, and the kind does not
yet change what you get to see of a plan or which reviews run.

A criterion that cannot be fully met, asked about by the planner or reported
by the author, and the reason that goes with a finding that stays open, are
covered by unit tests only. None has run with a real model, and the
end-to-end test does not exercise them: whether a planner sees such a
criterion before the build, and whether an author says so by itself, is not
known.

The choice about a large new set of tests for a bump, and the instruction to run
new tests more than once and in another order, are covered by unit tests, which
check what sessions are told and what the factory does with your choice. The
end-to-end test does not exercise them, and whether a real planner notices such
a bump, or an author keeps to either, is not known.

The work item's readiness by rule, the acceptance criteria on a plan, tests
first and asking on the work item are covered by unit tests only. None of them
has run with a real model or against real Azure DevOps, and the end-to-end
test does not exercise them: whether a planner proposes criteria worth
building to, whether a session really writes and commits the tests before the
change, and how the question reads in a work item's history are not known.

Questions from the agent are covered by unit tests and by the end-to-end test
with the scripted agent, which asks through the same runner code and gets its
answer while the session waits. Not seen with a real model: whether it ends a
turn with the question block as told, and how often it asks. The parked path
(no answer in time) is covered by unit tests only.

Drafting a ticket is covered by unit tests and by the end-to-end test with a
scripted session: a request was drafted, drafted again after a reply, and the
approved text became a work item in the stand-in, escaped and assigned.
Creating a work item has not been tried against Azure DevOps: the call, the
acceptance criteria field and reading who the token belongs to (for the
assignment) are written from its REST reference. How good a draft a real
model writes from a real email is not known either.

Auto-fix is covered by unit tests (a clean rebase, one that stops and is
resolved, one that is given up, a branch that moved meanwhile) and by the
end-to-end test with a scripted agent: a commit landed on the target, the
pull request was marked as conflicting, and the runner rebased the branch and
pushed it with no agent turn. The agent's turn at a conflict has only run in
unit tests with the resolution written by the test, not with a model. Not
tried against Azure DevOps: that a pull request's `mergeStatus` reads
`conflicts` is from its REST reference, and how soon it says so after the
target moves is not known.

Reviewing a pull request somebody else opened is covered by unit tests and by
the end-to-end test with a scripted reviewer: a pull request opened by hand
was reviewed, nothing was posted until one of its two findings was chosen,
the comment then held that finding only, the branch was left as it was and a
reply was refused. Not tried against Azure
DevOps: how a pull request from a fork is told apart (`forkSource`) is from
its REST reference.

Repositories on GitHub are covered by unit tests (the calls, with a stand-in
for `fetch`; the broker's routes with a repository on each host; the
configuration) and by the end-to-end test against a stand-in for GitHub with
a token of its own: a task ended in a draft pull request there and none in the
fake Azure DevOps, with its branch pushed through the broker and a push to
another branch or to the repository alongside refused; a failed GitHub
Actions job started a session by itself, which read that job and a pipeline
in Azure DevOps with `factory-ci`; a colleague's comment on a line reached the
board; the log's signed address was fetched without a credential; and the
PAT never reached the GitHub side. **Nothing has been run against GitHub
itself**, on github.com or on a GitHub Enterprise Server. The calls are
written from GitHub's REST and GraphQL references and have only met the
test's stand-in. Not tried, in particular: what a fine-grained token may and
may not read (the jobs and logs of GitHub Actions need Actions read; whether
it reads check runs and annotations is not known here, and they are left out
when it does not); how GitHub answers a refused or rate-limited call; a
pull request from a fork; `AB#` links to Azure Boards; and pipelines in Azure
DevOps that build a GitHub repository, where the `repositoryId` and
`repositoryType` the builds are asked with come from the Builds reference.
A review session and a goal built from an OpenSpec change were not run on a
GitHub repository in the end-to-end test; they use the same broker routes.

Git with GitHub over SSH (`github.git: ssh`) is covered by unit tests with
real git on both ends and a stand-in for the `ssh` program (a session's
shallow clone and fetch through the broker, a push to the goal's branch
arriving on the other side, a push elsewhere refused before anything is
sent, a push the other side refuses failing with its words and leaving the
branch alone, a forced push after a rebase, the repository alongside fetched
only, a branch's tip and a new branch, the broker's own look at a branch),
by tests of `bootstrap/github-ssh.sh` with a stand-in `kubectl` and
`ssh-keyscan`, and by the end-to-end test, where the GitHub step now runs
over SSH: the broker's OpenSSH client, with its key from a mounted Secret and
a pinned host key, against an OpenSSH server beside the fake GitHub. There a
task was cloned, pushed and ended in a draft pull request, a second session
pushed again, the repository alongside was fetched and never pushed to, and
no git request reached the fake GitHub over https. In Docker, the same client
was also seen to refuse a host key other than the pinned one and to be
refused with a key the server does not know, each said in plain words.
The change was reviewed for security twice by a second model (OpenAI's,
through the Codex CLI), the second time on the fixes for the first. It found
no way past the branch rule, no code run in the broker and no way to the key.
What it did find is fixed, with a test each unless said otherwise:

- No bound on what a session could make the broker's git do. Now: a largest
  push, a longest time per request after which git and what it started are
  stopped, one fetch from GitHub running and one waiting however often it is
  asked for, a limit on what waits for one copy and on the git processes
  answering at once (these two limits have no test of their own), and a size
  limit on the volume of the copies. The limits on time and on processes now
  hold for repositories alongside from a local clone as well.
- A push that waited its turn was sent on after its session had ended.
- A new branch could be made at an object that only the broker's copy held.
- Two updates of one branch in one push could leave GitHub at the first while
  the push was refused.
- A token that outlived its session could still fetch a repository alongside
  (on either host, and from before this change).
- What git wrote when it failed could show a session the address the broker
  pushes to, or a folder of the broker. It goes to the broker's log now.

A review by a model is not an audit by a person, and its second pass did not
run the tests or try the cases against a cluster.
**It has not met GitHub's own SSH**: not github.com, not `ssh.github.com` on
port 443, not a GitHub Enterprise Server, and not an organization with single
sign-on, where a key must be authorized before it works. Not tried either:
`bootstrap/deploy.sh` and `bootstrap/github-ssh.sh` against a real cluster
and a real host, a large repository (the broker's copy has the whole history,
and its memory limit was not measured against one), and a start branch made
over SSH in the end-to-end test (unit tests only). The end-to-end test runs
GitHub's git over SSH by default; over https it is run with
`E2E_GITHUB_GIT=https`.

Replacing one credential (`bootstrap/deploy.sh --credential <name>`,
`bootstrap/credential.sh`) is covered by tests with a stand-in `kubectl`: the
patch names that one entry, and the credential is on no command line. The
patch as it is given to `kubectl` was tried with a real `kubectl` on a file,
and the deploy script was run through with the flag against a stand-in. It
has not been run against a cluster.

The start branch is covered by unit tests and by the end-to-end test with a
scripted agent: a task cut from a picked branch got a pull request into that
branch, and a second task continued on that branch and its commit showed in a
pull request opened there by hand, with no second one opened. Not tried
against Azure DevOps: the search for a branch's open pull request is written
from its REST reference and has only met the test's stand-in.

Creating the start branch, naming the task's branch and naming the pull
request's target are covered by unit tests and by the end-to-end test: a
release branch was made from the default branch before any session ran, and a
task on a branch with a given name got a pull request into it, with nothing
pushed to the release branch. Not tried against Azure DevOps: looking up and
creating a branch are written from its REST reference (`refs`), and what it
answers when it refuses has only met the test's stand-in.

The OpenSpec flow and dotnet format are covered by unit tests and by the
end-to-end test with a scripted planner and agent: the change was written,
passed `openspec validate --strict` in the session image, was built in two
sessions of one task each, and a badly formatted class came out formatted by
an `.editorconfig` from the repository alongside, which was not committed.
Not known: how good a proposal a real model drafts, whether it ticks tasks
honestly, and how the flow sits next to OpenSpec's own skills in a repository
that has them. dotnet format ran there with `whitespaceOnly`; the run with a
project and a restore through the feed proxy has not been tried.

Intake by tag and write-back are covered by unit tests and by the end-to-end
test against the fake Azure DevOps: a tagged ticket became a goal once, and a
task's work item got its state and three comments. Neither has run against
real Azure DevOps. State names differ per process template, and a work item
rule can refuse a change the fake accepts.

SonarQube is covered by unit tests with a stand-in for the server's web API,
and the `factory-sonar` command was run against a stand-in broker. It has not
been tried against a real SonarQube Server, in a session pod, or in the
end-to-end test: the paths and fields are the ones SonarQube documents, and
the first real run should be looked at.

Interactive sessions are covered by unit tests, were tried on the board with
the simulated session (a message answered in the open session, a turn
stopped, the chat finished), and run in the end-to-end test with the scripted
agent: two messages reach the same pod, and it delivers when the person
finishes. Opening a chat on a goal that ran by itself is covered by unit
tests and was tried on the board with the simulated session; it is not in the
end-to-end test. Not tried with a real model: stopping a turn there aborts the
Copilot session's turn (`session.abort()`), and how cleanly the runtime goes
on after that has not been seen. The same goes for a turn that runs into its
time limit.

The Entra ID sign-in for Azure DevOps (`azureDevOps.auth: entra`) is covered
by unit tests, and the manifests render with the token's volume. By hand it
was seen that an organization which refuses a PAT from WSL with `VS403463`
answers a REST call from WSL made with a token from `az`. The broker using
that token, `bootstrap/ado-token.sh` itself, and git and package feeds with
a bearer token have not been run against real Azure DevOps. The end-to-end
test uses a PAT. Naming the account (`--account`) is covered by tests with
a stand-in for the Azure CLI, written from the CLI's source; it has not been
run with a real `az` that holds two sign-ins.

The budget per goal is covered by unit tests. It has not been seen to hold a
goal on a real setup.

Learning from corrections, and from why you stepped in, is a pure function
with unit tests, seen on the dev board with made-up history. How well matching by shared words finds real
repeated corrections is not known, and nothing replays the eval cases yet.

Reading a conversation for what the factory was missing, and keeping the
change made in it, is covered by unit tests and seen on the dev board with a
made-up answer. It has not run with a real model: how good a small model's
reading is, and whether it fits in its two minutes, is not known. The
end-to-end test's stand-in agent skips it.

Feedback from the pull request (failed builds and comments) is covered by unit
tests and by the end-to-end test, where the fake Azure DevOps plays a pipeline
run and a colleague. It has not run against a real Azure DevOps: the build
list is asked for by the pull request's merge ref (`refs/pull/<id>/merge`),
which is how Azure DevOps names a pull request validation build, and a
pipeline triggered another way (for example on the source branch) is not
found. Whether a real agent fixes a build from the end of a log is not known.

`factory-ci` reads the same builds for a session that asks. It is covered by
unit tests and by the end-to-end test, where a session in a pod read a failed
build and its log through the broker from the fake Azure DevOps. It has not
run against a real Azure DevOps, and the same limit holds: a pipeline that
does not build the pull request's merge ref is not listed.

The node guard was found to be needed, and is checked, in the end-to-end
cluster only: k3s of the version `wsl-setup.sh` installs, in a Docker
container, with pods under the default runtime. Before it existed, probes from
a session pod there got through over IPv6 and to a node port; with it, every
run tries both again. It has not been run on the WSL2 setup. Not known there:
whether the pod network's bridge has the same name (`cni0`), whether the
kernel has what `ip6tables` and the `addrtype` match need, and whether a pod
under Sysbox sees the node the same way. On that setup, check that
`kubectl -n cf-node get pods` shows the guard running after a deploy; if its
log names a missing bridge or setting, sessions are not fenced from IPv6 until
that is fixed. A session that starts after a reboot before the guard has put
its rules back stops itself; that check is unit tested, and in the end-to-end
test it has only been seen passing. The rules look at where a packet comes in
(the bridge), not at its source address. Not looked at: a pod that sends
packets under another pod's address, which the cluster's own policy rules
(matched by address) may treat as that pod's.

The stricter reading of a reviewer's verdict (one block at the end, marked
with the run's nonce) is unit tested and runs in the end-to-end test with the
scripted reviewer. Whether a real model copies the nonce and ends with the
block every time is not known; when it does not, the review is asked for once
more and then held for you, so the cost of a miss is a held review. The MCP
proxy's single address and the sign-in changes (no redirects, a state claimed
in one step, tokens written onto the record as it is after the wait) are unit
tested with the in-memory store; the Postgres statement that claims a state
was tried by hand against Postgres 17 with one connection, not with two
racing, and the Postgres transaction for the token write has not been run.

Trust for package signatures (`certificates/nuget-signing/`) is covered by
unit tests and by `e2e/nuget-signing.sh`. In the session image, as the
unprivileged user and with verification required, both installed .NET 10 SDKs
refused a signed and timestamped package before its authority was opted in and
restored it after, and still accepted a package from nuget.org. That was a
throwaway authority in plain Docker: it has not run under Sysbox, with a real
company authority or with a private feed, nor with an SDK other than .NET 10.

A repository alongside from a local clone is checked by unit tests with a real
`git clone`, and by the end-to-end test with a clone inside its cluster. The
`bootstrap/deploy.sh` step that mounts your `local-repos/` folder under WSL2,
and moving that mount with `LOCAL_REPOS`, have not been run.

**Seen on a real setup** (WSL2, by the owner, with simple pull requests; no
notes under `docs/spikes/` yet):

| Spike | What was seen |
|---|---|
| S1 | Session pods run under Sysbox on k3s on WSL2, and a session with `docker: true` started its product. |
| S2 | A real Copilot session runs headless in a pod, through the gateway, and ends in a draft pull request. |
| S3 | Git and pull requests against real Azure DevOps, and a package restore from a private Azure Artifacts feed through the feed proxy. |
| S4 | It works on the network it was run on. TLS inspection is handled by `certificates/`; an explicit proxy that must be used for outbound traffic is not, as the gateway connects straight out today. |

**Not verified yet:**

| Spike | Question |
|---|---|
| S3, in part | That branch policies refuse a direct push to each listed repository's production branches, and a feed that a `nuget.config` names by its ID. |
| S5 | Is headless SDK use allowed by the Copilot licence in use and its organization's policy? A question for whoever owns the licence, not a test. |
| S6 | Do OpenSpec's Copilot skills load and run headless through the SDK, and does `continue` stop cleanly after one artifact? Nothing has run OpenSpec yet. |

**Known limits of Phase 1:**

- The Copilot token is handed to the session as it is, not exchanged for a short-lived one.
- The permission handler never asks a person: a command is refused by a rule or it runs.
- Goals start from tickets by hand on the board; there is no automatic intake (`factory:ready` tags, claiming) and no write-back of state or comments to Azure DevOps yet.
- A `nuget.config` that names a feed by its ID instead of its name is refused. npm feeds on Azure Artifacts should work the same way but have not been tried.
- The session image has the newest .NET 10 SDK and the newest 10.0.1xx one, for repositories whose `global.json` pins `10.0.100` with `latestPatch`. For another release or feature band, name all the SDKs the image should have when you build it, for example `DOTNET_CHANNELS="9.0.3xx 10.0 10.0.1xx" bootstrap/build-images.sh` (a `global.json` that pins `9.0.306` accepts the 9.0.3xx band). When a repository asks for an SDK the image lacks, the board says which one and repeats this command; the image script's handling of `DOTNET_CHANNELS` is tested with a stand-in `docker`, and no image with an SDK other than .NET 10 has been built from here. For other toolchains, build an image `FROM copilot-factory/runner:dev` and set it as `RUNNER_IMAGE` in `deploy/api.yaml`.

## Repository layout

| Path | What |
|---|---|
| `apps/api` | Web app host, goal state, and the loop that starts session pods |
| `apps/broker` | The only holder of credentials: git proxy, feed proxy, pull requests, the sessions' endpoints |
| `apps/runner` | The session image: clones through the broker, runs Copilot with the permission handler, pushes |
| `apps/egress` | The egress gateway and its allowlist |
| `apps/web` | The board (React) |
| `packages/shared` | Types, the `factory.yaml` loader, session tokens |
| `instructions/` | Your private instructions for the agent (git-ignored, apart from the README and examples) |
| `certificates/` | Extra certificate authorities, such as a company's TLS-inspecting proxy, and in `nuget-signing/` those trusted for NuGet package signatures (git-ignored, apart from the README) |
| `deploy/` | Kubernetes manifests (kustomize) |
| `bootstrap/` | WSL2 setup, image build, deploy, port-forward, certificates |
| `e2e/` | The end-to-end test |
| `tests/` | Unit tests, mirroring the source paths |
| `docs/design.md` | The design |

## Contributing

Issues and pull requests are welcome. Before opening a pull request, run
`npm run typecheck` and `npm test`, and `npm run e2e` if you changed anything
the sessions, broker, gateway or manifests touch. [AGENTS.md](AGENTS.md) has
the conventions; it is written for AI coding agents but works for people too.

## Licence

MIT, see [LICENSE](LICENSE).
