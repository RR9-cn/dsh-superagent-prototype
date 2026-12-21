# 007 Architecture

## Main 驱动的工作循环

本节记录工作区实现。模块表也收录测试和历史辅助代码，生产入口以 `src/app/runtime.ts` 的实际注册为准。

- P0 使用[脱敏对照组](../tests/fixtures/attribution-1404.ts)固定输入、目标范围和到达顺序。既有基线与当前回放分库。无 Main 时只积累事实，不能产生新的业务判断。
- P1 归一化输入和到期事实汇入 SQLite 的 change_event。主实例通过有序的 main-card 效果合并唤醒，卡片带水位、待处理数、原文预览、话题引用和直接关联。订阅匹配只提供线索。授权变化时更新范围并隔离旧会话。重启后从未处理事实、持久化订阅和操作回执恢复。
- P2 Main 自选读取、搜索、检查目标或提交。原来的消息研判、事项排工和主动跟进不再各自调用模型。面板和 Mate 读取同一事项与工单记录。用户暂停、接管、撤权与执行结果由宿主核实。
- P3 Main 决定是否开单、补充、验收、提醒、继续或结案。报告和实际变更都由 Main 对照目标、本人追加要求及执行证据核对。证据不足或过期时保留不确定性。验收通过与事项结案分别提交。合并和发布只提醒。
- P4 `src/app/evals/replay.ts` 的 `replayCase(host, kase)` 在隔离库调用注册工具。通过 `host.transport(notice, tools, signal)` 接入模型。外部执行和展示回执使用隔离适配器。核对 error、diagnostics 中的尝试次数、失败、未完成输入和末轮缺失，以及最终事项、关联会话和工单。脚本化工具回归只检验协议和状态变化。

## 主会话复用与投递

部署目录、数据库实例、路由预设、会话协议、策略、项目范围及来源身份和权限代次共同限定恢复范围。每次启动重取写租约。同域由 Sessions.ensure 先解析原会话，只有明确缺失才创建。隔离历史时撤销旧工具和未发通知，挂起未送操作。恢复卡只提供目标、承诺、问题、证据及操作状态。个人飞书按新主会话重新绑定只读投影。

有序效果只负责唤醒。main_delivery 记录逻辑通知、请求、排队、接收、持久化、进入处理、提交和结束，main_member 逐条保留事件版本和已展示长度。恢复时对照 DSH 历史、两个收件队列和未决片段。未见的同次请求复用请求号。排队过长只告警，进入处理后超时或结束仍未决才退避，最多自动追加两次。暂停冻结计时。面板消息详情提供补处理入口。自然结束由 turn/end 的 completed 证明，短传输的 returned 仅表示回调返回。

## 工具与恢复

`changes_list`、`evidence_read`、`matters_search`、`messages_search`、`targets_list`、`targets_inspect` 和 `operations_get` 按调用时权限取证。Main 可直接结束本轮。单轮工具预算为 80 次工具调用、相同读取 6 次及约 40 万字符。模型提供方的 token 预算另计。失败或没有进展时保留未决事实并退避。

`work_commit` 每组提供 commandId、reason、expected 和 changes。策略用 expected.policy，引用的事件与已存在事项分别校验 expected.events[id] 和 expected.matters[id]。提交前复核租约、版本、目标和授权。组内失败回滚，检查拒绝原因后用新 ID 提交修订。相同 ID 和内容可复取原回执，冲突拒绝。投递另查真实回执，结果未知只对账。

`attach` 归属并消费片段，活动事项同时记录 Codex 会话。已结案事项允许 attach 和 note 追加档案，保持关闭且不新增活动会话。note 只引用。ignore 表示无关。defer 写明缺什么及唤醒条件。混合消息允许分段，未处理区间仍然待办。归属、引用、订阅都不能授予执行权限。提醒由 Main 明确提出，受本人通道、可见范围、勿扰和归档限制。

候选卡 events 最多八项。完整短文可直接提交。截断片段须补读，坐标按 UTF-16 计算。evidence_read 的 window 模式沿用 water 和 after 翻页。watch 引用同一权限范围的 conversationRef 和 related 事件。ack 只确认报告、核验或定时事件。work_commit 返回固定 result 和单独的实时 observation。新证据、同项目换题及已有工单的处置均由 Main 判断。

一个事项可以关联多个 Codex 会话。Main 用 targetRef 选择具体会话，提交和发送前均核实所选会话的归属、工作区和最新轮次。工单执行中收到 supply 或面板补充时单独排队。前一轮回执明确后按顺序复核并交给原会话，停止工单时取消未发材料。结案核对仍在处理的工单、未决投递、问题和承诺。已停止工单保留原结局。

隔离回放用 host.main 绑定独立 DSH，或用 host.transport 测工具协议。派工按项目和环境复用同一授权判定。diagnostics 分列 outcomes、matters、tickets、deliveries、requests、tools、returnedChars、pending 和 missingFinals。请求与缓存数据只来自实际 DSH 事件，传输适配器需要自行统计。核对事项目标、暂缓依据和结案状态，不能仅凭零积压验收。

## Modules

| Path | Responsibility |
| --- | --- |
| `src/executor/codex-acceptance.ts` | Native same-turn evidence, deterministic checks and validation of cited acceptance decisions |
| `src/executor/operator-review.ts` | Batches operator turns and restricts acceptance to cited evidence from selected turns |
| `src/index.ts` | The main plugin entry: reads the machine settings, starts the Runtime, and gives it the restart that a save of a Source's account uses |
| `src/deployment.ts` | The plugin `Config` and `Machine`; `resolveFeishuBot` checks the optional bot using the same subprocess service as worker shells; `SETUP_FIELDS` lists the Source fields setup reads. The code names no person, account or organization |
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, the main Session and the panel share |
| `src/policy.ts` | The Policy: the settings schemas by block, the Policy version, the gate and Mandate revalidation |
| `src/admission.ts` | The admission table's values, each cell's options and defaults, shared with the panel |
| `src/limits.ts` | The limits of the values a person sets, which the settings schemas check and the panel's fields offer |
| `src/kv.ts` | `KV`: every family of `kv` records with its key, its value's type and its owner, and the `Key` and `Family` types the Store and `SourceContext.state` take |
| `src/navigation.ts` | Opens a DeepSeek Harness Session from the panel once the host's catalog lists it |
| `src/core/model.ts` | The domain types, among them the typed Ticket and `MandateBasis`, with `threadKey`, `ticketOutcome`, `reached`, `followupOwners`, `settled`, `waitsForPerson`, `liveTicket`, `runningAssignment`, `latestAssignment` and `latestReport` |
| `src/core/ports.ts` | The ports: `Repositories`, `Policy`, `SourceScope`, `Assessor`, `Executor`, `Outbox`, and the domain events |
| `src/core/engine.ts` | The Engine, the core's entry point, and the role interfaces `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` and `EngineForExecutor` |
| `src/core/part.ts` | `EnginePart`, the base of the Engine's parts, and `EngineOptions` |
| `src/core/intake.ts` | `Intake`: source storage. Matter mode records without fan-out or standalone assessment |
| `src/core/evals.ts` | `Evals`: standalone domain fixtures only. Runtime and replay do not construct this evaluator |
| `src/core/tickets.ts` | `Tickets`: the Ticket lifecycle, the Threads a Ticket follows, Subscriptions and Inputs |
| `src/core/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports |
| `src/core/replies.ts` | `Replies`: the Engine's Channel writes |
| `src/core/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `src/core/errors.ts` | `UserError` and `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `src/core/ids.ts` | `key`: ids derived from their inputs, equal for equal inputs |
| `src/core/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests |
| `src/core/index.ts` | The core's exports |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop |
| `src/app/retired-sources.ts` | Settles work from removed sources during startup while preserving its records |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/dingtalk-memory-pull.ts` | Periodic DingTalk backfill with a durable cursor and an open-ticket evidence review queue |
| `src/app/dingtalk-memory-signal.ts` | Classifies short-term progress, tentative judgments and pending confirmations from source text |
| `src/app/obsidian-memory.ts` | Dedicated local Vault storage for ticket checkpoints and reusable orchestration lessons |
| `src/app/matter-return.ts` | Bound operator evidence, attention and primary ticket selection |
| `src/app/matter-schema.ts` | Fresh matter database identity, ownership and action constraints |
| `src/app/matter-memory.ts` | Evidence and lifecycle of the user's current matters across DingTalk and Codex; a merge keeps the merged matter's messages and chats |
| `src/app/outbox.ts` | The Outbox: the Engine's `Outbox` port, the receipts and the `reply` effects that send them |
| `src/app/gmail-replies.ts` | Fetches replies anchored to accepted Gmail result receipts and resumes the original ticket |
| `src/app/gmail-delivery.ts` | Sends ticket creation, review, reminder and completion mail through Gmail with a persistent send receipt |
| `src/app/dingtalk-notify.ts` | Notices about Codex Tickets sent from the operator's DWS account to their DingTalk self-chat, the map from a sent notice to its Ticket, and the operator's self-chat identity |
| `src/app/ticket-waiting.ts` | What a Codex Ticket waits for from someone else, when to look again, and the messages since in its conversation |
| `src/app/ticket-reminders.ts` | One reminder per waiting state for a Codex Ticket left with a person for four unchanged hours |
| `src/app/codex-consumer.ts` | Per-thread Codex subscriptions, delivery records and scheduling |
| `src/app/discovery-consumer.ts` | Connection-wide discovery checkpoints, trusted admissions, route dispositions and recovery |
| `src/app/follow-consumer.ts` | Optional read-only follow-up consumption, authorized pagination, dispositions and old-path comparison |
| `src/app/work-followup.ts` | Shared evidence helpers and non-runtime follow-up fixtures. No live planner or sender is registered here |
| `src/app/work-steps.ts` | Says before it does: the step counting down on a piece of work, its hold by 「等等」 or Mate, and its delivery to the Ticket as a note or to the operator's own Codex chat |
| `src/app/attribution.ts` | Which open ticket or matter a DingTalk message belongs to, from quotes, its conversation, text pasted from a Codex chat, and shared names, links or numbers |
| `src/app/work-keys.ts` | The records tying messages and Codex chats to a piece of work, which a matter merge moves onto the surviving matter |
| `src/app/evals/cases.ts` | The replay evaluation set in the state directory: case specs with expectations, and their DingTalk and Codex signals read for a time window |
| `src/app/evals/replay.ts` | Replays one case through the live judging code in a sandbox store with a virtual clock, recording instead of sending |
| `src/app/evals/judge.ts` | Checks a replay's recorded behaviour against each expectation of its case |
| `src/app/evals/score.ts` | Scores a replay of the whole system message by message: what it did with each message, each field a confirmed label names, severe errors, the report per result, kind of message and action, draft labels from a replay, and how steady each message is over repeated replays |
| `src/app/evals/runs.ts` | Replay runs: one at a time, each case replayed one to three times and judged in turn, saved as it goes |
| `src/app/evals/api.ts` | The evaluation set, case building, editing and confirming labels, runs and results for the management API |
| `src/app/notices.ts` | The main Session's notices and relays: `eventNotice`, `reportRelay`, `resultRelay` and `followupRelay` |
| `src/app/store.ts` | The Store, and `Receipt`, a message of the outbox |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools and the Sources' polls, which never write |
| `src/app/migration.ts` | The schema 11 migration: one step from schema 10 that writes every stored record in its current shape |
| `src/app/retire-feishu.ts` | Schema 12 removal of Feishu records and legacy launch and delivery effects from SQLite |
| `src/app/retire-hifox.ts` | Removes the retired HiFox executor's state on every open and keeps its tickets as ended history |
| `src/app/effects.ts` | Effects |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/settings.ts` | Settings |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, and `promptParts`, the order of a role's prompt sections |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/app/skill-files.ts` | Packaged text: `promptFile`, which joins a file's one-sentence lines into paragraphs, and the bundled skills |
| `src/app/sessions.ts` | Sessions |
| `src/app/review-agent.ts` | Runs isolated model sessions for DingTalk routing, matter review and Codex ticket acceptance |
| `src/app/main-delivery.ts` | Scoped Main notification attempts, entry, processing and turn timing |
| `src/app/main-inbox.ts` | Main queue, session fencing, typed submission and application receipts |
| `src/app/acceptance.ts` | Single-flight review of frozen delivery evidence |
| `src/app/delivery-commands.ts` | Per-matter snapshot, event lease and transaction |
| `src/core/matter-decisions.ts` | Mandates and authorized dispatch intents |
| `src/core/scope.ts` | Per-action autonomy decisions |
| `src/app/discovery-review.ts` | Read-only discovery contract |
| `src/app/delivery.ts` | `AgentDelivery`: delivers a message to a DeepSeek Harness agent once per request id, also across a restored Session |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/role-models.ts` | Reads the main Session's model, which every DSH judgment uses, and seeds it onto a new review session |
| `src/app/message-assessment.ts` | Durable normalized intake, context, results and correction |
| `src/app/personal-feishu/bot.ts` | Owner DM binding, request correlation, card lifecycle and retry queue |
| `src/app/personal-feishu/config.ts` | Private file validation and explicit disclosure settings |
| `src/app/personal-feishu/index.ts` | Outbound SDK socket and Feishu card transport |
| `src/app/personal-feishu/query.ts` | Read-only intent routing and card rendering |
| `src/app/personal-feishu/works.ts` | Permission-checked matter summaries for personal Feishu |
| `src/app/execution-environment.ts` | The execution environment: its variables, a Ticket's values, the directory root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard` |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads and Decisions for models, the closed set of ticket card states `TICKET_STATES`, and `textPage` |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/http.ts` | The `/orchestrator/api` routes: the same-origin check, request limits and one status per kind of failure |
| `src/app/collection/index.ts` | Read-only collector scheduling, checks, readback and source snapshots |
| `src/app/collection/store.ts` | SQLite message versions, source cursors, logs and verified coverage |
| `src/app/collection/normalize.ts` | Deterministic projections for messages, turns, builds and assistant actions |
| `src/app/collection/read.ts` | Message snapshots, incremental reads and access-bound cursors |
| `src/app/collection/dingtalk.ts` | Authenticated live event indexing and bounded personal message history |
| `src/app/collection/codex-correction.ts` | Audit confirmed workspace deletion intervals and retain independent parser faults |
| `src/app/collection/codex-delegation.ts` | Parse structured local Desktop and parent agent events into allowlisted evidence |
| `src/app/collection/codex-delegation-read.ts` | Authorize and assemble one-hop delegations, exact dispatch links, and result observations |
| `src/app/collection/codex-evidence.ts` | Rebuildable evidence table, lookups, and historical dispatch indexes |
| `src/app/collection/codex-turns.ts` | Fold versioned collected records into scoped turn facts |
| `src/app/collection/codex.ts` | Scoped original rollout reads with persistent complete-line offsets |
| `src/app/collection/superagent.ts` | Transactional references to domain state changes and channel receipts |
| `src/app/collection/jenkins.ts` | Jenkins transport, instance selection, and local link resolution |
| `src/app/collection/jenkins-local.ts` | Scoped test Job polling, build backfill and persistent evidence queue |
| `src/app/collection/jenkins-scope.ts` | Local Git origin discovery and Jenkins GitSCM binding |
| `src/app/collection/jenkins-evidence.ts` | Bounded deployment evidence and conservative readiness model |
| `src/app/api.ts` | `Api`, every route with its parameters, query, body and response, and the filters of the lists; it imports only types, so the panel bundles it |
| `src/app/mate.ts` | Read-only work and delivery snapshot for the Mate desktop companion, plus loopback endpoint discovery |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links, and `ownersOf`, the owners of follow-ups as one request reads them |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page, the Mandate basis facts and the Executor's load |
| `src/app/views/works.ts` | Work views: every Ticket and matter grouped by whom it waits on, and one piece of work's course of messages, intake and follow-up judgments, steps, reports and Codex turns |
| `src/app/views/messages.ts` | The Messages view: the newest messages with what DSH did with each in mutually exclusive results, the work each went to, and counts that match the lists |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search and the Decision list |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/app/ticket-context.ts` | Trigger and input formatting, plus references for historical ticket sessions |
| `src/executor/codex-bridge.ts` | The ticket bridge over the built-in Codex Desktop client or a legacy external stdio MCP Bridge, and exact Codex continuation turn matching |
| `src/executor/codex-desktop-client.ts` | Loads the Codex Bridge vendored in `vendor/codex-bridge` at runtime and performs its project, create, read, send and status operations in process |
| `src/app/codex-connection.ts` | The Connections settings view: the relay's registration in Codex's `config.toml` and its last check, the account, the dispatch roots and the chats bound to open Tickets; and pointing the relay at the vendored supervisor |
| `src/executor/codex-executor.ts` | Direct Codex ticket dispatch, durable execution binding and turn verification |
| `src/executor/codex-history.ts` | Verifies per-card delivery against local original Codex sessions and committed Git artifacts |
| `src/executor/codex-activity.ts` | Reads the local Codex index and rollout lifecycle events for active short-term memory |
| `src/executor/codex-thread-log.ts` | The turns of one Codex chat from its rollout: who started each (the operator's composer or an app tool such as DSH), what the operator typed, tool records and end state |
| `src/infra/repository.ts` | Bounded assessment reads from the committed HEAD of the configured local Git worktree |
| `src/infra/pilot-cli.ts` | Bounded DingTalk DWS CLI subprocess calls |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`, `lark` as the bot, and local `git`. `CliError` carries the code a command's output reports and a command that prints nothing fails with how it ended, never with its arguments; `validItems` skips and counts the malformed items of a list |
| `src/infra/environment.ts` | The agent's process environment: command shims, the git configuration and credential helper, `runAsWorker`, and the checks of the environment and of a Ticket's directory |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
| `src/infra/health.ts` | The `HealthBoard`, every part's health entry, each claimed by its one writer |
| `src/sources/kind.ts` | The `SourceKind` protocol |
| `src/sources/registry.ts` | `SourceRegistry` |
| `src/sources/host.ts` | `SourceHost`, `SourceContext`, `Health`, `health` and the fixed health texts |
| `src/sources/poll.ts` | Polling helpers: `POLL_HORIZON_MS`, `polled`, `cursorAt`, and `pollThreads`, which keeps a failure on its Thread as `pollError` |
| `src/sources/dingtalk-listener.ts` | Managed DWS subscription that delivers verified DingTalk messages to the Runtime |
| `src/sources/dingtalk-context.ts` | Bounded, authenticated same-conversation quote and preceding messages for DSH routing |
| `src/app/dingtalk-image.ts` | Verified DWS download into a temporary directory and local Vision OCR for attributed follow-up evidence |
| `src/app/dingtalk-origin.ts` | Cached, read-only DWS lookup of a ticket's conversation and verified original sender name |
| `src/sources/feishu.ts` | Legacy Feishu adapter primitives used by compatibility fixtures |
| `src/sources/dingtalk.ts` | Trusted DingTalk intake and request threading; automatic DingTalk replies are off |
| `src/sources/feishu-trigger.ts` | Feishu messages as Triggers, by one rule for live events, history pages and topic pages |
| `src/sources/feishu-loops.ts` | The Feishu loops: the event consumer, history recovery, chat names and polling of subscribed topics |
| `src/sources/feishu-channel.ts` | The Feishu Channel: topic replies, `sent` or `gone` |
| `src/sources/feishu-read.ts` | The `feishu/` reads of a Trigger's message, its root, parent and topic, and `feishuThreadContext`, which gives them to assessments with their images |
| `src/sources/admission-context.ts` | The bounded window an assessment starts from: the first pages of a Trigger's Thread, read through its kind, and the messages around the Trigger |
| `src/sources/feishu-image.ts` | Reads a Feishu message's image as an attachment for the assessing Session |
| `src/client/index.tsx` | The client plugin entry: the sidebar entry, the main panel and the page in DeepSeek Harness's Plugin Manager |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route |
| `src/client/provider.tsx` | What every page reads from its host: copy, calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts |
| `src/client/collection.tsx` | Collection coverage, source details, records and log controls |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`, and the Decision filters of the Eval status |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview |
| `src/client/dingtalk.tsx` | DingTalk listener status and start action, shown only when the listener is not listening |
| `src/client/connections.tsx` | The Connections settings with the Codex Desktop card, and the overview line shown while its relay does not answer |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | One file per stage: its status, and its settings where it has some |
| `src/client/thread.tsx`, `ticket.tsx` | The record pages: a Thread with its timeline, and a Ticket with its authorization, Inputs and Assignments |
| `src/client/settings.tsx` | The Settings tab: the group navigation and the group on screen |
| `src/client/settings-kit.tsx` | The building blocks of settings blocks: the settings the stage groups share, `useBlockDraft`, the fields, among them a Source kind's, and the history of saves |
| `src/client/prompts.tsx` | The Prompts settings: the page owns the view it read and its editor the draft, and the Edit, Full prompt and History tabs render from them; a built-in part's editor shows a changed default and keeps or drops the override |
| `src/client/replay.tsx` | The Replay page: the evaluation set with each case's latest result, starting a replay of one to three runs per case, a run's report compared with a chosen earlier run, and a case's timeline where each message's label is edited and drafts confirmed |
| `src/client/works.tsx` | The Work page: Tickets and matters in one list grouped by whom they wait on, a step counting down with its hold, a matter's page, and the course shown on every piece of work |
| `src/client/messages.tsx` | The Messages page: each message with what DSH did and the work it went to, filtered messages apart, and the Source, Trigger and Eval pages it keeps under it |
| `src/client/prompt-reference.ts`, `src/client/prompt-reference.zh.md` | Chinese reference rendering for packaged prompt sections and filled templates in the Prompts panel |
| `src/client/prompt-config.ts` | The prompt configuration by section, by the team sections, skill names, built-in parts (`part/<key>`, with `withOverride`) and part headings the prompt views give, and the line diff of the full prompt, as pure functions |
| `src/client/deployment.tsx` | The Deployment settings, also shown in DeepSeek Harness's Plugin Manager |
| `src/client/draft.tsx` | Settings drafts: `draftReducer`, their states and their merge with a newer saved revision, `saveBarText`, the save bar's line, and the save bar |
| `src/client/controls.tsx` | Local copies of DeepSeek Harness's controls, which follow its markup, keyboard behaviour and design tokens, since the bundle does not import `@deepseek-ai/dsh-client-ui-primitives`; they read no context |
| `src/client/widgets.tsx` | The small components the pages share, which read the panel's context: sections, page heads, load states, times, links, confirmed actions, the setup check and Markdown |
| `src/client/rows.tsx` | The rows the pages share: a Ticket, a Thread and a Decision, a Thread's chip, and the folding of runs of automated messages |
| `src/client/markdown.ts` | The Markdown subset of reports and questions, and the bare addresses in messages, as blocks and inline parts |
| `src/client/text.ts` | Copy by key and the wording of domain values, reasons, senders and times |
| `src/client/marks.ts` | The marks of the states the views classify: a Ticket's or a Thread's stage, a Source's state and a Decision's outcome, each as a dot, an icon, a tone and a label |
| `src/client/locales.ts` | All copy in both languages, and the glossary of [001 Domain model](001-domain.md) |
| `src/client/client.css`, `matter.css`, `css.d.ts` | The panel's stylesheet, loaded as text |

The bundle patch inserts the main plugin and its router and review presets. DingTalk and the Codex executor are assembled by the main plugin. Dreaming memory maintenance runs in the separate `dsh-dreaming` plugin. Migrate existing batches through that project before enabling it.

## Tests

| Test | Covers |
| --- | --- |
| `tests/codex-acceptance.spec.ts` | Exact command results, native evidence extraction and acceptance citation coverage |
| `tests/operator-review.spec.ts` | Mixed topics, scoped tool IDs, text-only updates and continuation batches |
| `tests/collection.spec.ts` | Isolated collection, restart deduplication, scope and Jenkins opt-in checks |
| `tests/codex-activity.spec.ts` | Local Codex lifecycle, pending questions, workspace scope, stale state and completed-task cleanup |
| `tests/codex-thread-log.spec.ts` | Telling the operator's composer turns from DSH's in a rollout, what the operator typed, and their last activity |
| `tests/codex-connection.spec.ts` | Reading and rewriting the relay's entry in Codex's `config.toml`, and the built-in client's calls, workspace limit and timeout |
| `tests/matter-planner.spec.ts` | Matter planning, grants, dispatch races, takeover and acceptance |
| `tests/matter-flow.spec.ts` | Stable ownership, dispatch boundaries, operator results, blocker and reminder replay |
| `tests/matter-memory.spec.ts` | Independent and combined source evidence, current matter notes, and completion cleanup |
| `tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, failed deliveries and dismissed problems |
| `tests/stage.spec.ts` | The Ticket stages, row by row |
| `tests/policy.spec.ts` | Source scope, the gate, the admission table, Mandate revalidation, the Policy version, settings migrations and assessment outcomes |
| `tests/registry.spec.ts` | `SourceRegistry`: instances, validation, Policy parts, Channels and Thread context |
| `tests/sources.spec.ts` | Sources on a `SourceContext`: translation, polls, read positions and health |
| `tests/authorize-feishu.spec.ts` | Private provisioning, owner challenge and SDK callback dispatch |
| `tests/personal-feishu.spec.ts` | Read-only queries, scoped alerts, deduplication and lifecycle |
| `tests/feishu-read.spec.ts` | Bounded reads of Feishu conversations |
| `tests/repository.spec.ts` | Reads committed files and directories from a local Git checkout |
| `tests/commands.spec.ts` | CLI transport and command error handling |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | The Thread window of assessments, and Feishu image reads |
| `tests/message-assessment.spec.ts` | Activation boundary, reconciliation, source-neutral judgments and authorization |
| `tests/bundle-patch.spec.ts` | The bundle's patch, read as DeepSeek Harness reads it, and the agent preset of Executor Sessions it defines |
| `tests/effects.spec.ts` | The effect queue: coalescing, limits, retries with backoff, health and shutdown |
| `tests/gmail-delivery.spec.ts` | Tests personal Gmail delivery, recovery, send deduplication and policy withdrawal |
| `tests/mate.spec.ts` | The Mate snapshot's watched matters, stale folding and dismissal, observe-mode proposals and the next step of work in hand |
| `tests/mate-icons.spec.ts` | Mate's generated `Icons.swift` matches the `ICONS` of `design-prototypes/mate/assets.js` |
| `tests/mate-layout.spec.ts` | Mate panel anchoring and height limits with the companion visible or hidden on macOS |
| `tests/dingtalk-notify.spec.ts` | Notice wording, one notice per person stage, skipped stale notices and no resend after a lost status |
| `tests/ticket-waiting.spec.ts` | Parsing a reported wait, its due and extension, messages since, the overdue reminder and its mail |
| `tests/ticket-reminders.spec.ts` | Reminder timing, the daytime window, one reminder per waiting state, the Mate field and the Gmail reminder |
| `tests/work-followup.spec.ts` | Which messages count for a piece of work, grounded and forgiving judgments, quiet windows and daily limits, the old ticket record, matter updates and folds, finding the operator's chat, and steps proposed only with a chat |
| `tests/work-steps.spec.ts` | Hold replies, the countdown and its delivery to a Ticket or the operator's chat, holds, the reasons a step is dropped, and waiting for the operator or a running turn |
| `tests/evals.spec.ts` | A sandbox replay through the live judging code with stand-in model answers, judging right and wrong behaviour, and a saved run |
| `tests/eval-score.spec.ts` | Per-message scoring: fields a confirmed label names, severe errors, the report's totals and confusion matrix, draft labels, and earlier expectations read as labels and checks |
| `tests/attribution.spec.ts` | Placing a message by a quote, its conversation, a pasted Codex reply or a shared pipeline name, and what the intake card says about it |
| `tests/passes.spec.ts` | Passes: one at a time, the ones asked for during a pass run as one after it, and the runtime health a failed pass reports |
| `tests/outbox.spec.ts` | The Outbox on a running Runtime: messages wait while processing is paused or their Source is not installed |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/queue.spec.ts` | The Runtime's work through the effect queue, and what earlier versions stored |
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to the main Session, the tools that act on it, what a burst costs; a worker's hand-back and context follow, and the main Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | Model budget retries, and the main Session's model seeded onto review sessions |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host, through tools and HTTP |
| `tests/dingtalk-context.spec.ts` | Authenticated same-conversation reads, ordering, scope and unavailable context |
| `tests/dingtalk-image.spec.ts` | Synthetic image identity checks, limits, cleanup and deduplication |
| `tests/dingtalk-origin.spec.ts` | Ticket origin label lookup, identity match and conversation cache |
| `tests/tools.spec.ts` | The Sessions' tools: what `orchestrator_read` reads for each role, and the shapes and checks of the other main Session tools |
| `tests/http.spec.ts` | The same-origin and loopback checks, the status of each kind of failure, the body limit, path parameters and queries |
| `tests/settings.spec.ts` | Settings saves that race a model or account check, a Policy sync that a save outran, and the refusals of the pause, a sync and a block |
| `tests/views.spec.ts` | What the management views derive from the Store, such as the Thread a dropped message belongs to |
| `tests/works.spec.ts` | The Work views: every Ticket and matter grouped by whom it waits on with matching counts, and a piece of work's course in time order |
| `tests/messages.spec.ts` | The Messages view: each message's result and work, filtered messages apart, and counts that match the lists |
| `tests/timeline.spec.ts` | A Thread's pages and a Trigger's neighbours by time and then id, with every received Trigger's time in one form |
| `tests/migration.spec.ts` | The schema 11 migration: every stored record in its current shape, and the refusal of older schemas |
| `tests/store.spec.ts` | Repositories and their working sets, in SQLite as in memory, the kv area, with every key of `KV` spelled only in `src/kv.ts` and the migration, settings history and queries |
| `tests/prompts.spec.ts` | Prompt validation, assembly and versions |
| `tests/cards.spec.ts` | The rules the built-in text must state, file by file |
| `tests/model-surface.spec.ts` | Everything models read: tools, prompts, skills and inputs, checked against the tool schemas, the execution environment and the glossary, within a size budget per role |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | The plugin configuration and setup, the agent's process environment, the plugin entry |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` against fake `ps`, `tmux` and `dsh` |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | The client plugin's registration and polling, Session navigation and route memory, the local controls, and the panel's imports, which have no cycle |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx`, `panel-replay.spec.tsx`, `panel-messages.spec.tsx` | Each page of the panel, against a fake management API answered by route |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | The settings groups, drafts and history, the prompts, the Deployment page, and the panel's search, glossary and route memory |
| `tests/panel-connections.spec.tsx` | The Connections settings: the Codex card, pointing the relay at DSH, editing the authorized directories, and the overview line while the relay does not answer |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, the stylesheet |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents link only to earlier ones, every local link resolves, no document has merge conflict markers, and this document's tables list every module and every test |

`tests/fixtures/` holds what several tests share: `host.ts`, a simulated DeepSeek Harness host; `panel-server.ts` and `panel.tsx`, the fake management API and the panel around a page; `deployment.ts`, a resolved deployment; `git.ts`, the environment of every git the tests start, which names no repository; and `async.ts`.

## 隔离验收

### 归属对照验证

[脱敏对照组](../tests/fixtures/attribution-1404.ts) 提供九份独立 EvalCase。固定模型、策略、输入顺序与项目可见范围，将同一份 signals 分别交给基线与新版本的隔离回放，保留原始结果。模型对照使用实际工具循环。核对两条无对象消息是否等待补证，明确共同制品与同义表达是否复用既有事项，另页、另项目和后续反证是否避免误并。非寻址、已完成、线程换题要分别核对授权、重复执行和目标。评分器仅覆盖部分字段，仍需逐轮核对理由、引用、唤醒条件和操作回执。后续制品样本只有文字说明，不能据此验收图片识别。计分回归只证明评分器能识别指定错误。
