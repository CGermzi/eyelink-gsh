#!/usr/bin/env bash
# EyeLink health check: run this first whenever something is reported broken.  bash firebase/ops/health.sh
# Read-only: it changes nothing.
P=eyelink-gsh; FB="npx --yes firebase-tools@14 --project $P"; cd "$(dirname "$0")/.."
echo "== Web app (GitHub Pages) =="
curl -s -o /dev/null -w "page %{http_code} in %{time_total}s\n" https://cgermzi.github.io/eyelink-gsh/
curl -s https://cgermzi.github.io/eyelink-gsh/ | grep -o 'app.js?v=[0-9]*' | head -1
echo "== Server (api function) =="
curl -s -w "  (%{time_total}s)\n" -X POST https://us-central1-$P.cloudfunctions.net/api -H 'Content-Type: application/json' -d '{"data":{"action":"ping"}}'
echo "== Database protection =="
$FB firestore:databases:get "(default)" 2>/dev/null | grep -E "Delete Protection|Point In Time|Retention"
echo "== Recent backups =="
$FB firestore:backups:list 2>/dev/null | grep -E "READY|CREATING|NOT_AVAILABLE" | tail -5
echo "== Errors in the last 300 server log lines (app errors = crashes on phones) =="
$FB functions:log -n 300 2>/dev/null | grep -v AuditLog | grep -iE " E |error|\[app error\]|failed|bridge" | cut -c1-300 | tail -25
echo "== Google Sheet link (Settings / Invites / support email / nightly copy) =="
echo "If errors above mention bridge or config: check the Sheet 'EyeLink GSH Data' is not in the Drive bin and its script is deployed."
echo "== Done. Next: fix, test on the TEST project, deploy, re-run this. =="
