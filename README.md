# Copilot SDK Factory

A software factory that runs on one developer's machine. You give it a goal;
GitHub Copilot works on it in a sandboxed Kubernetes pod; a draft pull request
comes out in Azure DevOps. People review and merge. The factory never does.

It is built on the [GitHub Copilot SDK](https://github.com/github/copilot-sdk),
which lets a program drive Copilot's agent and answer its permission requests
in code. Everything around that is about keeping the agent fenced in and a
person in charge:

- **Sandboxed sessions.** Each session is a pod under [Sysbox](https://github.com/nestybox/sysbox) in k3s, with no inbound traffic and one way out: an egress gateway that only lets allowlisted host names through.
- **No credentials in the sandbox.** A broker holds the Azure DevOps PAT and proxies git, pull requests and private package feeds. A session gets a token that works only at the broker, for one repository, for the length of the session.
- **A permission handler.** Every tool call the agent makes is checked against rules (never, always, or depending on the goal's risk tier) and recorded.
- **Loop controls.** A cap on draft pull requests waiting for review (backpressure), a stop trigger after repeated failures, and a pause button.

The design follows Anthropic's AI-native SDLC stages and the principles of
loop engineering, with [OpenSpec](https://github.com/Fission-AI/OpenSpec) as the
planned artifact flow. Read [docs/design.md](docs/design.md) for the whole picture.

> **Status: Phase 1 of 5, not yet run against real services.** One ad hoc task
> goes from the web app to a draft pull request, and an end-to-end test proves
> the chain on a laptop against a fake Azure DevOps with a scripted agent. A real
> Copilot session, real Azure DevOps and Sysbox on WSL2 are the open spikes. See
> [Status](#status).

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
request until someone merges or abandons it.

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
3. `bootstrap/build-images.sh` builds the two images and loads them into k3s.
4. `bootstrap/deploy.sh` asks for the two credentials and applies the factory.
5. `bootstrap/open.sh`, then open http://localhost:8080 in Windows.

The two credentials, typed into `deploy.sh` and stored only as a Kubernetes
Secret that the broker reads:

- An **Azure DevOps PAT** with Work Items (read & write), Code (read & write) and Packaging (read).
- A **GitHub token for Copilot**, from the account whose Copilot licence the sessions use.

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
      tier: { default: routine, critical: ["**/Auth/**"] }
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
or the ticket's project), the tier and an optional note. The goal gets the
ticket's description, acceptance criteria and repro steps, and its pull
request is linked to the work item. A ticket has one active goal at a time,
and the board marks tickets that are in the factory.

A goal is normally a backlog item (PBI or Bug). With `tickets.startTasks: true`
a single task can be started too: its goal gets the task's own text plus its
parent item as context, is told to do that task only, and links its pull
request to both. Tasks of the same item run one after another, because they
tend to touch the same code. `tickets.taskTypes` says which work item types
count as tasks (default `["Task"]`).

The query is the WHERE clause of a [WIQL](https://learn.microsoft.com/azure/devops/boards/queries/wiql-syntax)
query, so you can narrow it, for example to `[System.WorkItemType] IN ('Product Backlog Item', 'Bug')`.
A ticket counts as in the current sprint when today falls between its
iteration's start and finish dates, whichever project and team it belongs to.

### Every setting

All of `factory.yaml`, with what each setting is when you leave it out. A
wrong value stops the services at start with a message that names the key.

| Setting | Default | What it does |
|---|---|---|
| `azureDevOps.organization` | required | The organization's address, `https://dev.azure.com/your-org` |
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
| `commands.build`, `commands.test`, `commands.lint` | none | The repository's own commands: the agent is told them, and every tier allows them |
| `tier.default` | `routine` | The tier a new goal gets: `exploration`, `routine` or `critical` (see [Tiers](#tiers)) |
| `tier.critical` | none | Path patterns, such as `**/Auth/**`, that mark critical code. Read but not used yet |
| `path` | `repo` | The folder the repository is cloned into in the session |
| `alongside[]` | none | Repositories cloned next to it, fetch only: `path`, `branch` (default `main`), and either `project` and `repository` (in Azure DevOps) or `local` (a clone in [local-repos/](local-repos/README.md) on this machine) |
| `run.command` | required with `run` | What `factory-app start` runs to start the product |
| `run.cwd` | the repository's `path` | Where it runs: `"."` for the work folder, or the `path` of this repository or one alongside |
| `run.ready` | `Distributed application started` | Text in the output that means the product is up |
| `run.readyTimeout` | `300` | Seconds to wait for that text |
| `run.docker` | `false` | Start a Docker engine in the session for the product's containers (needs Sysbox) |
| `session.memory`, `session.cpu` | `4Gi`, `2` | The pod's limits for this repository, as Kubernetes quantities (`8Gi`, `"4"`) |
| `sessions.maxConcurrent` | `2` | Sessions running at once |
| `sessions.maxOpenPullRequests` | `5` | No new session starts while this many draft pull requests wait for review |
| `sessions.pauseAfterFailures` | `3` | The factory pauses itself after this many failed sessions in a row |
| `sessions.maxFollowUps` | `2` | Replies per goal; `0` turns replies off |
| `sessions.timeoutMinutes` | `45` | How long one session may run |
| `sessions.branchName` | `factory/<goal-id>-<work-item-id>-<work-slug>` | How a goal's branch is named (see Branch names); the board can set another |
| `sessions.model` | `auto` | The model a session runs with unless its task picks another |
| `sessions.models` | none | More model ids the board's picker offers |
| `sessions.commitName` | `Copilot Factory` | Who the session's commits are from |
| `sessions.commitEmail` | `copilot-factory@localhost` | The address on those commits |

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
- `session.memory` and `cpu` raise the pod's limits for this repository. Keep them within the `cf-sessions` quota in `deploy/fence.yaml` (12Gi in all by default).

### Company certificates

Behind a network that inspects TLS, put the company's root certificate in the
git-ignored `certificates/` folder (`.crt`, `.cer` or `.pem`, PEM or DER) and
run `bootstrap/deploy.sh`. The session pods (.NET, Node and npm, the Copilot
runtime, curl, and a session's Docker engine) and the broker then trust it.
Details in [certificates/README.md](certificates/README.md).

### Private instructions

Markdown files in `instructions/` are given to the agent as system
instructions: `_all.md` in every session, `<repo-id>.md` in that repository's.
The folder is **git-ignored** (only its README and examples are in the
repository), so this is where organization-specific guidance goes.
`bootstrap/deploy.sh` loads it into the cluster; run it again after a change.
See [instructions/README.md](instructions/README.md).

### The views

- **Work**: your tickets (Tasks grouped under their PBI or Bug, with finished Tasks folded away and a long list scrolling) and the goals moving through the stages. Closed goals stay for a week, or until you remove them from the board; a removed goal still counts in Metrics. The **Board / Office** switch shows the same goals as an open-plan office seen from a corner instead of columns: a person typing at a desk for every running session (as many desks as `sessions.maxConcurrent`, with a free desk's owner at the coffee machine), queued tasks in the lobby, open pull requests at review desks (as many as `sessions.maxOpenPullRequests`), goals that ended without a merge in the corridor, and a trophy for each merge this week. Everyone stands in a ring in the colour of their status. The desks are behind glass with one gap; when the factory is paused the gap is shut and the lights are off. A click on a person opens the same session panel as a card does. Under a task's name is what its sessions have used so far (tokens, and the cost the model calls report), and the top bar and the line above the office say what the Copilot subscription has left, once a session has reported it; the simulated session makes both up, and the report from a real subscription has not been seen yet. The people and furniture are sprites drawn by an image model, bundled with the board.
- **Inbox**: what is waiting on you. In a dark factory this is the main screen, and it should get shorter.
- **Metrics**: is the factory getting faster, better and darker? Median goal-to-merged time, review wait, where goal time went (agent, review, queue), follow-ups per merged pull request, failed sessions by cause, tokens per goal, per week and per repository. Computed from what the factory records; nothing extra to set up.
- **Factory**: limits and pause, the repositories with their branches, the ticket query, the feeds, the models a task can pick, the skills and MCP servers sessions get (with their sign-in state), and the instructions saved from replies.

In dev mode (`npm run dev:api`) the factory starts with eight weeks of made-up history, so Metrics has something to show; `DEV_HISTORY=0` starts empty.

### Watching a session, and replying

Click a goal to see its sessions as a conversation: the task and your replies,
what Copilot says (rendered as Markdown), and what it did in between (tools,
permission decisions, the runner's steps), folded into compact blocks. It
updates live. Under a shell command, "Output" opens what the command printed,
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

### Tiers

**Tiers** decide what the agent may do beyond the rules. `exploration` allows
any command inside the workspace. `routine` and `critical` allow git, package
restore, read-only commands and the repository's declared commands, and refuse
the rest. Phase 3 adds asking a person.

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

Managed in the Factory view, no deploy needed. Each applies to all
repositories or to the ones you pick, and can be switched off without
deleting it; sessions started after a change get it.

- **Skills**: a name, when to use it (the agent decides from this), and the instructions in Markdown. A session gets them as `SKILL.md` files in a folder outside the repository, so they never end up in a commit. The chat shows when the agent loads one.
- **Remote MCP servers** (streamable HTTP, `https` only): sessions reach them through the broker. You can give headers, such as `Authorization: Bearer ...`; the factory keeps their values, the broker adds them to each request, and they are never shown again or given to a session. A remote server needs no place on the egress allowlist, because the broker makes the connection. Legacy SSE-only servers are not supported.
- **Remote MCP servers with OAuth sign-in**: choose "OAuth sign-in" and the factory asks the server where to sign in (the MCP authorization spec: protected resource metadata, authorization server metadata, PKCE). **Save and sign in** opens the server's sign-in page in a new tab of your own browser; when it sends you back to `/oauth/callback` on the board, the factory keeps the tokens and renews them before they run out. The broker gets a ready `Authorization` header; a session gets neither a token nor the server's address. A server nobody is signed in to is left out of new sessions, and the Factory view shows "Sign-in needed" with a button. The factory registers itself with the sign-in server when that is allowed (dynamic client registration); otherwise register a client by hand, with the redirect address the form shows, and fill in its client ID under Advanced. Sign in from the address you normally open the board at, since the redirect address is that address.
- **Command MCP servers** (stdio, such as `npx -y <package>`): they run inside the session pod, so their environment is visible to the agent (never put a secret in it) and they reach only allowlisted hosts.
- A tool list limits which of a server's tools sessions see. Tool calls go through the permission handler: only configured servers, tools that declare themselves read-only by rule, everything else by the goal's tier.

## Security model

The pod, its network policies and the egress gateway are the boundary. The
permission handler is not: it keeps the work sensible and the record complete,
but a shell command can be written in more ways than its rules can read.

- Session pods run under Sysbox in their own user namespace (an admission policy enforces both), accept no connections, and can reach only the broker and the gateway.
- The gateway is the pods' only name server. It answers allowlisted names with its own address and forwards TLS by the name in the handshake. Names that resolve to private addresses are refused.
- No Azure DevOps credential enters a pod. Git goes through the broker's git proxy, limited to the session's own repository and to fetch and push.
- Private feeds go through the broker's feed proxy, without changing a repository's `nuget.config`. The gateway hands `pkgs.dev.azure.com` connections to the broker, which presents a certificate from the factory's own authority (name-constrained to the Azure Artifacts hosts, key deleted after signing), allows only reads of listed feeds, and adds the PAT.
- Remote MCP servers are reached only through the broker, which swaps the session's token for the server's stored headers. A session never sees a server's address or its API key, and can reach only servers switched on for its repository.
- OAuth tokens for MCP servers stay in the API. It does the sign-in (PKCE, a single-use state that lasts ten minutes, `https` addresses only), stores the tokens with the server's record, and gives the broker only a current access token as a header. Refresh tokens and client secrets go nowhere else, and none of it is returned to the board.
- Production branches are protected by Azure DevOps branch policies. The factory opens pull requests; it never merges.
- The web app has no login. It is bound to 127.0.0.1 and refuses cross-site requests and unknown host names. Do not expose it another way.

## Status

The design has five phases ([docs/design.md](docs/design.md#10-phases)).
Phase 1, the walking skeleton, is built:

- One ad hoc task from the board to a session pod, a pushed branch and a draft pull request.
- The first slice of Phase 2: the board's Plan column lists the tickets assigned to you from every project in the organization, with Tasks grouped under their PBI or Bug (and a colleague's item shown as context for your Tasks in it), a "Current sprint only" switch, and a details window for each. Read only; starting work from a ticket is next.
- A session view as a conversation, with capped replies that start follow-up sessions on the same pull request, and instructions saved from replies.
- Four views: **Work** (the board, or the same goals as an office seen from a corner), **Inbox** (pull requests to review, sessions that ended without one, a stop trigger), **Metrics** (speed, where goal time goes, follow-ups per merged pull request, failures by cause, tokens; weekly and per repository) and **Factory** (limits, pause, repositories, tickets, feeds, saved instructions).
- Private, git-ignored instructions for every session or per repository, and a base branch per repository for code that needs changes to run here.
- Repositories alongside from Azure DevOps or from a local clone on this machine, both fetch only.
- The fence: namespaces, network policies, quota, the admission policy, the egress gateway, the broker with git and feed proxies.
- The first three rungs of the permission handler: hard deny, rule allow, tier.
- Loop controls: backpressure, stop trigger, pause and resume, stop per goal.
- A model per task, from a list in `factory.yaml`, and OAuth sign-in for remote MCP servers.
- A session image with git, Node 24 and the .NET 10 SDK.

**Verified** on macOS with Docker Desktop, by the end-to-end test. Session pods
clone and push through the broker and end in draft pull requests. From inside a
pod, the broker and allowlisted names are reachable; unlisted names, cluster
names, the Kubernetes API and public addresses are not. `dotnet run` restores
from a private feed and from nuget.org, builds and runs. Backpressure, pull
request follow-up, and pause and stop all hold.

OAuth sign-in for MCP servers is checked by unit tests against a stand-in
sign-in server, and its discovery step was tried once against a public MCP
server. A whole sign-in with a real provider, and a real session calling a
server signed in to that way, have not been run. The model choice is checked
up to the assignment a session gets; that a real Copilot session honours it is
part of spike S2. The same goes for live command output: the collecting,
capping and scrubbing are unit tested and the path to the board is in the
end-to-end test, but that the Copilot runtime sends `tool.shell_output` events
in a session pod has not been seen with a real session. If it does not, the
output still appears, all at once when the command ends.

A repository alongside from a local clone is checked by unit tests with a real
`git clone`, and by the end-to-end test with a clone inside its cluster. The
`bootstrap/deploy.sh` step that mounts your `local-repos/` folder under WSL2,
and moving that mount with `LOCAL_REPOS`, have not been run.

**Not verified yet** (the Phase 0 spikes, which need a Windows machine and real
credentials):

| Spike | Question |
|---|---|
| S1 | Does Sysbox run under k3s on the WSL2 kernel, and does a Docker engine start inside a session pod for Aspire? (The end-to-end test runs without Sysbox, so it checks the alongside clone and `factory-app`, not Docker.) |
| S2 | Does a real Copilot session run headless in a pod? Which hosts does it need, and does the organization's policy let a program approve tool calls? |
| S3 | Git, pull requests and feeds against real Azure DevOps, including the host package downloads redirect to. |
| S4 | Does it work behind the company network? TLS inspection is handled by `certificates/`; an explicit proxy that must be used for outbound traffic is not, as the gateway connects straight out today. |

**Known limits of Phase 1:**

- The Copilot token is handed to the session as it is, not exchanged for a short-lived one.
- There is no inbox yet, so in the routine and critical tiers a command outside the rules is denied, not asked.
- Goals start from tickets by hand on the board; there is no automatic intake (`factory:ready` tags, claiming) and no write-back of state or comments to Azure DevOps yet.
- A `nuget.config` that names a feed by its ID instead of its name is refused. npm feeds on Azure Artifacts should work the same way but have not been tried.
- The session image has the newest .NET 10 SDK and the newest 10.0.1xx one, for repositories whose `global.json` pins `10.0.100` with `latestPatch`. For another release or feature band, build the runner with, for example, `--build-arg DOTNET_CHANNELS="8.0 10.0 10.0.1xx"`. For other toolchains, build an image `FROM copilot-factory/runner:dev` and set it as `RUNNER_IMAGE` in `deploy/api.yaml`.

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
| `certificates/` | Extra certificate authorities, such as a company's TLS-inspecting proxy (git-ignored, apart from the README) |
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
