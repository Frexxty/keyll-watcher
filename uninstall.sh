#!/usr/bin/env bash
# Removes everything install.sh created. Run it with an owner account:
#   ./uninstall.sh --project my-app-prod --region us-central1 [--role-id <name>] [--yes]
#
# It first lists any key Keyll still has blocked. Restore those before uninstalling, or they stay blocked:
#   GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token) GCP_PROJECT=my-app-prod node bin/keyll-watcher.mjs restore <key>
set -euo pipefail

PROJECT="" REGION="us-central1" TARGET="cloud-run" YES=0
SERVICE="keyll-watcher" JOB="keyll-watcher" SA_NAME="keyll-watcher" SCHED_SA_NAME="keyll-scheduler" ROLE_ID="keyllWatcher" SECRET="keyll-watcher-token" SCHEDULE_NAME="keyll-watcher-every-minute" CHECK_NAME="keyll-watcher-check"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --project) PROJECT="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --role-id) ROLE_ID="$2"; shift 2 ;;
    --target) TARGET="$2"; shift 2 ;; # the same cleanup works for both; on-prem simply has no service, schedule or secret
    --yes|-y) YES=1; shift ;;
    *) echo "Unknown option $1" >&2; exit 1 ;;
  esac
done
[[ -n "$PROJECT" ]] || { echo "--project is required" >&2; exit 1; }
G=(--project "$PROJECT" --quiet)
SA="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"
SCHED_SA="${SCHED_SA_NAME}@${PROJECT}.iam.gserviceaccount.com"

if ! KEYS="$(gcloud services api-keys list --project "$PROJECT" --format 'value(displayName,annotations)' 2>/dev/null)"; then
  KEYS=""
  echo "Couldn't list this project's API keys, so check yourself that none is still blocked by Keyll. A blocked key stays blocked."
  echo
fi
BLOCKED="$(grep 'keyll.cloud/incident' <<<"$KEYS" || true)"
if [[ -n "$BLOCKED" ]]; then
  echo "These keys are still blocked by Keyll and will stay blocked after uninstalling:"
  echo "$BLOCKED" | cut -f1 | sed 's/^/  /'
  echo
fi

echo "This removes the scheduler job, the Cloud Run service $SERVICE (or the job of an older version), the secret $SECRET, the service accounts"
echo "$SA_NAME and $SCHED_SA_NAME, and the custom role $ROLE_ID from $PROJECT."
if [[ $YES -eq 0 ]]; then
  read -r -p "Go ahead? [y/N] " answer
  [[ "$answer" =~ ^[Yy] ]] || { echo "Nothing changed."; exit 0; }
fi

ERR="$(mktemp)" FAILED=0 MISSING=0
trap 'rm -f "$ERR"' EXIT

# remove <what> <command>: says what happened. Something that was never there, or whose API was never on, is fine.
# Anything else means it's still there. Returns 1 only when there was nothing to remove.
remove() {
  local what="$1"
  shift
  if "$@" >/dev/null 2> "$ERR"; then
    echo "  Removed: $what"
  elif grep -qiE 'NOT_FOUND|not found|could not be found|does not exist|Unknown service account|already (been )?deleted|has not been used in project|SERVICE_DISABLED|not enabled' <<< "$(tr '\n' ' ' < "$ERR")"; then
    echo "  Not there: $what"
    return 1
  else
    echo "  NOT removed: $what" >&2
    sed 's/^/    /' "$ERR" >&2
    FAILED=1
  fi
}

echo
remove "schedule $SCHEDULE_NAME" gcloud scheduler jobs delete "$SCHEDULE_NAME" --location "$REGION" "${G[@]}" || true
# Only there if a move from a job was cut off.
gcloud scheduler jobs delete "$CHECK_NAME" --location "$REGION" "${G[@]}" >/dev/null 2>&1 || true
remove "Cloud Run service $SERVICE" gcloud run services delete "$SERVICE" --region "$REGION" "${G[@]}" || MISSING=$((MISSING + 1))
remove "Cloud Run job $JOB, from before version 0.3" gcloud run jobs delete "$JOB" --region "$REGION" "${G[@]}" || MISSING=$((MISSING + 1))
remove "secret $SECRET" gcloud secrets delete "$SECRET" "${G[@]}" || true
remove "the role on the project" gcloud projects remove-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "projects/${PROJECT}/roles/${ROLE_ID}" --condition None --quiet || true
# Deleting the service account also invalidates any key or federated access granted for on-prem watchers.
remove "service account $SA_NAME" gcloud iam service-accounts delete "$SA" "${G[@]}" || true
remove "service account $SCHED_SA_NAME" gcloud iam service-accounts delete "$SCHED_SA" "${G[@]}" || true
remove "custom role $ROLE_ID" gcloud iam roles delete "$ROLE_ID" "${G[@]}" || true
echo

if [[ $MISSING -eq 2 && "$TARGET" != "onprem" ]]; then
  echo "There was no watcher on Cloud Run in $REGION. If you installed it in another region, it and its schedule are"
  echo "still there. Run this again with that --region."
  echo
fi
if [[ $FAILED -eq 1 ]]; then
  echo "Not everything is removed. Google's messages above say why. Fix that and run this again." >&2
  exit 1
fi
echo "Done. Google keeps the name of a deleted custom role for up to 44 days. Cloud Build's source bucket and the"
echo "cloud-run-source-deploy Artifact Registry repository stay; delete them by hand if you don't use them. If you let"
echo "install.sh give Cloud Build the Cloud Run Builder role, that stays too, because other builds may need it."
