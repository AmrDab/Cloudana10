#!/usr/bin/env bash
# Lists the node-agent image inputs that changed between <base> and <head> (default HEAD), one per line.
#
# The image is built from node-agent/Dockerfile with a narrow context (Dockerfile.dockerignore), and its code is only
# what `tsc -p node-agent/tsconfig.build.json` compiles: the agent's sources plus the pouw/ and shared/ modules they
# import. A change anywhere else (deploy scripts, the README, a shared/*.ts module only the API uses) leaves the image
# exactly as it was, so it needs no new agent version. The build workflow uses this to tell the two apart.
#
# Needs node-agent's dev dependencies installed (npm ci in node-agent/) and <base> present in the local clone.
# Usage: bash node-agent/scripts/image-changed.sh <base> [<head>]
set -euo pipefail

base="${1:?usage: image-changed.sh <base> [<head>]}"
head="${2:-HEAD}"
root="$(git rev-parse --show-toplevel)"
cd "$root"

inputs="$(mktemp)"
trap 'rm -f "$inputs"' EXIT
{
  # Files the Dockerfile copies or builds from, outside the compiled sources.
  printf '%s\n' \
    node-agent/Dockerfile \
    node-agent/Dockerfile.dockerignore \
    node-agent/package.json \
    node-agent/package-lock.json \
    node-agent/tsconfig.json \
    node-agent/tsconfig.build.json \
    pouw/package.json
  # Every repo source file in the production build (node_modules is covered by package-lock.json).
  (cd node-agent && npx --no-install tsc -p tsconfig.build.json --listFilesOnly) \
    | grep -v '/node_modules/' \
    | sed "s#^$root/##"
} | sort -u > "$inputs"

# Files that changed (renames count on both sides, deletions included).
git diff --name-only --no-renames "$base" "$head" | sort -u | comm -12 - "$inputs"
