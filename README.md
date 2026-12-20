# Copilot Factory

A local software factory: goals go in, GitHub Copilot works on them in sandboxed
pods, draft pull requests come out in Azure DevOps. The design is in
[docs/design.md](docs/design.md).

This is the **Phase 1 walking skeleton**: one ad hoc task, from the web app to a
session pod, a pushed branch and a draft pull request, with the loop's own
controls (backpressure on the review queue, a stop trigger, a pause button and
a stop button per goal). Tickets, the goal wizard, the OpenSpec flow, the
approval inbox and telemetry are later phases.

## What is here

| Path | What |
|---|---|
| `apps/api` | Web app host, goal state, and the loop that starts session pods |
| `apps/broker` | The only holder of credentials: git proxy to Azure DevOps, pull requests, the sessions' endpoints |
| `apps/runner` | The session image: clones through the broker, runs Copilot through its SDK with a permission handler, pushes |
| `apps/egress` | The sessions' only way out: answers DNS for allowlisted names and forwards TLS by host name |
| `apps/web` | The board |
| `packages/shared` | Types, `factory.yaml` loader, session tokens |
| `deploy/` | Namespaces, network policies, quota, admission policy, the services |
| `bootstrap/` | WSL2 setup (k3s, Sysbox), image build, deploy, port-forward |
| `e2e/` | The end-to-end test: k3s in Docker, a fake Azure DevOps, a scripted agent ([e2e/README.md](e2e/README.md)) |
| `tests/` | Unit tests, mirroring the source paths |

## Try the board without a cluster

Needs Node 24.

```bash
npm install
```

```bash
npm run build:web
```

```bash
npm run dev:api
```

Open http://localhost:8080 and start an ad hoc task (if 8080 is taken: `PORT=8090 INTERNAL_PORT=8091 npm run dev:api`). In this mode there is no
cluster, no Copilot and no Azure DevOps: a simulated session plays back made-up
events and a made-up pull request link, so the board has something to show.

```bash
npm test
```

The end-to-end test needs Docker, kubectl and openssl (about five minutes, most of it the image builds):

```bash
npm run e2e
```

```bash
npm run typecheck
```

## Run it for real (Windows + WSL2)

Everything below runs inside your WSL2 Ubuntu distribution.

1. `cp factory.example.yaml factory.yaml` and fill in your organization and repositories.
2. `bootstrap/wsl-setup.sh` installs k3s and Sysbox and runs a Sysbox test pod.
3. `bootstrap/build-images.sh` builds the two images and loads them into k3s.
4. `bootstrap/deploy.sh` asks for the two credentials and applies the factory.
5. `bootstrap/open.sh`, then open http://localhost:8080 in Windows.

The credentials, typed into `deploy.sh` and stored only as a Kubernetes Secret
that the broker reads:

- **Azure DevOps PAT** with Work Items (read & write), Code (read & write) and Packaging (read).
- **A GitHub token for Copilot**, from the account whose Copilot licence the sessions use.

Session pods get neither. They get a token of their own that works only at the
broker, only for their one repository, and only for the length of the session.

## What has and has not been run

Run here (macOS, Docker Desktop): type checks, the unit tests, the web app
against the simulated session, and the end-to-end test. The end-to-end test
builds both images on the default Debian base, deploys `deploy/` to k3s
(1.36.5) in a Docker container, and runs two tasks through it. Each runs in a
session pod (with `hostUsers: false`), clones and pushes through the broker's
git proxy to a fake Azure DevOps, and ends in a draft pull request. From inside
the pod, the network policies and the egress gateway let the broker and
allowlisted names through and refuse everything else (unlisted names,
cluster names, the Kubernetes API, public addresses directly). The review
queue limit, following a PR to merged, and pause and stop also hold.
[e2e/README.md](e2e/README.md) has the details.

**Not run anywhere yet**, because it needs the Windows machine and real
credentials. Expect to fix things here:

- `bootstrap/wsl-setup.sh`. Sysbox under k3s on the WSL2 kernel is spike S1. The recipe is the one k3s and Sysbox document for Ubuntu servers. The end-to-end test runs without Sysbox.
- A real Copilot session in a pod (spike S2): whether the token type you have is accepted, which hosts the runtime calls (the allowlist in `apps/egress/allowlist.txt` is a first guess), and whether your organization's Copilot policy lets a program approve tool calls. If it does not, the handler denies them and says so in the session stream. One data point so far: with a dummy token, the runtime reached `api.github.com` through the gateway and was refused there with "Bad credentials", so that host at least is right.
- The git proxy and pull request creation against real Azure DevOps (spike S3). The fake one speaks the same paths and the same smart HTTP protocol (through `git http-backend`), but it is not Azure DevOps.
- Anything behind a corporate proxy or TLS inspection (spike S4): the gateway connects straight out on 443.

## Known limits of Phase 1

- The runner image has git and Node only. Build your own `FROM copilot-factory/runner:dev` with the SDKs your repositories need and set it as `RUNNER_IMAGE` in `deploy/api.yaml`.
- No package feed proxy yet, so restore from Azure Artifacts does not work inside a session. Public npm and NuGet do, through the gateway.
- The Copilot token is handed to the session as it is, not exchanged for a short-lived one.
- Only the first three rungs of the permission ladder exist (hard deny, rule allow, tier). There is no inbox, so in the routine and critical tiers a command outside the rules is denied, not asked.
- The pull request is not yet linked to a work item.
- Backpressure counts the factory's own open pull requests only. It learns a PR was merged or abandoned by asking Azure DevOps once a minute.
- The web app has no login. `open.sh` binds it to 127.0.0.1 for that reason; do not expose it another way.
