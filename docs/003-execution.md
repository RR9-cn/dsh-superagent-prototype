# 003 Execution

> **版本说明**　当前事项模式先读文末「事项协议 v2（工作区）」和 [授权约束](002-authorization.md)。正文保留的旧版 Eval、订阅直达 Worker 等流程用于追溯历史。确认当前行为时，从 Runtime 的实际注册入口核对。

This document follows an accepted Ticket through execution, delivery and recovery. It builds on [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| person / review | The latest Report is `ready`, or the Codex turn finished with a `review` report and there are no inputs awaiting delivery | Awaiting review |
| person / blocked | The latest Report is `blocked`, and no person's message reached the Ticket since | Blocked |
| person / failed | The latest Report is `failed` from execution, and no person's message reached the Ticket since | Execution failed |
| person / acceptance_failed | Automatic acceptance reports `failed` with `origin: acceptance`, and no person's message reached the Ticket since; historical acceptance reports without an origin use their original `自动验收未通过` prefix | Acceptance failed |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting`, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`.

Execution failures and automatic acceptance failures retain the same retry hold in the Engine, but the Report's `origin` distinguishes them for display. The panel and Mate show `执行失败` for the former and `验收未通过` for the latter. The legacy summary prefix is used only to display acceptance failures recorded before `origin` was persisted.

Mate allows the local person to confirm completion of a displayed `person/review` result. For `person/acceptance_failed`, the person can explicitly override automatic acceptance after reviewing the result and entering a reason (1–350 characters). The endpoint checks the displayed ticket revision, refuses undelivered inputs, and records a human completion with the reason; the failed acceptance Report remains in the Assignment history. An ordinary `person/failed` execution failure cannot be accepted this way. No automatic review failure is overridden without a person's action.

For `person/answer`, Mate lets the local person answer the displayed question or stop the Ticket. The answer endpoint checks the displayed revision, stores the answer as a person's Trigger from `mate`, and delivers it to the existing Assignment as an Input. It is a verified follow-up whoever requested the Ticket, because the operator directs every Ticket (see `docs/002-authorization.md`). The question is then cleared, so the Ticket no longer waits for an answer. Stopping ends the Ticket as stopped by a person, as on the panel.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

A direct Codex assignment is observed through its bound thread and exact dispatched turn. When the executor observes a newly completed turn, it queues an acceptance effect that reads the original local Codex rollout by thread and turn ID. The bridge is not needed to read acceptance evidence. An exact standalone test request can be verified against its recorded command and exit code. Other requests can receive one isolated model review that must quote the original requirement and same-turn tool output. Verified passes record `ready`; observed mismatches record `failed`. Missing, conflicting, or unavailable evidence stays Awaiting review with the gap in the ticket. The requester can confirm completion through the existing confirmation flow. A failed turn reports Failed, and interrupted or cancelled turns report Blocked. In-flight legacy dispatches still accept a valid structured receipt. On startup, DSH resumes already queued acceptance effects. Old reports can be reconciled from the original local turn without starting acceptance or sending another message.

## The Executor

Each Ticket gets an Executor Session named `worker-<ticket id>` and a directory named after the Ticket's short name. Directories are created under the configured execution root, which defaults to `<stateDir>/work`.

Executor Sessions run commands without approval as the operator's OS user. Their `dsh-superagent-worker` preset contains the tools needed for work and moves foreground shell commands to background jobs after 5 seconds. This lets a worker receive new messages at the next step instead of waiting for a long command to finish.

The main Session uses `dsh-superagent-router`, with the same 5-second shell and job-wait limits and a smaller tool set for routing. Sessions retain the preset selected at creation. Worker subagents use DeepSeek Harness's `standard` preset.

### Background work and worker slots

When a turn ends with shell jobs or subagents still running, the Ticket keeps its worker slot and stays working. It is not reported as waiting, and the main Session receives no waiting report. A completed job or subagent wakes the Executor with its result in the same slot. Once a turn ends with no background work, the Executor reports waiting normally.

After each turn, background work has at most 30 minutes to finish. At that limit, shell jobs are killed and the Ticket is reported waiting. The report includes the Executor's last words and which jobs were killed or subagents remain active. Subagents are allowed to continue. The Executor reads killed-job results on its next turn.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after any `blocked` or `failed` Report.

At handoff, subagents stop. Shell jobs, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the 30-minute limit, including after later turns. Their completion does not wake the Executor; it reads the results on its next turn.

A person can also start a turn by writing directly in the Executor Session. Its background work follows the same rules.

When an Assignment ends, its shell jobs are killed without waking the Session. Its subagents are released, and any completion turns they wake are dropped. The replacement Assignment and its waiting Inputs start after that shutdown finishes.

Stopping or restarting the plugin inside the DeepSeek Harness process uses the same shutdown path. Inputs not yet taken into Session history are retained. Shutdown waits up to 10 seconds for each worker's background work; a process restart ends that work outright. An Assignment interrupted while busy restarts with a recovery note.

Worker subagents, including nested ones, use DeepSeek Harness's `standard` preset with the worker's permissions. They retain only the worker's allowed work tools, and lose those tools when the Ticket ends. Under `standard`, a shell command moves to the background after 60 seconds. A subagent's jobs are killed when it ends.

### Preparing a Ticket directory

Before the first Assignment, if the Ticket directory does not exist, the prepare command runs once with `sh` in the execution root. It has ten minutes to finish. Without a prepare command, the worker starts in an empty directory.

A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries preparation again. A typical command uses `git worktree` to create a checkout. A pull request belongs to the Ticket when its branch's last path segment matches the Ticket's short name.

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. It also holds the slot throughout an active turn.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket.

### Execution variables

The prepare command and Executor instructions receive the same execution variables. The command reads environment variables; the Executor reads their values and descriptions in its prompt. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | The Ticket's directory, short name and id |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |

Ticket-specific values come from its directory and originating Trigger. Other values come from the current deployment settings. Only the panel can change execution environment settings; text sent to the main Session cannot change the configured shell command.

Workers reach Feishu through the bot's `lark-cli`. Blocked commands fail when invoked by name.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path.

## How a Ticket ends

- **Ready without a pull request:** a `ready` Report ends the Ticket as completed.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends without a message, unless a matched rule asks for one, and a person's later message on its Threads resumes it.
### Codex execution

A Ticket routed to Codex binds to one Codex Desktop thread in a verified local workspace. DSH saves each dispatch before it calls Codex Desktop and follows the dispatched turn. When the turn ends, DSH checks the result against the tool records of every turn of that chat since the Ticket started, read from the chat's local rollout, together with what the operator typed there, before it records a result. Missing evidence keeps the Ticket waiting for a person's review.

The rollout also says who started each turn. A turn the operator typed in the chat's composer means they are working on the Ticket themselves. While they worked there within the last ten minutes, DSH sends the chat no new inputs except the requester's own follow-ups, sends no DingTalk notice for a new person stage, and counts a reminder's four hours from their last turn. New inputs also wait until none has arrived for 45 seconds, or 10 seconds for the requester's follow-ups, so a burst goes to Codex as one turn. Once the operator has stopped for ten minutes on a Ticket waiting for review, DSH checks the whole chat once more; a pass completes the Ticket, any other outcome leaves it as it was. When it needs an answer from the requester, Codex ends its answer with a `DSH_QUESTION` line, and the Ticket waits for that answer as a person's question. When the next step depends on someone else, Codex ends its answer with a `DSH_WAITING` line naming who, what and any promised time. The Ticket then waits for a new Trigger without acceptance, and becomes a person's matter only once that time passes, or a day after the wait began when no time was promised. Tickets accepted under the retired HiFox executor end on startup and remain as history.

### Follow-ups and context Threads

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request.

An Input counts as read after the Session takes it into a step and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [002 Authorization](002-authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

Sources poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. Afterwards, messages arrive through the source’s ordinary event intake.

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input.

A passing failure of the model provider or the network, an HTTP 408, 429 or 5xx or a refused, reset or timed-out connection, is tried again first, three times with a growing backoff: a launch runs again, and a worker whose turn failed is told to go on; a failed prepare command is not tried again.

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session.

Its tools stay available, so a person can continue in the Session directly.

A launch that failed is not tried again on its own.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Available while an open Ticket is in `person / delivery`, `person / blocked` or `person / failed`: a new Assignment, which starts its worker again and takes the Inputs that wait, is the remedy for each.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and pull request.

### Restart

Running Assignments end with "host restarted" and new ones start with a recovery note that tells the Executor to check its directory, Git history and any external changes already made before repeating any outside action, oldest Ticket first.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, in which case they start again too.

Sessions, directories, Subscriptions, pending messages and the stored work below survive a restart, and so does the record of which messages each Executor Session took into its history, which a step does once it claimed them and before its model call: a message taken by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one a step claimed but a cancel or error cut off before the history counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Executor Session did not take, which a cancel or a cut-off step may have dropped; a copy still waiting in the Session, kept by a restart or persisted across a crash, is taken out before the new Assignment's first message, so the new delivery is the only copy.
### Stored work

What dsh-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The Feishu event consumer reports failures. Polling of subscribed topics keeps each failure on its Thread and skips malformed items.

### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

Feishu reports recalled or missing messages as unavailable for replies.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message to an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then.

An Eval in progress does not expire during a pause; its deadline moves later by the pause's length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.

## 事项协议 v2（工作区）

消息先按来源版本归属。归属、无需排工、待条件、已排队、已送达、待对账和已验收分别展示。待发动作引用事项决定、工单、派工、执行目标和输入批次。执行器核对授权、工作区、暂停、最近轮次与并发后先落库 unknown，再调用提供方。没有确切回执时只读对账，不重发。恢复原动作与显式重试分别处理。

等待补充的工单可以收取原范围内的证据。登录说明、复测反馈和图片不会授权新操作。等待投递的后续证据单独保留。解除等待后重算，不能用补输入绕过审批。外部用户轮次须逐轮确认相关性和版本，原问题只能依据有效证据撤下。工单验收与事项结案分开处理。事项 Worker 显式提交结案，宿主检查交付、问题、在途请求和承诺。已结案事项允许追加同题证据，需要继续时由事项 Worker 显式 reopen，未重开前禁止派工或提醒。
首次派工与主动补充均受主动程度约束。未配置与先说后做需可见回执和完整倒计时。先问我需有效确认，只提醒不投递。授权、策略或目标变化后重新核对。未知回执只对账。合并、发布只提醒。完成后只保留面板记录。
