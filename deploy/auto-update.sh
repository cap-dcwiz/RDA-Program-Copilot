#!/usr/bin/env bash
# Runs ON the VM every ten minutes, started by delivery-copilot-update.timer.
#
# What it does: fetch origin/main; if the commit has not moved, do nothing and say so. If it has,
# redeploy — and if the new commit will not come up healthy, put the previous commit back.
#
# Why it lives on the VM rather than on someone's laptop: the laptop is not always awake, and the
# VM is the only place that already has the checkout, sudo, and ~/edge/edgectl.
#
# Isolation, same rule as deploy/remote-install.sh: this touches only this project's checkout, its
# own systemd unit and its own edge route file. The other demos on this host are read (to prove
# they still answer) but never written.
#
# Logs: ~/delivery-copilot-update.log, newest at the bottom. Exit non-zero on any failure so that
# `systemctl status delivery-copilot-update` shows the last run as failed -- except 75, which means
# "held for a person to read, nothing was touched". The unit lists 75 under SuccessExitStatus, so a
# hold does not leave a red unit behind; if it did, a real failure would be lost among the holds.
set -uo pipefail

# An update can rewrite this very file while bash is still reading it, which would make bash
# resume at a byte offset in the new text. Run from a private copy instead.
if [ "${AU_REEXEC:-}" != "1" ]; then
  self=$(mktemp /tmp/delivery-copilot-update.XXXXXX.sh)
  cat "$0" > "$self"
  AU_REEXEC=1 bash "$self" "$@"; code=$?
  rm -f "$self"
  exit $code
fi

BRANCH="${BRANCH:-main}"
APP_DIR="$HOME/rda-program-copilot"
AGENT_DIR="$APP_DIR/pm-copilot-agent"
SERVICE="delivery-copilot"
EDGE_PROJECT="delivery-copilot"
LOG="$HOME/delivery-copilot-update.log"
LOCK="$HOME/.delivery-copilot-update.lock"
GATE="$APP_DIR/deploy/review-gate.js"
APPROVED="$HOME/.delivery-copilot-approved"   # one sha, put there by a person who read the commit
HELD="$HOME/.delivery-copilot-held"           # so a held commit is reported once, not every night
BASE="https://ai-factory.demo.rda.ai"
# Neighbours. Not ours, never written — curled only to prove this deploy left them alone.
NEIGHBOURS=(/ /DCBI/ /PM/ /ROI /AISOP/ /NTPEModel/ /DSXPID/)

say() { echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] $*"; }

# One run at a time. A second one finding the lock held exits quietly rather than queueing.
exec 9> "$LOCK"
flock -n 9 || { say "another run holds the lock — skipping" >> "$LOG"; exit 0; }

# Trim before taking the log over: the appending fd below would otherwise survive the rename and
# keep writing to the unlinked old file, losing everything this run has to say.
[ -f "$LOG" ] && { tail -n 4000 "$LOG" > "$LOG.trim" && mv "$LOG.trim" "$LOG"; }
exec >> "$LOG" 2>&1

snapshot() {  # "<path> <status> <md5>" per neighbour
  local p
  for p in "${NEIGHBOURS[@]}"; do
    local body status
    body=$(curl -s --max-time 15 -w '\n%{http_code}' "$BASE$p" 2>/dev/null)
    status=$(printf '%s' "$body" | tail -n1)
    printf '%s %s %s\n' "$p" "${status:-000}" "$(printf '%s' "$body" | sed '$d' | md5sum | cut -d' ' -f1)"
  done
}

healthy() {  # the agent answers on its port within 30s
  local i
  for i in $(seq 1 30); do
    curl -fsS --max-time 2 http://127.0.0.1:8790/api/health >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

sync_units() {  # the systemd units as they are at the currently checked-out commit
  # All three units come from the checkout, not just the service: the timer's schedule is in the
  # repo too, and installing only the service let the file and the schedule actually running drift
  # apart silently — and left a rollback unable to take the old schedule back with it.
  #
  # Runs on EVERY tick, not only when there is something to deploy. It used to run only inside a
  # deploy, which cannot install a unit the deploy itself introduces: this script re-execs from a
  # private copy taken before the reset, so the run that brings in new unit-handling logic is still
  # the OLD script, and the next runs found no update and so never looked again. The timer this very
  # file schedules had to be installed by hand for that reason. Converging here instead means the
  # tick after any such change fixes it with no update and no person.
  #
  # The units come from the checkout, which on a held commit is still the PREVIOUS one — the same
  # rule the review gate follows. A commit waiting to be read does not get to install its own units.
  local changed="" u
  for u in "$SERVICE.service" "$SERVICE-update.service" "$SERVICE-update.timer"; do
    [ -f "$APP_DIR/deploy/$u" ] || continue
    cmp -s "$APP_DIR/deploy/$u" "/etc/systemd/system/$u" && continue
    sudo cp "$APP_DIR/deploy/$u" "/etc/systemd/system/$u" || return 1
    changed="$changed $u"
  done
  # Nothing to do is the normal case now that this runs every ten minutes: no sudo, no reload, no
  # log line. daemon-reload is only needed once a unit file has actually changed.
  [ -z "$changed" ] && return 0
  sudo systemctl daemon-reload || return 1
  say "systemd units updated:$changed"
  # A timer re-reads OnCalendar only when its unit is restarted; that does not disturb the service.
  # Never restart $SERVICE-update.service — this script IS that service. daemon-reload is enough
  # for its next run to use the new unit.
  case "$changed" in *"$SERVICE-update.timer"*) sudo systemctl restart "$SERVICE-update.timer" || return 1 ;; esac
}

install_from_checkout() {  # what a deploy or a rollback needs: the units, then the service itself
  sync_units || return 1
  sudo systemctl restart "$SERVICE" || return 1
}

say "---- checking $BRANCH ----"
sync_units || say "WARNING: unit install reported an error"
git -C "$APP_DIR" fetch --quiet origin "$BRANCH" || { say "FAILED: git fetch"; exit 1; }
PREV=$(git -C "$APP_DIR" rev-parse HEAD)
NEXT=$(git -C "$APP_DIR" rev-parse "origin/$BRANCH")

# An approval names one sha and is consumed by it. If main has since moved PAST that sha the
# approval can never match again, and it used to sit in $HOME unmentioned — so the next hold looked
# like the approval had been ignored, when in fact it was written for a commit two merges ago.
# Only a sha main has provably gone past is retired: one written moments before its commit is
# pushed is not yet an ancestor of anything, and deleting that would be worse than leaving it.
if [ -f "$APPROVED" ]; then
  stale=$(head -n1 "$APPROVED" 2>/dev/null)
  if [ -n "$stale" ] && [ "$stale" != "$NEXT" ] \
     && git -C "$APP_DIR" merge-base --is-ancestor "$stale" "$NEXT" 2>/dev/null; then
    rm -f "$APPROVED"
    say "discarded a stale approval for ${stale:0:7}: $BRANCH is now at ${NEXT:0:7}, which that sha cannot approve"
  fi
fi

if [ "$PREV" = "$NEXT" ]; then
  say "no change (${PREV:0:7}) — nothing to deploy"
  exit 0
fi

# Not while the nightly Jira sync is running. The old once-a-day schedule sat clear of it by
# being hours away; a ten-minute check can land on top of it, and a restart mid-sync abandons a
# sync whose next attempt is 24h later. Deferring costs one tick, so this is not a failure.
nowhm=$(( 10#$(date -u '+%H%M') ))
if [ "$nowhm" -ge 1558 ] && [ "$nowhm" -le 1610 ]; then
  say "update ${PREV:0:7} -> ${NEXT:0:7} deferred: the nightly Jira sync runs at 16:00 UTC. Next tick."
  exit 0
fi

say "update: ${PREV:0:7} -> ${NEXT:0:7}"
git -C "$APP_DIR" log --oneline "$PREV..$NEXT" | sed 's/^/           /'
CHANGED=$(git -C "$APP_DIR" diff --name-only "$PREV" "$NEXT")

# ---- review gate: may this be deployed with nobody reading it first? ----
# The gate that runs is the one in the CURRENT checkout, never the incoming commit's copy — a
# commit must not get to supply the rules it is judged by. That is also why any change under
# deploy/ holds: otherwise a commit could delete this block and everything after it would flow
# through unread. A hold changes nothing on the box: no reset, no restart, no route move.
approved=""
if [ -f "$APPROVED" ] && grep -qx "$NEXT" "$APPROVED" 2>/dev/null; then
  approved=1; rm -f "$APPROVED"
  say "${NEXT:0:7} was approved by sha by a person — gate skipped, approval consumed"
fi
if [ -z "$approved" ]; then
  if [ ! -f "$GATE" ]; then
    say "HOLD: no review gate in this checkout ($GATE) — refusing to deploy unread"
    exit 75
  fi
  # Any non-zero exit holds, not just the gate's own 10: a gate that cannot run is not a pass.
  report=$(node "$GATE" "$APP_DIR" "$PREV" "$NEXT" 2>&1); verdict=$?
  if [ "$verdict" != "0" ]; then
    if [ "$(cut -d' ' -f1 "$HELD" 2>/dev/null)" = "$NEXT" ]; then
      say "still holding ${NEXT:0:7}, first held $(cut -d' ' -f2- "$HELD" 2>/dev/null) — $(printf '%s' "$report" | sed -n '2p')"
      exit 75
    fi
    echo "$NEXT $(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$HELD"
    say "HOLD: not deploying ${NEXT:0:7} unattended. The service stays on ${PREV:0:7}."
    printf '%s\n' "$report" | sed 's/^/           /'
    say "After reading it, to deploy exactly this commit:"
    say "    echo $NEXT > $APPROVED && sudo systemctl start delivery-copilot-update"
    say "Or deploy from a laptop with deploy/deploy-vm.sh, which does not consult the gate."
    exit 75
  fi
  printf '%s\n' "$report" | sed 's/^/           /'
fi
rm -f "$HELD"

say "baselining ${#NEIGHBOURS[@]} neighbour paths"
BEFORE=$(snapshot)

# .env and the runtime data/*.json are git-ignored, so this keeps configuration and state.
git -C "$APP_DIR" reset --hard --quiet "$NEXT" || { say "FAILED: git reset"; exit 1; }

if [ -f "$AGENT_DIR/package-lock.json" ] && grep -q '^pm-copilot-agent/package' <<<"$CHANGED"; then
  say "dependencies changed — npm ci"
  (cd "$AGENT_DIR" && npm ci --omit=dev) || { say "FAILED: npm ci"; }
fi

say "restarting $SERVICE"
install_from_checkout || say "WARNING: unit install or restart reported an error"

if ! healthy; then
  say "FAILED: ${NEXT:0:7} never became healthy. Rolling back to ${PREV:0:7}."
  # Only this run's lines. The service may have started fine and merely failed its health
  # check, in which case an unbounded -n 30 reaches back days and buries the one line that
  # matters — and this log is the only place a failed night gets reported.
  sudo journalctl -u "$SERVICE" --since "-90s" -n 20 --no-pager | sed 's/^/           /'
  git -C "$APP_DIR" reset --hard --quiet "$PREV"
  install_from_checkout
  if healthy; then say "rolled back to ${PREV:0:7}; it is healthy. The edge route was not moved."
  else say "ROLLBACK ALSO UNHEALTHY — ${BASE}/DeliveryCopilot/ is down and needs a human."; fi
  exit 1
fi
say "healthy: $(curl -fsS --max-time 5 http://127.0.0.1:8790/api/health | head -c 200)"

# The route only moves when the route file itself changed; the upstream is otherwise unchanged.
if grep -q '^deploy/edge-route.caddy$' <<<"$CHANGED"; then
  say "edge route file changed — applying via edgectl"
  ~/edge/edgectl set "$EDGE_PROJECT" "$APP_DIR/deploy/edge-route.caddy" | sed 's/^/           /' \
    || say "WARNING: edgectl set failed — the public path still points at the old route"
fi

code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$BASE/DeliveryCopilot/")
say "public /DeliveryCopilot/ -> $code"
status=0
[ "$code" = "200" ] || { say "FAILED: expected 200 from the public path"; status=1; }

AFTER=$(snapshot)
if [ "$BEFORE" = "$AFTER" ]; then
  say "neighbours byte-identical (${#NEIGHBOURS[@]} paths)"
else
  say "WARNING: a neighbour path changed across this deploy — diff below (before < / after >)"
  diff <(echo "$BEFORE") <(echo "$AFTER") | sed 's/^/           /'
  status=1
fi

say "---- done (${NEXT:0:7}) ----"
exit $status
