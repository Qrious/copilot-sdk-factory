# Local repositories

Clones in this folder can be given to sessions as a repository alongside
their own, straight from this machine instead of from Azure DevOps. The usual
reason: you had to change a repository you may read but not push to (an
Aspire AppHost, for example), and sessions need your version of it.

The folder is **git-ignored** (only this README is shared).

1. Put a clone here, with your changes **committed** on a branch:

   ```bash
   git clone --branch my-fixes ~/src/orders-aspire local-repos/orders-aspire
   ```

2. Name it in `factory.yaml`, in place of `project` and `repository`:

   ```yaml
   alongside:
     - { local: orders-aspire, branch: my-fixes, path: Orders.Aspire }
   ```

3. Run `bootstrap/deploy.sh`. It prints how many repositories it found here.

After a new commit in your working clone, bring it over with
`git -C local-repos/orders-aspire pull`. Sessions started after that get it;
no deploy is needed.

What to know:

- **Only commits are served**, from the branch you name. Uncommitted edits and untracked files never reach a session.
- **It must be a real clone**, a folder with its own `.git` (or a bare repository). A symlink or a `git worktree` points outside this folder, where the broker cannot read.
- **Sessions cannot change it.** The broker mounts this folder read only and answers only git fetch for it; a push is refused, as for every repository alongside. No credential is involved.
- **Only named repositories are served**, and only to sessions of the repository whose `alongside` names them. The broker can read the whole folder, though, so keep nothing here that is not meant for it.
- **Another folder**: `LOCAL_REPOS=~/src bootstrap/deploy.sh` mounts that folder instead, so sessions follow your working clones directly. Pass it on every deploy, or the mount goes back to this folder. The folder must be inside WSL2, not on the Windows drive, and the broker then reads everything in it.
