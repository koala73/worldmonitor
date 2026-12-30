#!/usr/bin/env bash
# The Sentry autofix agent's sandbox, in three phases the workflow runs as separate steps:
#
#   sandbox.sh prepare   extract the base commit into $WORK/target, record it in a git dir outside the tree, npm ci
#   sandbox.sh agent     run Claude Code headless on $WORK/out/event.json; it may edit only target/ and out/
#   sandbox.sh patch     write the agent's changes to $WORK/patch.diff
#
# Env: WORK (default /tmp/autofix), BASE_SHA, AUTOFIX_TEST_USER (the account tests run as; unset runs them as
# this user, for a local try), and for `agent` ANTHROPIC_API_KEY, MODEL, MAX_BUDGET_USD.
#
# What the agent can reach, and why:
# - Read, Grep and Glob in target/ only, Edit in target/ and out/ (path-scoped rules; a bare Grep or Glob rule
#   searches anywhere, checked locally on Claude Code 2.1.336). out/ is mode 700, so the event file in it is
#   unreadable to the test account.
# - One shell command, autofix-test, which runs test files as AUTOFIX_TEST_USER under `env -i`: a test is code
#   the agent wrote, and that account cannot read this process's environment (the workflow checks this).
# - The tree has no .git. Its baseline lives in target.git, outside the tree and mode 700, so nothing the agent
#   or a test writes is ever read as git config by the trusted `patch` phase.
set -euo pipefail

WORK="${WORK:-/tmp/autofix}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
target="$WORK/target"
gitdir="$WORK/target.git"
out="$WORK/out"
bin="$WORK/bin"
gitw=(git -c core.hooksPath=/dev/null -c core.fsmonitor=false --git-dir="$gitdir" --work-tree="$target")
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

prepare() {
  : "${BASE_SHA:?BASE_SHA is required}"
  mkdir -p "$target" "$out" "$bin"
  chmod 755 "$WORK" "$bin"
  chmod 700 "$out"
  git -C "$repo" archive --format=tar "$BASE_SHA" | tar -x -C "$target"
  "${gitw[@]}" init -q
  chmod 700 "$gitdir"
  "${gitw[@]}" add -A
  "${gitw[@]}" -c user.name=autofix -c user.email=autofix@invalid commit -q --no-verify -m base
  (cd "$target" && npm ci --no-audit --no-fund > "$WORK/install.log" 2>&1) || {
    echo "::error::npm ci failed on the base commit"; tail -40 "$WORK/install.log"; exit 1; }
  # Tests run as the sandbox account and may write caches inside the tree.
  if [ -n "${AUTOFIX_TEST_USER:-}" ]; then chmod -R a+rwX "$target"; fi
  {
    echo '#!/bin/sh'
    printf 'AUTOFIX_TARGET=%q AUTOFIX_TEST_USER=%q exec %q %q "$@"\n' \
      "$target" "${AUTOFIX_TEST_USER:-}" "$(command -v node)" "$here/run-tests.mjs"
  } > "$bin/autofix-test"
  chmod 755 "$bin/autofix-test"
}

agent() {
  [ "${AUTOFIX_BARE:-1}" = 0 ] || : "${ANTHROPIC_API_KEY:?ANTHROPIC_API_KEY is required}"
  local event="$out/event.json"
  [ -s "$event" ] || { echo "::error::No event file"; exit 1; }
  local prompt
  prompt="$(cat "$here/prompt.md")"
  prompt="${prompt//\{\{EVENT_FILE\}\}/$event}"
  prompt="${prompt//\{\{TARGET\}\}/$target}"
  prompt="${prompt//\{\{OUT_DIR\}\}/$out}"
  prompt="${prompt//\{\{RUN_DATE\}\}/$(date -u '+%Y-%m-%d %H:%M UTC')}"
  export PATH="$bin:$PATH"
  cd "$target"
  # --bare skips user settings, hooks and CLAUDE.md and authenticates from ANTHROPIC_API_KEY alone (a local run
  # signed in through the keychain sets AUTOFIX_BARE=0). --setting-sources project keeps a local advisor setting
  # out, as in the dogfood runner. CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is not used: it makes a headless run wait on
  # a permission prompt. `//` marks an absolute path in a permission rule.
  local bare=(--bare)
  [ "${AUTOFIX_BARE:-1}" = 0 ] && bare=()
  local status=0
  claude -p "$prompt" \
    "${bare[@]+"${bare[@]}"}" \
    --setting-sources project \
    --model "${MODEL:-claude-opus-5-5}" \
    --max-budget-usd "${MAX_BUDGET_USD:-8}" \
    --permission-mode dontAsk \
    --allowedTools "Bash(autofix-test *)" "Read(/$target/**)" "Grep(/$target/**)" "Glob(/$target/**)" \
      "Edit(/$target/**)" "Read(/$out/**)" "Edit(/$out/**)" \
    --disallowedTools "WebFetch" "WebSearch" "Agent" \
    --output-format json > "$WORK/agent-result.json" || status=$?
  # Nothing the agent started through a test may outlive this step.
  if [ -n "${AUTOFIX_TEST_USER:-}" ]; then sudo -n pkill -KILL -u "$AUTOFIX_TEST_USER" || true; fi
  return "$status"
}

patch() {
  "${gitw[@]}" add -A
  "${gitw[@]}" diff --cached --binary --no-ext-diff --no-textconv --no-renames > "$WORK/patch.diff"
  # Counts only: the run log is public.
  echo "Patch: $(grep -c '^diff --git' "$WORK/patch.diff" || true) files"
}

case "${1:-}" in
  prepare) prepare ;;
  agent) agent ;;
  patch) patch ;;
  *) echo "Usage: sandbox.sh prepare|agent|patch" >&2; exit 2 ;;
esac
