#!/usr/bin/env bash
# Installs the Keyll watcher into one Google Cloud project.
#
#   ./install.sh --project my-app-prod --region us-central1 \
#     --keyll-url https://app.keyll.cloud --workspace-id <id> --watcher-id <id> [--public-key <key>] \
#     [--mode dry-run|enforce] [--image <image>] [--role-id <name>] [--yes]
#
# --public-key adds a Keyll signing key to the ones built into src/trusted-keys.mjs. The watcher only runs
# commands signed by a trusted key, for this workspace and this watcher.
#
# Watchers before 0.3 ran as a Cloud Run job, which costs about $45 a month. To move one to the service this script
# sets up now, with its token, its mode and its limits as they are:
#   ./install.sh --project my-app-prod --region us-central1 --move
# The job is only removed once the service has finished a run. If it doesn't, the job goes on as before.
#
# To run the watcher on your own servers instead of Cloud Run, add --target onprem. The script then only
# sets up the Google side (role and service account) and writes keyll-watcher.env plus a credentials file:
#     --target onprem --credentials wif --wif-provider projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider> \
#       --wif-principal 'principal://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/subject/<subject>' \
#       --wif-token-file /var/run/secrets/your-idp-token
#     --target onprem --credentials key      (a service account key: simpler, but a long-lived secret)
# See deploy/README.md for running it with Docker, systemd or Kubernetes.
#
# What it creates, all named keyll-*, all removable with ./uninstall.sh:
#   custom role      keyllWatcher: apikeys.keys.get, apikeys.keys.list, apikeys.keys.update, monitoring.timeSeries.list
#   service account  keyll-watcher, the only identity that holds that role
#   secret           keyll-watcher-token, readable by keyll-watcher only
#   Cloud Run        the private service keyll-watcher, built from this directory (or --image)
#   service account  keyll-scheduler, allowed to call that one service and nothing else
#   Cloud Scheduler  keyll-watcher-every-minute, calls the service every minute
#
# If Cloud Build lacks the role it needs to build the watcher, the script asks before it grants it. With --yes it
# doesn't grant it, and prints the command instead.
#
# The watcher token is read from KEYLL_TOKEN, --token-file, or a hidden prompt. It never appears on the command line.
set -euo pipefail

PROJECT="" REGION="us-central1" KEYLL_URL="" WORKSPACE_ID="" WATCHER_ID="" PUBLIC_KEY="" MODE="dry-run" IMAGE="" TOKEN_FILE="" YES=0 MOVE=0
TARGET="cloud-run" CREDENTIALS="wif" WIF_PROVIDER="" WIF_PRINCIPAL="" WIF_TOKEN_FILE="" OUT_DIR="."
SERVICE="keyll-watcher" JOB="keyll-watcher" SA_NAME="keyll-watcher" SCHED_SA_NAME="keyll-scheduler" ROLE_ID="keyllWatcher" SECRET="keyll-watcher-token" SCHEDULE_NAME="keyll-watcher-every-minute" CHECK_NAME="keyll-watcher-check"
PERMISSIONS="apikeys.keys.get,apikeys.keys.list,apikeys.keys.update,monitoring.timeSeries.list"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() { printf '\n\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }
step() { STEP="$*"; printf '\n\033[1m%s\033[0m\n' "$*"; }

# What Google said about the last command that failed.
STEP="" SWITCHING=0 CHECKING=0 ERR="$(mktemp)"
finish() {
  local code=$?
  rm -f "$ERR"
  [[ $code -eq 0 || -z "$STEP" ]] || printf '\nThe install stopped at "%s". It'"'"'s safe to run it again: it keeps what is already there.\n' "$STEP" >&2
  [[ $CHECKING -eq 0 ]] || drop_check
  [[ $SWITCHING -eq 0 ]] || printf 'The watcher may not be running right now. Run the same command again soon.\n' >&2
}
trap finish EXIT

# Does the last error match this pattern? Google breaks long messages over several lines.
said() { grep -qiE -- "$1" <<< "$(tr '\n' ' ' < "$ERR")"; }

# Google confirms a new service account, role or API before all of its services know about it. This tries a command
# again for up to 2 minutes, but only while the error says that something isn't there yet.
NOT_THERE_YET='does not exist|NOT_FOUND|not found|Unknown service account|has not been used in project|SERVICE_DISABLED'
retry() {
  local waited=0 delay=3 code
  while :; do
    code=0
    "$@" 2> "$ERR" || code=$?
    if [[ $code -eq 0 || $waited -ge 120 ]] || ! said "$NOT_THERE_YET"; then
      cat "$ERR" >&2
      return "$code"
    fi
    if [[ $waited -eq 0 ]]; then
      sed 's/^/  /' "$ERR" >&2
      echo "  Google may not be ready to use what was just set up. Trying again for up to 2 minutes." >&2
    fi
    sleep "$delay"
    waited=$((waited + delay))
    delay=$((delay * 2 > 15 ? 15 : delay * 2))
  done
}

# Runs a long command with its messages on screen, and keeps them for said().
watch_errors() { { "$@" 2>&1 1>&3 3>&- | tee "$ERR" >&2; } 3>&1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project) PROJECT="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --keyll-url) KEYLL_URL="$2"; shift 2 ;;
    --watcher-id) WATCHER_ID="$2"; shift 2 ;;
    --workspace-id) WORKSPACE_ID="$2"; shift 2 ;;
    --public-key) PUBLIC_KEY="$2"; shift 2 ;;
    --mode) MODE="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --token-file) TOKEN_FILE="$2"; shift 2 ;;
    --target) TARGET="$2"; shift 2 ;;
    --credentials) CREDENTIALS="$2"; shift 2 ;;
    --wif-provider) WIF_PROVIDER="$2"; shift 2 ;;
    --wif-principal) WIF_PRINCIPAL="$2"; shift 2 ;;
    --wif-token-file) WIF_TOKEN_FILE="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --role-id) ROLE_ID="$2"; shift 2 ;;
    --move) MOVE=1; shift ;;
    --yes|-y) YES=1; shift ;;
    -h|--help) sed -n '2,35p' "$0"; exit 0 ;;
    *) die "Unknown option $1 (see --help)" ;;
  esac
done

command -v gcloud >/dev/null || die "gcloud isn't installed. Use Cloud Shell, or install the Google Cloud CLI."
[[ -n "$PROJECT" ]] || die "--project is required"
G=(--project "$PROJECT" --quiet)

# The settings of a job from an earlier version, except for the token, which is a secret and stays where it is.
SETTINGS=""
if [[ $MOVE -eq 1 ]]; then
  [[ "$TARGET" == "cloud-run" ]] || die "--move is for watchers on Cloud Run"
  ENV_PATH="spec.template.spec.template.spec.containers"
  if ! SETTINGS="$(gcloud run jobs describe "$JOB" --region "$REGION" "${G[@]}" --flatten "${ENV_PATH}[].env[]" \
    --format "value[separator='='](${ENV_PATH}.env.name,${ENV_PATH}.env.value)" 2> "$ERR")"; then
    cat "$ERR" >&2
    die "Couldn't read the job $JOB in $REGION, so there's nothing to move. Is it in another region? Then add --region."
  fi
  SETTINGS="$(grep -E '^(KEYLL_[A-Z_]+|GCP_PROJECT)=.' <<< "$SETTINGS" | grep -vE '^KEYLL_TOKEN' || true)"
  setting() { sed -n "s/^$1=//p" <<< "$SETTINGS" | head -n 1; }
  KEYLL_URL="$(setting KEYLL_URL)" WORKSPACE_ID="$(setting KEYLL_WORKSPACE_ID)" WATCHER_ID="$(setting KEYLL_WATCHER_ID)"
  MODE="$(setting KEYLL_MODE)" MODE="${MODE:-dry-run}" PUBLIC_KEY=""
  [[ -n "$KEYLL_URL" && -n "$WORKSPACE_ID" && -n "$WATCHER_ID" ]] || die "The job $JOB is missing settings, so it can't be moved. Nothing has changed. Make a new token on the watcher's page in Keyll and use the install command there."
fi
[[ "$KEYLL_URL" =~ ^https:// || "$KEYLL_URL" =~ ^http://(localhost|127\.0\.0\.1) ]] || die "--keyll-url must be an https URL"
[[ "$WATCHER_ID" =~ ^[0-9a-f-]{36}$ ]] || die "--watcher-id should be the ID shown in the Keyll dashboard"
[[ "$WORKSPACE_ID" =~ ^[0-9a-f-]{36}$ ]] || die "--workspace-id should be the ID in the install command from the Keyll dashboard"
[[ -z "$PUBLIC_KEY" || "$PUBLIC_KEY" =~ ^[A-Za-z0-9+/=]{40,}$ ]] || die "--public-key should be a base64 Ed25519 public key"
[[ "$ROLE_ID" =~ ^[A-Za-z0-9_.]{3,64}$ ]] || die "--role-id can have letters, digits, periods and underscores"
[[ "$MODE" == "dry-run" || "$MODE" == "enforce" ]] || die "--mode must be dry-run or enforce"
[[ "$TARGET" == "cloud-run" || "$TARGET" == "onprem" ]] || die "--target must be cloud-run or onprem"
if [[ "$TARGET" == "onprem" ]]; then
  [[ "$CREDENTIALS" == "wif" || "$CREDENTIALS" == "key" ]] || die "--credentials must be wif or key"
  if [[ "$CREDENTIALS" == "wif" ]]; then
    [[ "$WIF_PROVIDER" =~ ^projects/[0-9]+/locations/global/workloadIdentityPools/[^/]+/providers/[^/]+$ ]] || die "--wif-provider must be projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>"
    [[ "$WIF_PRINCIPAL" =~ ^principal(Set)?:// ]] || die "--wif-principal must be the principal:// (or principalSet://) identity your watcher runs as"
    [[ -n "$WIF_TOKEN_FILE" ]] || die "--wif-token-file is required: where your identity provider's token for the watcher is"
  fi
fi

SA="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"
SCHED_SA="${SCHED_SA_NAME}@${PROJECT}.iam.gserviceaccount.com"
ROLE="projects/${PROJECT}/roles/${ROLE_ID}"
ROLE_FLAG=""
[[ "$ROLE_ID" == "keyllWatcher" ]] || ROLE_FLAG=" --role-id $ROLE_ID"

ACCOUNT="$(gcloud config get-value account 2>/dev/null || true)"
cat <<PLAN

Keyll watcher install
  Project   $PROJECT    Region $REGION    Mode $MODE    Signed in as ${ACCOUNT:-unknown}

This will:
PLAN
if [[ "$TARGET" == "onprem" ]]; then
cat <<PLAN
  1. Enable APIs: apikeys, monitoring, iam$([[ "$CREDENTIALS" == "wif" ]] && echo ", iamcredentials, sts")
  2. Create the custom role $ROLE_ID with exactly: ${PERMISSIONS//,/, }
  3. Create the service account $SA and grant it that role on the project
  4. $([[ "$CREDENTIALS" == "wif" ]] && echo "Let $WIF_PRINCIPAL act as $SA_NAME, and write a keyless credentials file for it" || echo "Create a key for $SA_NAME (a long-lived secret: keep it safe)")
  5. Write $OUT_DIR/keyll-watcher.env and $OUT_DIR/keyll-watcher-credentials.json, readable only by you
PLAN
elif [[ $MOVE -eq 1 ]]; then
cat <<PLAN
  1. $([[ -n "$IMAGE" ]] && echo "Deploy the private Cloud Run service $SERVICE from $IMAGE" || echo "Build this directory with Cloud Build and deploy it as the private Cloud Run service $SERVICE")
  2. Let $SCHED_SA_NAME call that service
  3. Wait until Cloud Scheduler can call it, with a schedule for that only ($CHECK_NAME, removed again). The job keeps running
  4. Take the every-minute schedule off the job and wait a minute, so that the job's last run is over
  5. Put the schedule on the service and wait for a run that works
  6. Remove the old Cloud Run job $JOB. If no run works, put the schedule back on the job instead

These settings of the job stay as they are:
$(sed 's/^/  /' <<< "$SETTINGS")

During steps 4 and 5 nothing watches your keys, usually for one or two minutes.
PLAN
else
cat <<PLAN
  1. Enable APIs: apikeys, monitoring, run, cloudscheduler, secretmanager, logging$([[ -z "$IMAGE" ]] && echo ", cloudbuild, artifactregistry")
  2. Create the custom role $ROLE_ID with exactly: ${PERMISSIONS//,/, }
  3. Create the service account $SA and grant it that role on the project
  4. Store your watcher token in the secret $SECRET, readable only by $SA_NAME
  5. $([[ -n "$IMAGE" ]] && echo "Deploy the private Cloud Run service $SERVICE from $IMAGE" || echo "Build this directory with Cloud Build and deploy it as the private Cloud Run service $SERVICE")
  6. Create the service account $SCHED_SA_NAME, allowed to call that service only
  7. Call the service every minute with Cloud Scheduler ($SCHEDULE_NAME), and wait for a run that works.
     The first run can take 10 minutes, because Google needs time to let the schedule in
PLAN
fi
if [[ "$TARGET" == "cloud-run" ]]; then
cat <<PLAN

Cost: Google bills you for this, not Keyll. Expect \$0 to \$3 a month: Cloud Run's free tier covers it, unless other
projects on your billing account already use that up. Cloud Scheduler is \$0.10 a month after three free schedules.
PLAN
fi
cat <<PLAN

It doesn't read, create or delete any API key, and Keyll gets no access to your project.
PLAN

if [[ $YES -eq 0 ]]; then
  read -r -p "Go ahead? [y/N] " answer
  [[ "$answer" =~ ^[Yy] ]] || { echo "Nothing changed."; exit 0; }
fi

if [[ $MOVE -eq 0 ]]; then
TOKEN="${KEYLL_TOKEN:-}"
[[ -n "$TOKEN_FILE" ]] && TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE")"
if [[ -z "$TOKEN" ]]; then
  read -r -s -p "Paste the watcher token from the Keyll dashboard (hidden): " TOKEN
  echo
fi
[[ "$TOKEN" =~ ^kw_[A-Za-z0-9_-]{40,}$ ]] || die "That doesn't look like a watcher token (it starts with kw_)."

step "Enabling APIs"
if [[ "$TARGET" == "onprem" ]]; then
  APIS=(apikeys.googleapis.com monitoring.googleapis.com iam.googleapis.com)
  [[ "$CREDENTIALS" == "wif" ]] && APIS+=(iamcredentials.googleapis.com sts.googleapis.com)
else
  APIS=(apikeys.googleapis.com monitoring.googleapis.com run.googleapis.com cloudscheduler.googleapis.com secretmanager.googleapis.com logging.googleapis.com iam.googleapis.com)
  [[ -z "$IMAGE" ]] && APIS+=(cloudbuild.googleapis.com artifactregistry.googleapis.com)
fi
gcloud services enable "${APIS[@]}" "${G[@]}"

step "Custom role $ROLE_ID"
# Google keeps the name of a role that uninstall.sh deleted, and gives the role back for 7 days.
restore_role() {
  gcloud iam roles undelete "$ROLE_ID" "${G[@]}" >/dev/null ||
    die "The role $ROLE_ID was deleted, and Google blocks its name for up to 44 days. Run this again with another name: --role-id ${ROLE_ID}2"
  update_role
}
update_role() { gcloud iam roles update "$ROLE_ID" --permissions "$PERMISSIONS" "${G[@]}" >/dev/null; }
if DELETED="$(gcloud iam roles describe "$ROLE_ID" "${G[@]}" --format 'value(deleted)' 2>/dev/null)"; then
  if [[ "$DELETED" == [Tt]rue ]]; then restore_role; else update_role; fi
elif ! retry gcloud iam roles create "$ROLE_ID" --title "Keyll watcher" --stage GA \
  --description "Read per-key request counts and swap API key restrictions. No access to key strings." \
  --permissions "$PERMISSIONS" "${G[@]}" >/dev/null; then
  said 'already exists|deleted' || exit 1
  restore_role
fi

step "Service account $SA_NAME"
if ! gcloud iam service-accounts describe "$SA" "${G[@]}" >/dev/null 2>&1; then
  retry gcloud iam service-accounts create "$SA_NAME" --display-name "Keyll watcher" "${G[@]}"
  NEW_SA=1
fi
retry gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "$ROLE" --condition None --quiet >/dev/null

if [[ "$TARGET" == "onprem" ]]; then
  step "Credentials for $SA_NAME"
  mkdir -p "$OUT_DIR"
  umask 077
  CREDS_FILE="$OUT_DIR/keyll-watcher-credentials.json"
  if [[ "$CREDENTIALS" == "wif" ]]; then
    retry gcloud iam service-accounts add-iam-policy-binding "$SA" --member "$WIF_PRINCIPAL" --role roles/iam.workloadIdentityUser "${G[@]}" >/dev/null
    gcloud iam workload-identity-pools create-cred-config "$WIF_PROVIDER" --service-account "$SA" \
      --credential-source-file "$WIF_TOKEN_FILE" --output-file "$CREDS_FILE" --quiet
  else
    if ! retry gcloud iam service-accounts keys create "$CREDS_FILE" --iam-account "$SA" "${G[@]}"; then
      said 'disableServiceAccountKeyCreation|Key creation is not allowed' &&
        die "Your organisation doesn't allow service account keys. Use --credentials wif instead: see deploy/README.md."
      exit 1
    fi
  fi
  cat > "$OUT_DIR/keyll-watcher.env" <<ENVFILE
# Keyll watcher settings for $PROJECT. Readable only by you: it holds the watcher token.
KEYLL_URL=$KEYLL_URL
KEYLL_TOKEN=$TOKEN
KEYLL_WORKSPACE_ID=$WORKSPACE_ID
KEYLL_WATCHER_ID=$WATCHER_ID
KEYLL_PUBLIC_KEYS=$PUBLIC_KEY
KEYLL_MODE=$MODE
GCP_PROJECT=$PROJECT
GOOGLE_APPLICATION_CREDENTIALS=/etc/keyll/credentials.json
ENVFILE
  unset TOKEN
  cat <<DONE

Done. The Google side is ready. Two files are in $OUT_DIR, both readable only by you:
  keyll-watcher.env                  settings and the watcher token
  keyll-watcher-credentials.json     $([[ "$CREDENTIALS" == "wif" ]] && echo "keyless credentials: it points at $WIF_TOKEN_FILE, no secret inside" || echo "the service account key: a secret, treat it like a password")

Run the watcher with Docker, systemd or Kubernetes: see deploy/README.md. With Docker:

  docker run -d --name keyll-watcher --restart unless-stopped --env-file $OUT_DIR/keyll-watcher.env \
    -v $(cd "$OUT_DIR" && pwd)/keyll-watcher-credentials.json:/etc/keyll/credentials.json:ro \
    <watcher image> node bin/keyll-watcher.mjs loop 60

It's in $MODE mode: it won't block any key. To allow blocks, set KEYLL_MODE=enforce in keyll-watcher.env and restart it.
Remove the Google side later with: ./uninstall.sh --project $PROJECT --target onprem$ROLE_FLAG
DONE
  exit 0
fi

step "Secret $SECRET"
if gcloud secrets describe "$SECRET" "${G[@]}" >/dev/null 2>&1; then
  printf %s "$TOKEN" | gcloud secrets versions add "$SECRET" --data-file=- "${G[@]}" >/dev/null
else
  create_secret() { printf %s "$TOKEN" | gcloud secrets create "$SECRET" --replication-policy automatic --data-file=- "${G[@]}"; }
  retry create_secret >/dev/null
fi
retry gcloud secrets add-iam-policy-binding "$SECRET" --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor "${G[@]}" >/dev/null
unset TOKEN

fi # not --move

OLD_JOB=0
! gcloud run jobs describe "$JOB" --region "$REGION" "${G[@]}" >/dev/null 2>&1 || OLD_JOB=1

step "Cloud Run service $SERVICE"
if [[ $MOVE -eq 0 ]]; then
  SETTINGS="KEYLL_URL=${KEYLL_URL}
KEYLL_WORKSPACE_ID=${WORKSPACE_ID}
KEYLL_WATCHER_ID=${WATCHER_ID}
KEYLL_MODE=${MODE}
GCP_PROJECT=${PROJECT}"
  [[ -z "$PUBLIC_KEY" ]] || SETTINGS="${SETTINGS}
KEYLL_PUBLIC_KEYS=${PUBLIC_KEY}"
fi
# A running service keeps the token it started with. This line makes every install a new version, which reads it again.
SETTINGS="${SETTINGS}
KEYLL_SET_AT=$(date +%s)"
# "^;;^" tells gcloud to split at ;; because a setting can hold commas.
ENV_VARS="^;;^${SETTINGS//$'\n'/;;}"
# Private, only reachable by Google services in this project, and never two runs at once: one instance, one request.
# Requests are billed by the 100 ms, and a run mostly waits for answers, so half a CPU is plenty.
DEPLOY=(gcloud run deploy "$SERVICE" --region "$REGION" --service-account "$SA" --set-env-vars "$ENV_VARS"
  --set-secrets "KEYLL_TOKEN=${SECRET}:latest" --command node --args "bin/keyll-watcher.mjs,serve"
  --no-allow-unauthenticated --ingress internal --concurrency 1 --min-instances 0 --max-instances 1 --timeout 55s
  --cpu 0.5 --memory 512Mi --execution-environment gen1 --cpu-throttling --no-cpu-boost "${G[@]}")
if [[ -n "$IMAGE" ]]; then DEPLOY+=(--image "$IMAGE"); else DEPLOY+=(--source "$HERE"); fi

# Cloud Build runs as one of Google's own service accounts. Many projects never gave it a role.
BUILD_ACCOUNT='[0-9]+(-compute@developer|@cloudbuild)\.gserviceaccount\.com'
build_account_refused() {
  [[ -z "$IMAGE" ]] && said "default service account is missing required IAM permissions|${BUILD_ACCOUNT} does not have|permission denied for service account ${BUILD_ACCOUNT}|Build failed\. The service has encountered an internal error"
}
find_build_account() {
  BUILDER="$(grep -oE "$BUILD_ACCOUNT" "$ERR" | head -n 1 || true)"
  [[ -n "$BUILDER" ]] || BUILDER="$(gcloud projects describe "$PROJECT" --format 'value(projectNumber)')-compute@developer.gserviceaccount.com"
}
build_account_has_role() {
  local roles
  roles="$(gcloud projects get-iam-policy "$PROJECT" --flatten 'bindings[].members' \
    --filter "bindings.members:serviceAccount:$BUILDER" --format 'value(bindings.role)' 2>/dev/null || true)"
  grep -qE '^roles/(run\.builder|editor|owner)$' <<< "$roles"
}
grant_build_role() {
  local answer=""
  cat >&2 <<HELP

Cloud Build isn't allowed to build the watcher yet. In this project it runs as Google's service account
  $BUILDER
which needs the role Cloud Run Builder (roles/run.builder): read the uploaded code, store the image, write logs.
Every build in this project that runs as this account gets it too.
HELP
  if [[ $YES -eq 0 ]]; then
    read -r -p "Grant it now? [y/N] " answer || true
  fi
  if [[ ! "$answer" =~ ^[Yy] ]]; then
    cat >&2 <<HELP

Not granted. To do it yourself, run this, wait two minutes and run the install again:

  gcloud projects add-iam-policy-binding $PROJECT \\
    --member serviceAccount:$BUILDER --role roles/run.builder --condition None
HELP
    exit 1
  fi
  gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$BUILDER" --role roles/run.builder --condition None --quiet >/dev/null
}

BUILDER="" TRIES=0 NEW_SA="${NEW_SA:-0}"
until watch_errors "${DEPLOY[@]}"; do
  TRIES=$((TRIES + 1))
  if build_account_refused; then
    if [[ -z "$BUILDER" ]]; then
      find_build_account
      build_account_has_role || grant_build_role
    fi
    [[ $TRIES -le 3 ]] || die "$BUILDER has the role it needs, but Google still refuses the build. Wait a few minutes and run the install again."
    echo "Google needs a couple of minutes to apply a new role. Trying again in a minute." >&2
    sleep 60
  elif [[ $NEW_SA -eq 1 && $TRIES -le 3 ]] && said "${SA}.*(does not exist|may not exist)|Permission denied on secret"; then
    echo "Google isn't ready to use $SA_NAME yet. Trying again in 20 seconds." >&2
    sleep 20
  elif said 'PERMISSION_DENIED|does not have permission|permission .*denied'; then
    die "Google refused the deploy because a permission is missing. Its message above says which one. You're signed in as ${ACCOUNT:-unknown}."
  else
    die "The deploy failed. Google's message above says why."
  fi
done

step "Scheduler identity $SCHED_SA_NAME"
gcloud iam service-accounts describe "$SCHED_SA" "${G[@]}" >/dev/null 2>&1 ||
  retry gcloud iam service-accounts create "$SCHED_SA_NAME" --display-name "Keyll watcher scheduler" "${G[@]}"
retry gcloud run services add-iam-policy-binding "$SERVICE" --region "$REGION" --member "serviceAccount:$SCHED_SA" --role roles/run.invoker "${G[@]}" >/dev/null
URL="$(gcloud run services describe "$SERVICE" --region "$REGION" "${G[@]}" --format 'value(status.url)')"
[[ "$URL" == https://* ]] || die "Google didn't say what the address of the service is."

SCHED=(--location "$REGION" --schedule "* * * * *" --http-method POST "${G[@]}")
TO_SERVICE=(--uri "$URL" --oidc-service-account-email "$SCHED_SA" --oidc-token-audience "$URL" --attempt-deadline 60s "${SCHED[@]}")
TO_JOB=(--uri "https://run.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}/jobs/${JOB}:run" --oauth-service-account-email "$SCHED_SA" "${SCHED[@]}")
has_schedule() { gcloud scheduler jobs describe "$SCHEDULE_NAME" --location "$REGION" "${G[@]}" >/dev/null 2>&1; }
drop_check() { gcloud scheduler jobs delete "$CHECK_NAME" --location "$REGION" "${G[@]}" >/dev/null 2>&1 || true; }
drop_schedule() { ! has_schedule || gcloud scheduler jobs delete "$SCHEDULE_NAME" --location "$REGION" "${G[@]}" >/dev/null; }

LOGS='resource.type="cloud_run_revision" AND resource.labels.service_name="'"$SERVICE"'"'
# Waits until the service logs one of these messages without an error: wait_for_log <minutes> <schedule> <messages>.
# RESULT says how the last try went. BLOCKED=1 if Google itself still turns the schedule away: a new service account can
# take 7 minutes or longer to be let in, and the schedule tries again every minute.
wait_for_log() {
  local limit=$(($1 * 60)) name="$2" messages="$3" since waited=0 last=""
  RESULT="Nothing has reached the service yet." BLOCKED=0
  since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  gcloud scheduler jobs run "$name" --location "$REGION" "${G[@]}" >/dev/null 2>&1 || true
  while [[ $waited -lt $limit ]]; do
    sleep 10
    waited=$((waited + 10))
    if ! last="$(gcloud logging read "$LOGS AND jsonPayload.message=($messages) AND timestamp>=\"$since\"" \
      --limit 1 --format 'value(severity,jsonPayload.errors,jsonPayload.error)' "${G[@]}" 2> "$ERR")"; then
      RESULT="Couldn't read the log: $(head -n 3 "$ERR")"
    elif [[ "$last" == INFO* ]]; then
      return 0
    elif [[ -n "$last" ]]; then
      RESULT="The last run failed: $last"
    fi
    [[ $((waited % 60)) -ne 0 ]] || echo "  Still waiting, $((waited / 60)) of at most $1 minutes."
  done
  # 7 is "permission denied" and 16 is "not authenticated".
  if [[ "$RESULT" == Nothing* ]]; then
    case "$(gcloud scheduler jobs describe "$name" --location "$REGION" "${G[@]}" --format 'value(status.code)' 2>/dev/null || true)" in
      7|16) BLOCKED=1 RESULT="Google doesn't let $SCHED_SA_NAME call the service yet." ;;
    esac
  fi
  return 1
}
wait_for_run() { wait_for_log "$1" "$SCHEDULE_NAME" '"run finished" OR "run crashed" OR "run stopped"'; }

if [[ $OLD_JOB -eq 1 ]]; then
  step "Checking that Cloud Scheduler can call the service"
  echo "The job keeps running meanwhile. Google can take 7 minutes or longer to let a schedule in."
  # Asks the service whether it's there, which starts no run.
  CHECKING=1
  drop_check
  if ! retry gcloud scheduler jobs create http "$CHECK_NAME" --uri "$URL/ready" --location "$REGION" --schedule "* * * * *" --http-method GET \
    --oidc-service-account-email "$SCHED_SA" --oidc-token-audience "$URL" --attempt-deadline 60s "${G[@]}" >/dev/null ||
    ! wait_for_log 15 "$CHECK_NAME" '"reached"'; then
    gcloud run services delete "$SERVICE" --region "$REGION" "${G[@]}" >/dev/null || true
    die "The watcher wasn't moved. ${RESULT:-} The Cloud Run job was never stopped and runs as before. Try again later."
  fi
  drop_check
  CHECKING=0

  step "Moving from the job to the service"
  SWITCHING=1
  drop_schedule
  echo "Waiting a minute, so that the job's last run is over."
  sleep 60
  if retry gcloud scheduler jobs create http "$SCHEDULE_NAME" "${TO_SERVICE[@]}" >/dev/null && wait_for_run 3; then
    SWITCHING=0
    gcloud run jobs delete "$JOB" --region "$REGION" "${G[@]}" >/dev/null ||
      echo "The service works, but the old job is still there. Without a schedule it costs nothing. Remove it with: gcloud run jobs delete $JOB --project $PROJECT --region $REGION" >&2
  else
    echo "The service hasn't finished a run that worked. ${RESULT:-} Putting the job back." >&2
    drop_schedule
    # The service's last run may still be going.
    sleep 60
    gcloud scheduler jobs create http "$SCHEDULE_NAME" "${TO_JOB[@]}" >/dev/null
    SWITCHING=0
    gcloud run services delete "$SERVICE" --region "$REGION" "${G[@]}" >/dev/null || true
    die "The watcher wasn't moved. The Cloud Run job runs every minute again, as before."
  fi
else
  step "Every-minute schedule"
  if has_schedule; then
    retry gcloud scheduler jobs update http "$SCHEDULE_NAME" "${TO_SERVICE[@]}" >/dev/null
  else
    retry gcloud scheduler jobs create http "$SCHEDULE_NAME" "${TO_SERVICE[@]}" >/dev/null
  fi
  echo "Waiting for the first scheduled run. In a new install Google can take 7 minutes or longer to let the schedule in."
  if ! wait_for_run 10; then
    [[ $BLOCKED -eq 1 ]] || die "Everything is set up and runs every minute, but no run has worked yet. $RESULT
See the log with: gcloud logging read '$LOGS' --project $PROJECT --limit 20"
    cat <<DONE

Everything is set up, but the watcher isn't running yet. $RESULT
That usually goes away by itself, and the schedule tries again every minute, so there's nothing to do now. Check in 15
minutes that the Keyll dashboard shows the watcher as connected. If it doesn't, run this install again.
It will start in $MODE mode.
DONE
    exit 0
  fi
fi

cat <<DONE

Done. The watcher runs every minute, and its last run worked. The Keyll dashboard shows it as connected.
It's in $MODE mode.$([[ "$MODE" == "dry-run" ]] && printf '%s' " It won't block any key. When you're ready:

  gcloud run services update $SERVICE --project $PROJECT --region $REGION --update-env-vars KEYLL_MODE=enforce")

Logs: gcloud logging read '$LOGS' --project $PROJECT --limit 20
Remove everything: ./uninstall.sh --project $PROJECT --region $REGION$ROLE_FLAG
DONE
