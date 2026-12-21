# Private instructions

Markdown files here are given to the agent as system instructions in every
session. They are **git-ignored** (only this README and the `.example.md`
files are shared), so this is the place for what is specific to you or your
organization: internal conventions, which branch to start from and why,
names of internal services, things the agent keeps getting wrong.

| File | Applies to |
|---|---|
| `_all.md` | Every session |
| `<repo-id>.md` | Sessions in that repository; `<repo-id>` is the `id` in `factory.yaml` |

Both apply when both exist: `_all.md` first.

`bootstrap/deploy.sh` loads this folder into the cluster (a ConfigMap that
only the broker reads), so run it again after changing a file. Sessions
started after that get the new text. The session log shows which files a
session used.

Instructions are guidance; the fence and the permission rules are what hold.
Keep each file short: a long file costs tokens in every session and dilutes
what matters.

Starting from another branch is a setting, not an instruction: set
`baseBranch` for the repository in `factory.yaml`. Sessions then start from
that branch, and only the agent's own commits go into the pull request to
`defaultBranch`.
