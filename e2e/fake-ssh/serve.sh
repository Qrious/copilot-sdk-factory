#!/bin/sh
# What every connection to the stand-in's SSH server runs: git's fetch or push
# service on one of the fake GitHub's repositories, as GitHub answers
# "git-upload-pack '/owner/name.git'". Each call is noted, so that the test can
# tell that git came this way.
root=/repos
asked="$SSH_ORIGINAL_COMMAND"
case "$asked" in
  "git-upload-pack '/"*".git'") service=upload-pack ;;
  "git-receive-pack '/"*".git'") service=receive-pack ;;
  *) echo "ERROR: the stand-in answers git only." >&2; exit 1 ;;
esac
name="${asked#*\'/}"
name="${name%.git\'}"
grep -qxF "$name" "$root/github-repos.txt" 2>/dev/null || { echo "ERROR: Repository not found." >&2; exit 1; }
echo "$service $name" >> "$root/ssh.log"
exec git "$service" "$root/$name.git"
