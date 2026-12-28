# Keyll watcher

The Keyll watcher runs on your infrastructure, next to your API keys. It reads per-key usage numbers from your provider and sends them to Keyll. Keyll's servers decide whether a key is being abused. When Keyll decides to block or restore a key, it sends the watcher a signed command, and the watcher carries it out only if the signature checks out and your local limits allow it.

The watcher holds your provider credentials. Keyll never gets them, and never gets your keys' secret values.

Supported providers: Google Cloud API keys, Anthropic, Amazon Bedrock (beta), OpenAI, OpenRouter, ElevenLabs (beta), Resend and xAI (beta).

The code is small, uses only Node's standard library, and is meant to be read before you run it: `src/run.mjs` is one run, `src/signing.mjs` checks commands, `src/rails.mjs` holds the local limits, and each file in `src/providers/` makes every call to one provider.

This is source-available software under the Functional Source License 1.1 with an Apache 2.0 future license (FSL-1.1-ALv2), in [LICENSE](LICENSE). You can read, run, change and share it for any purpose except offering it, or something substantially like it, as a competing commercial product or service. Two years after each version is published, that version is also licensed under the Apache License 2.0.

## How a run works

1. List your keys from the provider: IDs, names and settings, never secrets.
2. Send Keyll a heartbeat. Keyll answers with what to read, and any signed commands.
3. Check each command and carry out the ones that pass. Report what happened to every one.
4. Read the usage Keyll asked for, within the watcher's own limits, and send the numbers.
5. Carry out any commands that came back.

If Keyll can't be reached, the run stops after step 2. The watcher never blocks a key on its own: it has no way to decide that.

## What it sends to Keyll

**Heartbeat**, every run:

| Field | Content |
|---|---|
| `protocol`, `version` | Protocol 2, and the watcher's version |
| `provider`, `unit` | Which provider, and what usage is counted in (requests, tokens, cents, credits, emails) |
| `capabilities` | How this watcher blocks a key (`restrictions`, `status-inactive`, `keys-inactive`, `disabled`, `scopes`, `delete`), or `none` |
| `scope.projectId` | The Google Cloud project ID, or the account label you set (`KEYLL_SCOPE_LABEL`) |
| `rails` | Your local limits: mode, never-block list, blocks per hour, whether deleting is allowed, blocks in the last hour |
| `trustedKeys` | The IDs of the signing keys this watcher trusts |
| `errors` | Error messages from this run, if any |
| `keys[]` | Per key: ID, uid, display name, creation time, whether it carries a Keyll block (and on Google Cloud, whether the saved restrictions can be read), and a summary of its settings (below) |

Key settings per provider:

| Provider | Sent |
|---|---|
| Google Cloud | Which APIs the key's restrictions allow, its restriction type (browser, server, Android, iOS), whether it's unrestricted, whether it has a block's restrictions |
| Anthropic | Status (active, inactive), workspace ID, whether it belongs to a user or a service account, expiry |
| Amazon Bedrock | Per IAM user with long-term Bedrock keys: how many, how many are active, when the last one expires. Per other caller: its name, and whether it's a user, a role or root |
| OpenAI | Project ID and name, owner type, whether the owner still has access, last use, expiry |
| OpenRouter | Disabled or not, workspace ID, credit limit, remaining credit and reset period, expiry, last use |
| ElevenLabs | Service account keys: disabled or not and why, service account name, credit limit and credits used, whether it has an IP allowlist, expiry. Personal keys: only the hash ElevenLabs reports for them, and the day of their last use |
| Resend | Nothing beyond ID, name and creation time |
| xAI | Disabled or not, rate limits, whether it may use every model and endpoint, expiry |

**Readings**, every run, only what Keyll asked for:

| Provider | Sent |
|---|---|
| Google Cloud | Requests per key, API and minute, and how many weren't 2xx. On request, per key and API per hour: total requests and the busiest minute |
| Anthropic | Tokens per key, model and minute (input, cache and output added up). On request, the same per hour with the busiest minute |
| Amazon Bedrock | Tokens per IAM user or role, model and minute (input and output added up). On request, the same per hour with the busiest minute |
| OpenAI | Model requests per key, model and minute. On request: the same per hour, dollars per key per day, and for each key whether it has all permissions, restricted ones, or none recorded |
| OpenRouter | Each key's spend so far in US dollars (all time and today). On request, one key's spend per day and model for the last 30 days |
| ElevenLabs | Credits per key, product and minute. On request, the same per hour with the busiest minute |
| Resend | For each send request since the last readings: its time, endpoint, status code and number of emails, and whether it was the watcher's own request. Each key's last-use time |
| xAI | US cents per key, model and minute. On request, the same per hour with the busiest minute |

**Command results**: for each command, whether it ran, or the reason it didn't.

## What it never does

- It never sends key strings, credentials or tokens. Each provider module only passes on the fields listed above, and `src/keyll.mjs` refuses to send anything shaped like a Google, Anthropic, Amazon Bedrock, OpenAI, OpenRouter, ElevenLabs, Resend or xAI key. An AWS secret access key has no recognisable shape, so there only the first half of this holds.
- It never reads a key's secret value. On Google Cloud its role has no `apikeys.keys.getKeyString`. The other providers' admin APIs don't return secrets; where they return a redacted hint, the watcher drops it. xAI's documentation shows a key's secret in the answer to a change: the watcher reads one field of that answer and drops the rest.
- It never creates keys, and never deletes one unless you allow it for Resend (below).
- It never reads prompts or answers. On Amazon Bedrock they can be in the log it queries; the queries only ask for sums per caller and model.
- It never sends email contents or recipients. The Resend log contains them; the watcher reads them only to count the emails in a batch.
- It never runs a command that isn't signed by a key it trusts, for your workspace and this watcher.
- It never blocks a key by itself.

## Permissions per provider

| Provider | Credential | What the watcher needs it for | What else the credential allows |
|---|---|---|---|
| Google Cloud | Service account `keyll-watcher` with a custom role: `monitoring.timeSeries.list`, `apikeys.keys.list`, `apikeys.keys.get`, `apikeys.keys.update` | Read request counts, list keys, swap a key's restrictions | Change or clear any key's restrictions in the project. It can't read key strings, create or delete keys |
| Anthropic | Claude Console Admin API key | List keys, read the usage report, set a key's status | Rename keys, manage members and their roles, create and archive workspaces. It can't create API keys or read their secrets |
| Amazon Bedrock | Access key of an IAM user with `iam:ListServiceSpecificCredentials`, `bedrock:GetModelInvocationLoggingConfiguration`, and `logs:StartQuery` and `logs:GetQueryResults` on one log group. For blocking also `iam:UpdateServiceSpecificCredential`, for Bedrock keys only | List Bedrock keys, add up tokens from the log, set a user's keys to inactive and back | Read prompts and answers in that log group. With blocking, also switch on a Bedrock key that you had switched off. It can't create, reset or delete keys |
| OpenAI | Admin API key, read-only unless you turn blocking on | Read usage, costs, projects, keys and the audit log; with blocking, change a key's permissions | With write access to project API keys, also create service accounts, which come with new keys |
| OpenRouter | Management key | List keys and activity, turn a key off and on | Create and delete keys, change limits, guardrails and workspaces |
| ElevenLabs | API key with two permissions: `workspace_analytics_full_read`, `service_account_write` | Read credits per key, list service account keys, turn one off and on | Create and delete service account keys. For alerts only, leave `service_account_write` out |
| Resend | Full-access API key | List keys, read the request log, delete a key (if you allow it) | Send email and manage domains |
| xAI | Management key, limited to listing keys, updating keys and usage if the console offers it | List keys, read spend, turn a key off and on | Change a key's permissions, limits and expiry. Without limits of its own, also create, rotate and delete keys and manage billing |

Except for Google Cloud and Amazon Bedrock, none of these providers offers a credential that can only read usage and turn one key off. Give the watcher a key of its own, with the shortest expiry you can live with, and rotate it.

## The local safety rails

These limits are set where the watcher runs. Keyll can't change them, so they hold even if Keyll's servers were compromised. They're checked after a command's signature, before anything touches a key.

| Rail | Setting | Default |
|---|---|---|
| Dry run: no block runs at all | `KEYLL_MODE=dry-run` or `enforce` | `dry-run` |
| Keys that are never blocked (ID, uid or name) | `KEYLL_PROTECTED_KEYS` | none |
| No more blocks than this in any hour | `KEYLL_MAX_BLOCKS_PER_HOUR` | 3 |
| Blocks that can't be undone (Resend deletes keys) | `KEYLL_ALLOW_DELETE=true` | not allowed |
| OpenAI blocks, which change a key's permissions | `KEYLL_OPENAI_BLOCK=recorded-scopes` | not allowed |
| The watcher's own credential | always | never blocked |
| Keys the provider can't switch off (ElevenLabs personal keys) | always | alerts only |
| Callers without a key that can be switched off (Amazon Bedrock: roles, users without a long-term key) | always | alerts only |

Restores are limited too. A restore only undoes a block this watcher made, for the incident that made it, and puts back exactly what the key had before: on Google Cloud the saved restrictions, on OpenAI the saved permissions, on Anthropic, OpenRouter, ElevenLabs and xAI the key's previous state, on Amazon Bedrock the user's keys that were active. If someone changed the key by hand in the meantime, the watcher keeps their change. If they switched it on and it was switched off again later, it stays off.

If the provider's answer to a block gets lost, the watcher looks at the key again. If the key is off, it keeps its record and reports the block. If the key is still on, it drops the record. If it can't tell, it keeps the record and says that it isn't sure.

On Google Cloud the record of a block is on the key itself, so it can be damaged there or outlive the watcher that wrote it. Where the watcher can't tell what a key had before, it changes nothing: it doesn't restore a key whose saved restrictions are missing or can't be read, and it doesn't block a key that already has a block's restrictions without the record. If someone changed a key after a block and the old marker stayed, the watcher can block it again, and then saves the restrictions that person set.

OpenAI blocks need the opt-in because OpenAI's API never says what a key's permissions are, and an empty permission list means all of them. With `KEYLL_OPENAI_BLOCK=recorded-scopes`, the watcher only blocks a key whose current permissions are in your organization's audit log (turn audit logging on). It saves those permissions in its ledger, sets the key to read-only, and writes back exactly what it saved on restore.

## How commands are verified

A command is a signed JSON payload for one action on one key. The watcher accepts it only if all of these hold:

1. The Ed25519 signature checks out against a trusted key: one in `src/trusted-keys.mjs`, or one you add with `KEYLL_PUBLIC_KEYS`.
2. It's version 2, addressed to `keyll-watcher`, of type `command`.
3. Its workspace ID and watcher ID are yours (`KEYLL_WORKSPACE_ID`, `KEYLL_WATCHER_ID`).
4. The action is `block` or `restore`, for a key the provider lists now, and the key's ID matches.
5. It was issued no more than two minutes in the future, hasn't expired, and was valid for 15 minutes at most.
6. Its sequence number is higher than the last one used for that key (Google Cloud, stored on the key) or for this watcher (other providers, in the ledger). A verified command uses up its number whether it runs or not.

Then the local rails apply. Anything rejected is reported back with the reason, and the key isn't touched.

Keyll's signing keys can rotate: a new key is added to `src/trusted-keys.mjs` in a release before Keyll signs with it, and the heartbeat tells Keyll which keys each watcher trusts.

## What stays on your machine

- **Google Cloud: nothing.** A block's record lives on the key itself, in annotations: the incident and command that blocked it, when, the key's previous restrictions, and the last command's sequence number. The watcher can run as a stateless job.
- **Anthropic, Amazon Bedrock, OpenAI, OpenRouter, ElevenLabs, Resend, xAI: a ledger** in `KEYLL_STATE_DIR/<provider>-ledger.json` (mode 600), because their keys can't carry a marker. It holds the keys this watcher blocked and for which incident, the time of each recent block (for the hourly limit), the last command's sequence number, the watcher's own Resend key, the hashes of the ElevenLabs keys it has seen, the callers seen on Amazon Bedrock and the IDs of the keys a block switched off, and for OpenAI each blocked key's previous permissions, which never leave your environment. Keep it on a volume. If it's lost, Keyll can no longer restore a key this watcher blocked; you'd turn it back on in the provider's console.

Nothing else is kept between runs. Usage history lives with Keyll.

## Install

The Keyll dashboard's Connect page gives you the exact commands, with your workspace and watcher IDs.

**Google Cloud**, as a private Cloud Run service in your project, with `gcloud` signed in as an owner:

```bash
./install.sh --project my-app-prod --region us-central1 \
  --keyll-url https://app.keyll.cloud --workspace-id <workspace id> --watcher-id <watcher id>
```

The script lists every change and asks first. It creates the custom role and service account above, stores the watcher token in Secret Manager (it asks for it, hidden), builds this directory with Cloud Build, and has Cloud Scheduler call it every minute. Only the `keyll-scheduler` service account is let in, plus whoever has owner or editor rights in the project. To run it on your own servers instead, add `--target onprem`: see [deploy/README.md](deploy/README.md). `./uninstall.sh` removes everything it created, and says so if something couldn't be removed.

Cloud Build needs the Cloud Run Builder role to build the watcher, and many projects don't have that set up. The script then asks before it grants it.

**What Cloud Run costs.** Google bills you for the time a run takes, by the 100 ms, for 0.5 CPU and 512 MiB. A run usually takes 2 to 4 seconds, which is $1.20 to $2.40 a month in us-central1. The free tier covers runs of up to about 8 seconds, unless other projects on your billing account already use it up. Some regions cost more. Cloud Scheduler is $0.10 a month after three free schedules. (Google's list prices, December 2026.) Versions before 0.3 ran as a Cloud Run job for about $45 a month: [move yours](UPGRADING.md#from-02-to-03-on-google-cloud).

**The first minutes.** Google can take 7 minutes or longer before a new service account may call the service. `install.sh` waits up to 10 minutes for the first scheduled run, and tells you if it's still not there.

**One run at a time.** The service has one instance that takes one request, and Cloud Scheduler doesn't start a call while another is open. A run that takes longer than 50 seconds is stopped. A run with errors answers with an error, so Cloud Scheduler shows it as failed, and the service's log says why.

**Anthropic, Amazon Bedrock, OpenAI, OpenRouter, ElevenLabs, xAI**, with Docker on any server:

```bash
cat > keyll-watcher.env <<'ENV'
KEYLL_PROVIDER=anthropic
KEYLL_URL=https://app.keyll.cloud
KEYLL_WORKSPACE_ID=<workspace id>
KEYLL_WATCHER_ID=<watcher id>
KEYLL_TOKEN=<watcher token>
KEYLL_SCOPE_LABEL=acme-claude
KEYLL_MODE=dry-run
ANTHROPIC_ADMIN_KEY=<an admin key made for the watcher>
ENV
chmod 600 keyll-watcher.env
docker compose -p keyll-anthropic -f deploy/docker-compose.ai.yml up -d --build
```

For OpenAI use `OPENAI_ADMIN_KEY`, for OpenRouter `OPENROUTER_MANAGEMENT_KEY`. Each can also come from a file: `ANTHROPIC_ADMIN_KEY_FILE` and so on. **Resend** works the same way with `RESEND_API_KEY` and `deploy/docker-compose.resend.yml`.

Every install starts in dry run. When you're ready, set `KEYLL_MODE=enforce` where the watcher runs. The Keyll dashboard can pause blocking, but it can't turn it on.

## Without Keyll

`status` lists your keys and which ones this watcher has blocked. `restore` undoes this watcher's block of one key. Neither needs Keyll.

```bash
# Google Cloud, with your own login:
GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token) GCP_PROJECT=my-app-prod node bin/keyll-watcher.mjs status
GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token) GCP_PROJECT=my-app-prod node bin/keyll-watcher.mjs restore maps-key

# The other providers, inside the container, so the ledger is there:
docker compose -p keyll-anthropic -f deploy/docker-compose.ai.yml exec keyll-watcher node bin/keyll-watcher.mjs status
```

## Settings

| Variable | Default | |
|---|---|---|
| `KEYLL_URL` | none | Keyll's address. HTTPS only. |
| `KEYLL_TOKEN` | none | The watcher token from the dashboard. It only lets the watcher report; it can't change anything. |
| `KEYLL_WORKSPACE_ID`, `KEYLL_WATCHER_ID` | none | Commands for any other workspace or watcher are rejected. |
| `KEYLL_PUBLIC_KEYS` | none | Extra trusted signing keys, comma separated, base64 SPKI. |
| `KEYLL_PROVIDER` | `gcp` | `gcp`, `anthropic`, `openai`, `openrouter` or `resend`. |
| `KEYLL_MODE`, `KEYLL_PROTECTED_KEYS`, `KEYLL_MAX_BLOCKS_PER_HOUR`, `KEYLL_ALLOW_DELETE`, `KEYLL_OPENAI_BLOCK` | see above | The local safety rails. |
| `KEYLL_STATE_DIR` | `/var/lib/keyll` | Where the ledger lives. |
| `KEYLL_SCOPE_LABEL` | the provider | A name for the account, shown in Keyll. |
| `GCP_PROJECT`, `GOOGLE_APPLICATION_CREDENTIALS` | none | Google Cloud outside Cloud Run. See [deploy/README.md](deploy/README.md). |
| `ANTHROPIC_ADMIN_KEY`, `OPENAI_ADMIN_KEY`, `OPENROUTER_MANAGEMENT_KEY`, `RESEND_API_KEY` | none | The provider credential, or `…_FILE` with a path to it. |
| `KEYLL_REQUEST_GAP_MS` | 200 to 350 | Milliseconds between calls to the provider. |

The watcher also limits what Keyll may ask it to read in one run: at most a day of minutes, 35 days of hours, 31 days of costs, and activity for 10 keys. Calls to a provider are spaced out, and a 429 or 503 is retried up to four times, waiting as long as `Retry-After` asks (up to 30 seconds).

Upgrading from version 0.1: see [UPGRADING.md](UPGRADING.md).

## Tests

```bash
npm test
```

The tests run the watcher against local stand-ins for each provider's API, in `test/emulators/`, with a fake Keyll that sends good and bad commands. No test calls a real provider.
