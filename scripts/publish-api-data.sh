#!/usr/bin/env bash
# Usage: publish-api-data.sh <branch> <message>. Publishes the api-data working folder as a single fresh
# commit on <branch> (api-data = tracker state, api-sales = sales report), keeping each branch small.
# Separate from the old "data" branch, so the existing site is untouched.
set -euo pipefail
cd "$GITHUB_WORKSPACE/api-data"
rm -rf .git
git init -q
BR="$1"; MSG="$2"
git checkout -q --orphan "$BR"
git add -A
git -c user.name="github-actions[bot]" -c user.email="github-actions[bot]@users.noreply.github.com" commit -q -m "$MSG" || { echo "nothing to publish"; exit 0; }
git push -q --force "https://x-access-token:${GH_TOKEN}@github.com/${REPO}.git" "$BR:$BR"
echo "Published $BR: $MSG"
