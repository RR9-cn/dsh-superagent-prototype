# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **Optional:** a Feishu bot for chat requests and local DSH execution.
- **DingTalk and local Codex:** the DingTalk listener receives requests, and Tickets run in Codex Desktop through the built-in Codex Desktop client. See [Direct Codex Desktop execution](#direct-codex-desktop-execution).

Plugin configuration holds the state directory and machine limits. Use the panel for everything else: Sources for channel accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Both presets run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads. Account wrappers choose the agent's credentials by default; they do not isolate the process. A worker can execute programs by path and read the operator's home directory. For isolation, use a dedicated OS account containing only the agent's credentials.

## Prerequisites

- Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+ and tmux
- For repository-based workers, a local Git checkout which the prepare command can use to create worktrees. Install `git-lfs` when the checkout uses Git LFS.
- A model provider configured for DeepSeek Harness. Every DSH judgment (DingTalk routing, follow-up, acceptance and the nightly matter review) uses the main Session's current provider, model and reasoning effort, or the profile's default before the main Session's first request; switch the model in the main Session to change them.

Direct Codex deployments evaluate explicit DingTalk candidates in isolated sessions. These use the main Session's current model. Set `dingTalkIsolatedRouting: false` and reload the deployment to route explicit DingTalk candidates through the main Session again.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot

## Optional Obsidian memory

Set `memoryVaultPath` on the `dsh-superagent` profile entry to the absolute path of a dedicated Obsidian vault. Initialize a new vault with `.obsidian/`, `short-term/`, `long-term/entries/`, and a `.superagent-memory-v1` file containing `SuperAgent Memory v1`. The plugin opens only the configured directory. It reads Markdown directly, including while Obsidian is closed. Obsidian stores explicitly saved orchestration lessons and the optional project catalog. Current ticket notes live in SQLite and appear on the panel overview. The DSH calibrates them at 02:00 Beijing time using the existing effect queue. DSH removes the legacy generated Markdown matter index and item pages from the Vault.

The main Session can read current matters and recall verified orchestration lessons. A completed ticket can be cited when explicitly saving a lesson. An optional `long-term/projects/<id>.md` catalog can record a workspace, summary, keywords, and source references for routing and delegation. Project matches are hints for the current decision. SQLite remains authoritative for operational state. For an existing profile, reload DSH after setting the path.

With an authenticated DingTalk profile and a configured Vault, direct Codex deployments query DingTalk for conversation memory every five minutes from 09:00 to 21:00 Beijing time by default. Live message reception continues overnight. Set `dingTalkMemoryPull: false` to disable readback. The persisted cursor catches up in bounded windows within the current day’s polling hours after a restart. A poll-only signal with a verified quote, unique full title, or full ticket ID in the same conversation is linked to the open ticket when Policy still authorizes it. The main Session can review that linked evidence and continue the existing assignment or record explicit requester confirmation when eligible. Repeated reads and later delivery of the same source message use the original message ID to prevent redispatch.

With `codexProjectPaths` configured, the main Session can read current local Codex activity on demand. The source reader uses the local Codex home independently of the Codex Desktop relay and DingTalk readback.

## Direct Codex Desktop execution

Set `codexProjectPaths` to authorized directories and the existing `dingTalkCli` and `dingTalkProfile` for intake. Saved local Codex projects anywhere under those real paths become available for routing as soon as Codex Desktop lists them. A project can also be configured as its own root. With these settings the runtime routes new admitted tickets directly to Codex, using the project from Codex Desktop's live roster.

DSH reaches Codex Desktop with the Codex Bridge client vendored in `vendor/codex-bridge` (MIT, from codex-mcp-bridge; see its `NOTICE.md`), in its own process. Codex Desktop needs the `codex-native-relay` MCP server registered once with a bootstrapped relay thread. **Settings → Connections** shows where the relay starts from and can point an existing registration at `vendor/codex-bridge/src/mcp-supervisor.mjs`. It changes only that entry's `args` in `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`), keeping its Node runtime and environment. Reconnect `codex-native-relay` in Codex, or restart Codex once running tasks finish, for the change to apply. The same page edits `codexProjectPaths`; saving restarts DSH.

`codexBridgeNode` and `codexBridgeLauncher` remain accepted: when both are set, DSH keeps using that external Bridge MCP server instead of the built-in client. Remove both to switch. An explicitly linked existing chat can be used when it is in the same verified workspace. Later inputs on the ticket retain its chat binding. Tickets accepted under the retired HiFox executor end on startup and remain readable as history. Profiles may keep the retired `hiFox*`, `dingTalkConversationId`, `dingTalkRepliesEnabled` and `dingTalkClarification*` keys; nothing reads them.

Codex results require a correlated turn and a structured completion report with evidence. Uncertain writes stay in reconciliation. The normal read/write loop uses Codex Desktop through its native relay. Ending the DSH ticket stops further dispatch; use Codex Desktop if a running turn also needs interruption. This profile leaves automatic DingTalk replies disabled.

The DingTalk listener sends group messages, incoming direct messages, operator self-chat messages, and verified mentions through the same intake. Direct messages the operator sends to other people go through intake too. Once DSH knows the operator's self-chat and sender ID, their card, and their entry in another message's batch, carry `operator_wrote_to_someone_else`, so the evaluation keeps them as a matter or ignores them and never takes them as a request. They also count as evidence for an open ticket's conversation. An unaddressed group message is evaluated using the configured admission policy. A verified mention can strengthen the same message's admission even if the group copy arrived first.

## Local message collection

The **Collection** tab reads the local SQLite index. DingTalk uses the existing authenticated listener and personal history command. Codex uses the existing workspace allowlist and original local rollouts. SuperAgent state changes are indexed as references in the owning SQLite transaction. Collection continues when processing is paused. By default the index is diagnostic. The opt-in DingTalk formal consumers use the authorized index as evidence for existing business paths. Set `collectionEnabled: false` in the plugin configuration to turn off the index and its reads at the next plugin load.

### Optional Jenkins test instance

Jenkins collection is disabled by default. This example leaves the test instance disabled.

```yaml
jenkins:
  instances:
    - id: acktest
      name: 测试环境
      environment: test
      url: http://ci-acktest.fshows.com:8888/jenkins/
      allowHttp: true
      enabled: false
      discovery: local-repositories
```

While disabled, scheduled and manual collection skip repository discovery, credentials, and network access. The test instance uses `DSH_COLLECTION_JENKINS_ACKTEST_USER` and `DSH_COLLECTION_JENKINS_ACKTEST_TOKEN` from the host's managed secrets. The dedicated account needs read access to the Job configuration, build projection, and console evidence. HTTP is permitted only for the exact test URL above with `allowHttp: true`. Basic credentials and build data travel without encryption on that HTTP connection. The adapter rejects redirects. Production is outside the current instance configuration. Existing opt-in `jenkinsCollection` configurations retain their separate HTTPS-only connection and legacy secrets.

Discovery reads Git origin metadata under configured `codexProjectPaths`. Without those paths it uses `~/coding` and `~/.codex/worktrees`. It queries only candidate Job paths from company Codeup repositories, gives the seven verified Storemate names priority, and requires matching GitSCM. Other same-name bindings and Codeup aliases require a locally available commit witness. Git checks never fetch missing objects. A removed local repository, SCM mismatch, or denied Job is hidden after the next scope check. Cached Job grants expire after five minutes and are re-established after a restart.

At most five candidates are checked per pull. Each bootstrap starts with the latest 20 builds per Job. Running builds are checked at 30-second intervals when scheduled, and idle Jobs are checked every two minutes. Live metadata is checked before background evidence.

All Jobs on the test instance share a persistent 30-second background admission budget. A window admits up to two history pages, two completed-build evidence tasks, and one running-build console task. That bounds the optional requests to ten, including tail retries and changeset requests. Jobs rotate through the budget. Manual pulls and restarts reuse the existing budget, and queued work resumes in later windows. Bootstrap projections and live metadata checks use the normal polling limits. A large console may require a bounded tail request. Available evidence is stored as selected fields and offsets. Raw configuration, consoles, change messages and paths are discarded. Job parameter values are requested only when the configuration exposes a single recognized `BRANCH` definition.

The collection surface charts checked periods and known gaps. Earlier history, unreturned source records, and intervals without evidence remain unknown. No attachment downloads are made. Historic records and cursors stay in the local state database when collection is turned off.

Codex delegation evidence is enabled with Codex collection. The collector indexes new evidence alongside messages and fills the last seven days in idle slices using a separate cursor. Set `DSH_COLLECTION_CODEX_DELEGATIONS=0` in the host environment before startup to stop evidence collection and hide the panel entry. The stored evidence remains available for reuse when the feature is re-enabled.

## Draft tickets

A DingTalk message that aligns a future task without asking SuperAgent to start it, such as a question, scope, plan, owner or decision, becomes part of a draft ticket. The main Session appends it to the related open matter listed on the candidate card, or starts a new one, and records only decisions and questions the message states. A draft never runs or sends anything; it appears under 在留意的事 in Mate. When an explicit request starts it, the new Ticket carries the draft's background to Codex as a note marked as reference, and the draft is bound to that Ticket. A manual routing decision stays on the Eval page and no longer counts as a system problem.

## DingTalk notices

With direct Codex configured, the runtime tells the operator about their Codex Tickets in their own DingTalk self-chat, sent through the configured DWS profile with the AI badge. It sends one notice when a Ticket is created, when it enters a stage that needs a person (a question, review, failed acceptance, failure, blocker or undelivered input), for each reminder, and when it completes. Every notice starts with `【SuperAgent】`; the listener and the DingTalk memory pull ignore those messages, so a notice never becomes a request. The operator's reply that quotes a notice reaches that notice's Ticket directly, without Eval, as the operator's verified follow-up. For a Ticket that started in the self-chat, it counts as if it quoted the original request. Each notice after a Ticket's first quotes the Ticket's latest message in the self-chat, whether its original request, the operator's last reply or its previous notice, so every Ticket keeps its own reply chain when several run at once. Each notice uses an idempotency key, so a resend after a lost response delivers at most one message. A short reply to a notice that only says to stop, such as 「不用做了」, 「算了」 or 「取消」, from the operator in the self-chat stops that notice's Ticket directly, without Eval, and a last notice confirms the stop. A longer reply, such as 「算了，先改成只查测试环境」, reaches the Ticket as usual.

## Gmail ticket notifications (optional)

Gmail is off while `gmail-delivery.json` is absent from the state directory; DingTalk notices replace it in the standard profile.

The runtime sends a `[SuperAgent] [工单]` email when DSH creates an authorized ticket and replies in the same Gmail conversation after the ticket completes. Both events work across sources and execution targets, using the same Google account as sender and recipient. Both emails carry the title, ticket ID, original description, scope, source and execution target when available. Completion emails also carry the ready result summary. To filter results, match `SuperAgent 工单成果回执` in the body along with the sender and the `[SuperAgent] [工单]` subject. Gmail can apply the result label without putting that reply in the inbox. The creation message remains in the inbox until it is archived. Tickets without a recorded creation email can begin with a `[SuperAgent] [成果]` message. If Codex needs manual acceptance or automatic acceptance fails, the runtime replies in the same conversation with the review summary or failure reason and points the operator to the Mate note. Automatic acceptance sends the completion directly. The review update does not match the completion filter. On startup the runtime also queues this update for open Codex tickets already awaiting manual acceptance or intervention after an acceptance failure, with a known Gmail conversation.

A Codex Ticket that waits for a person, such as for review or after a failure, and stays unchanged for four hours gets one reminder. Mate shows a bubble that stays until it is closed or opened, and Gmail replies in the ticket's conversation when one exists. Any change to the Ticket starts the four hours again. A Ticket waiting on someone else is reminded once its promised time passes, or a day after the wait began without one; the reminder counts the messages in its original conversation since then. **Wait another day** in Mate moves that time a day later. Reminders go out from 09:00 to 21:00 Beijing time; one that falls due overnight waits for 09:00.

For a single account, set up [Google Auth Platform Personal mode](https://support.google.com/cloud/answer/15544987) with a Desktop app OAuth client. Enable Gmail API in the same project. From the repository checkout, run:

```sh
node scripts/authorize-gmail.mjs /path/to/desktop-oauth-client.json /path/to/dsh-state-dir '<DingTalk open ID>'
```

If Google APIs require a network proxy on this machine, append its HTTP or HTTPS URL to the command. The Gmail sender uses the same proxy. Open the printed authorization URL and confirm the destination shown in the terminal. Google sign-in verifies your address and grants offline `gmail.send` access. The script writes `gmail-delivery.json` with mode `0600` in the state directory. External apps in Testing can issue refresh tokens that expire after seven days. Personal mode supports ongoing use by the account that created the client. Once the updated runtime is running, it reads this file when it queues and dispatches eligible ticket notifications. To disable delivery, move the file out of the state directory. Queued delivery remains suspended until credentials for the original recipient are restored, or is discarded if a different recipient is configured.

Gmail acceptance is recorded in SQLite with the returned message ID. The queue retries definite rejections and token or network failures before the send starts. A send with an uncertain outcome is held without another POST. Home health includes a Gmail `rfc822msgid:` search for checking the outcome in Sent. A mail problem leaves the ticket's acceptance intact.

To enable replies, run the same authorization command with `--replies` to add `gmail.readonly`. The runtime tracks Gmail history and reads message bodies only for sent replies from and to the authorized account whose `In-Reply-To` matches a known ticket email or a previously accepted reply in the same Gmail conversation. The original Codex ticket and its initial mandate are retained, including after manual acceptance. Verified requester replies follow the shared authorization rule for explicit follow-ups and can direct additional work in the same Codex session. This reply path is scoped to the operator’s own explicitly admitted DingTalk direct-chat Codex tickets. DSH verifies the original owner and current policy again. The first poll reconciles eligible result receipts already recorded in the local state. Gmail replies are read about every 30 seconds while the desktop runtime is active. The app takes the newly written plain text and leaves archived status, labels, and read state to Gmail. If the assignment continued from Gmail, its completed result replies to the latest accepted Gmail message from that work cycle. The first creation receipt records the Gmail conversation and subject. Delivery reuses that conversation and verifies it in the send receipt. Tickets that already had a conversation before this support can continue there. Another reply to the new result reaches the same ticket.

## Accounts

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.2.1-rc.3
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

The pinned version above is public; other versions must satisfy `engines.dsh` in `package.json`.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu, also enable the `dsh-superagent-feishu` entry there. The `webserver` entry sets the panel's port.

| Key | Required | Meaning |
| --- | --- | --- |
| `repositoryPath` | no | Absolute path to a local Git worktree whose committed HEAD can be read during admission. |
| `dreamingOpenVikingCli` | no | Legacy setting accepted when loading old profiles. Configure `openVikingCli` in the separate `dsh-dreaming` plugin. |
| `dreamingAutoMaintenance` | no | Legacy setting accepted when loading old profiles. Configure `automatic` in the separate `dsh-dreaming` plugin. |
| `stateDir` | yes | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work`. Back it up before upgrades |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` in tmux session `dsh-superagent`, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process or touch other tmux sessions.

`status` prints process ids, health and setup problems. For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores logs and control files under `.artifacts/`:

- Startup logs: `dsh-superagent-<profile>-<date>-<time>-<pid>.log`, where the pid belongs to the script. The newest 20 are kept.
- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL printed in the log, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

## Settings

Setup must succeed before polling or work starts. Home lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** For Feishu, set the bot CLI, the chats it may receive, each chat's listen mode, and whether direct messages are enabled. The DingTalk pilot's listener state is visible separately from the DSH receiver state on Home.
2. **Policy.** Add the allowed requesters for each source. Feishu can sync its allowlist from a configured chat.
3. **Execution.** Set the directory root and, if a local checkout is needed, an optional prepare command. For example:

   ```sh
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" HEAD
   ```

   List any operational commands workers should not invoke by name as blocked commands.
4. **Prompts.** Set the team's delivery requirements and the commit identity for repository work.

### DingTalk listener

With direct Codex configured, the plugin starts the DingTalk listener when the DingTalk source is enabled and DSH processing is active. The listener subscribes to incoming group and direct messages for the DWS profile. Ordinary group messages supply conversation context. A verified group mention or an incoming direct message can enter routing. Home shows the listener only when it is not listening, with **Start DingTalk listener**. Automatic DingTalk replies stay off; results reach the operator through Mate and the optional Gmail notifications.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1`. The host must be `127.0.0.1:<port>` or `localhost:<port>`. Missing headers or an `Origin` from another site receive 403.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` and `feishuProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` with local repository and Feishu details once setup resolves them; the DingTalk listener state under `dingTalk.listener`; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; and `masterId` |
| `GET collection?source=&offset=` | Coverage, collection health, record counts and a page of source logs |
| `GET collection/records` | Current record versions by occurrence time. Optional filters are `source`, `group` (conversation, thread or job), `work`, `build`, `from`, `to`, `offset` and `limit`. Times are Unix milliseconds. Pass `after` to read added versions by local sequence |
| `POST collection/check`, `POST collection/readback` | Accept an optional `source` in a JSON object. Run independent connection checks or source scans and return updated status |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `GET dingtalk/listener` | Live DingTalk subscription state and any diagnostic. `GET state` includes the same listener state under `dingTalk.listener` |
| `POST dingtalk/listener/start`, `POST dingtalk/listener/stop` | Starts or stops the managed subscription and returns its state |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `feishu`, `history` | Source polling, events and history recovery |
| `sync:<source id>` | Allowed-list synchronization |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:feishu`: `{"enabled": true, "config": {…}}`. The config has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`.
- `policy`: `{"rules": […], "sources": {"feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. An admission row is keyed by chat ID, `other` or `direct`. An unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds`, `stepCountdownSeconds`, `followDailySteps` and `followDailyJudgments`.
- `executor`: `maxWorkers`, `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing the Feishu CLI runs its setup check first. A failed check returns 400 with details in `setup`. A successful account change can return `restarting: true`. Read a fresh revision after restarting.

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup prepares the worker environment and checks the Feishu bot if configured. A Feishu setup failure affects the Feishu source. With direct Codex configured, the plugin also starts the Codex executor and the DingTalk listener.

The process environment that setup writes:

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: `lark-cli` runs the bot's CLI and blocked commands fail. A shim removes its own directory from `PATH` before it runs its target.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It defines Git LFS filters and prevents interactive credential prompts. Configure an explicit commit identity for work that needs commits.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Try it

From an allowed Feishu account, mention the bot in a configured chat and check Work for the resulting Ticket. From DingTalk, send an actionable group mention or direct message and check the Ticket for its Codex thread and turn.

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Back up `<stateDir>/orchestrator.sqlite`.
3. Run `git pull && pnpm install && pnpm build`.
4. Run `scripts/dsh-superagent restart` and inspect its status.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

Existing GitHub tickets remain readable, and open work from the retired source is stopped on upgrade. Review any saved prepare commands and prompt overrides that refer to removed GitHub variables or CLI tools before using them for local workers.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Agent presets

The worker and router presets move shell commands to the background after 5 seconds. A Session cannot load without its preset. Keep the `dsh-superagent-worker` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Install a DeepSeek Harness version within the `engines.dsh` range |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. |

### Follow-up consumption diagnostics

Set `followConsumerEnabled: true` in the local DSH machine configuration to enable the DingTalk shadow consumer (default false). Set `followConsumerPush: false` to exercise restart and minute polling without commit notifications (default true). Requires enabled DingTalk collection and existing direct Codex configuration. Diagnostics appear under Collection and do not execute judgments or actions.

### Optional DeepSeek account fallback for isolated reviews

The default is off. To opt in for a desktop state directory, create a private file named `review-account-fallback` directly under that directory with the single line `inferoute-timeout`. Remove it to disable future switches. This permits the same review input to be sent to the signed-in DSH DeepSeek account (`deepseek-account/deepseek-flash`) when the primary inferoute request reports a structured TIMEOUT. This applies to isolated intake, follow-up, acceptance and matter reviews, including replays using those methods. It does not change the main session or the global model, and does not requeue past decisions. The original result tool loses its submission binding before a fresh isolated session starts. Only one fallback is attempted per review, within the original deadline. Rate limits and permission failures do not trigger a switch. If the fallback also fails, the normal unavailable or retry handling applies.


### DingTalk formal collection modes

The default is `legacy` for both `discoveryMode` and `followMode`. `shadow` records diagnostics without replacing business decisions. `live` selects the collection-backed consumer. The existing `followConsumerEnabled` and `followConsumerPush` remain compatible.

For a staged rollout select `followMode: live` with optional `followLiveWorkIds` (work IDs), and then `discoveryMode: live` with optional `discoveryLiveConversations` (native DingTalk conversation IDs on the configured connection). An empty list selects the entire configured connection or eligible work set. `discoveryMatterEnabled` is independently false by default. It enables ordinary group review and source-backed independent matter creation in the selected discovery scope when both formal consumers are live. Work in a selected conversation follows all its authorized conversations through the formal follow consumer to avoid concurrent legacy decisions. Discovered matters may record evidence and progress but require an explicit handoff to execute. Explicit controls continue to use authenticated real-time handling.

Switching back to legacy retains the formal ledger for diagnostics and reconciles positively admitted discovery inputs against the current authorized source before passing them to the old intake. Unverified inputs remain visible for reconciliation. Do not enable live in a production profile until its model route, batch checkpoints, rollback and permission transitions have been validated in isolation and with natural messages.

### Codex message consumption

For a fresh state database, Codex ticket and linked-matter follow-up use the collection-backed consumer by default (`codexConsumptionMode: live`). The optional `shadow` mode routes and records candidate turns without changing the legacy operator follow-up; `legacy` retains the original operator watcher for explicit comparison. Legacy and shadow comparison require a pristine separate database after live ownership has been established. The runtime rejects a live-to-old mode change in the same store. A disabled or unavailable collection does not authorize live follow-up.

`codexDiscoveryEnabled: true` enables discovery of continuing work in new composer turns after an independently persisted enablement waterline and timestamp. The default is false. `codexDiscoveryApply: true` additionally permits source-backed independent matter creation or association; the default records candidates only. Discovery does not dispatch work. Matched delegation relationships are candidates, with no automatic inheritance of authority or acceptance.

The live watcher uses collection revisions, a durable subscription epoch and a delivery receipt per target and turn revision. Bridge dispatch and real-time busy checks continue to consult the original execution interface. The read-only evidence adapter validates account, scope, file identity, turn version and authorized ticket before retrieving bounded redacted tool output. The collection page lists mode, target subscriptions, delivery status and recent dispositions. Manually reading back Codex requeues failed deliveries and discoveries in the current authorized generation.
