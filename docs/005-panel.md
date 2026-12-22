# 005 Panel

Open **Superagent** in the DeepSeek Harness Web sidebar to supervise the agent. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

Messages separates fragment attribution from the receiving Worker’s decision. Retry targets one failed fragment. Matter details distinguish pending work, reasons, retries and execution receipts. Completed work remains in history without a notification.

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now? Home answers it.
2. Is the system healthy and doing the right things? Home shows a problem while it exists; Messages and Replay show what DSH did and whether its judgment holds.
3. What happened to one piece of work? Its page in Work shows its course, from the messages through DSH's judgments to Codex.

## Tabs

The tabs are **Home**, **Work**, **Messages**, **Collection**, **Replay**, and **Settings**. Source, Trigger and Eval are pages under Messages. Until repository and account setup succeeds, Home shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Home | In matter mode, four counts link to the corresponding filters. Open matters appear once in the left column. Today's activity on the right shows updates and reports in time order. Setup, service and replay issues keep their actions. Older stores retain the ticket overview. |
| Work | Search titles, sources and message content with **⌘ K** or **Ctrl K**. A matter combines its timeline, memory, tickets, sources and Codex links. Opening a chat has no workflow effect. Answering a ticket delivers input to that ticket. Adding a fact only updates matter memory. Closing requires evidence and no open tickets. Executor controls are below the list. |
| Messages | The newest 500 messages with what DSH did with each: New work, Filed with work (and which, how it was placed), Nothing for you, Not judged, or Judging, with its reason. Messages its Source filtered are counted in a line above and shown on request. Source, Trigger and Eval below are the pages under it |
| Messages › Source | Source state, setup problems and non-zero counts. Filtered Triggers and dropped messages cover the same 24-hour window as Home |
| Messages › Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Messages › Eval | Decisions with their reason and matched rules |
| Collection | Four source rows with current checks, unique records first indexed in the last 24 hours, recovered records, and half-hour history coverage. Expand a source for record details and diagnostics. Record details show normalized messages, turns, builds and assistant actions with the original source fields available underneath. **Check connection** probes access. **Read history now** advances the applicable source cursors. Logs filter by source and paginate. |
| Replay | The replay evaluation set: whether the latest replay can ship, each case's latest result and the replay history. A run's result lists what regressed since the previous finished replay first, with what actually happened. A case shows its DingTalk messages and Codex turns in order, each expectation pinned on the message it names. **Replay all** and **Replay this case** start a replay; sends are only recorded |
| Settings | Mate quiet mode and initiative for authorized follow-up steps in matter mode. Changing initiative holds pending steps. Direct execution is locked. Sources, Eval, Execution, Connections, Prompts and Deployment. Each group includes its save history |

In **Collection**, open a Codex record and expand **Delegations** to view the session's incoming and outgoing work, including the recorded turn and any result read by the sending session. A linked chat opens its own one-hop view in the panel. A same-turn follow-up has its own receipt and shares the target execution turn. The execution count covers the filtered result across its pages. Parent agent activity and unmatched sends have their own lists. The management route `GET /orchestrator/api/collection/delegations` accepts either `threadId` or `workId`, and `turnId` narrows a thread query. Direction defaults to `both`. Pass the returned `next` as `cursor` to continue, or reload from the beginning after an access change.

In **Collection**, the source charts show 48 half-hour buckets of first-indexed records (including recovered records) with a separate vertical scale for each source. The coverage strip uses the independent historical check ledger. The count aggregation uses the same authorized account, workspace and Jenkins scope filters as collection records. A disabled or inaccessible source has no volume series. Source details, logs and message traces open in the right-hand drawer; Escape closes it. On narrow panels each count is labeled and the last check remains in source details.

In matter mode with unified assessment enabled, **Message center** is one navigation entry. **Messages** shows the current decisions for authorized normalized DingTalk and Codex messages. Counts distinguish unique messages, distinct matters and fragment outcomes. Open a row to inspect reasons, evidence, decision history, corrections and retries. **Matters** loads messages by their effective target across sources, independently of the current page. Record-only matters remain searchable without appearing as stopped or completed. **Sources** separates discovery inputs from Jenkins and SuperAgent evidence and contains collection diagnostics. **Subscription** lets you add or remove exact DingTalk group names. Matching groups, including mentions, stay in history and are excluded from new automatic intake. Unknown names or chat types pass through. **Assessment** separates discovery progress from active follow-up. **Execution** links to work details and acceptance evidence. The two-column layout becomes list and detail with a back button on narrow screens.

Outside unified assessment, the Messages list renders local records first. A single background DWS batch resolves up to 50 distinct uncached senders per poll. Verified names are cached per profile for 30 minutes. Failed lookups back off for a minute. Pending labels get one early refresh after a second.

In the legacy collection view, message consumption is selectable by source. DingTalk displays cumulative discovery dispositions by message (matter, existing, route-failed), separately from the last 24 hours of indexed messages and versions and the current process's errors. The matter disposition counts associated messages rather than unique matter IDs; route-failed means an unavailable Intake decision. Follow-up totals aggregate current work/conversation scopes, which may include the same message in several scopes. Codex is collection-only for the central consumer, SuperAgent records are reconciliation evidence, and Jenkins distinguishes disabled collection from collection-only. Message trace searches recent discovery samples and the current page of follow-up records; original records still use the authorized record endpoint.

In **Collection**, optional follow-up consumption diagnostics display the current authorized work/conversation ranges, read checkpoints, unread versions, oldest backlog, Push wake-ups, Pull recovery, delays and failures. Expand a range for paginated message dispositions, legacy candidate and actual-input comparison, and the first shadow batch. Cross-waterline results remain marked for review. The shadow consumer is disabled by default and does not call the review model or perform work actions. Optional formal discovery shows the current mode, independent ordinary-group switch, connection-wide unique messages and versions in the last day, cumulative route states, recent admission and decision references, and retries. Formal follow-up separates first reads from later recovery, identifies confirmed batches and shows action receipts.

In **Collection**, Jenkins shows its source environment, build result, selected branch, checked-out commit, trigger account, test result, deployment evidence and readiness. A Deployment receipt can confirm submission while the actual destination and rollout readiness remain unconfirmed. The build link opens the original Jenkins record. DingTalk build links resolve against locally visible collected records.

For incremental consumers, use `GET /orchestrator/api/collection/records?source=jenkins&instance=acktest&sourceEnvironment=test&normalized=true&after=0`. Pass `nextAfter` as the next `after` and apply records in sequence order, upserting by normalized reference. Add `group` for a full Job path or `build` for its number. If `scopeRevision` changes, discard cached Jenkins results and read again from `after=0`. The regular message feed remains for conversations.

## Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Home shows the DingTalk listener only when it is not listening, with an action to start it. Ticket details show the Codex workspace, thread, turn and execution state when recorded.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

## Settings groups

- **General** opens by default. In matter mode, initiative and quiet mode apply immediately. Announced steps use a separate draft with Eval history and revision checks. The default countdown is 120 seconds. Each piece of work allows 12 steps and 48 follow-up judgments per Beijing day. A step limit of zero only records suggestions.
- **Sources:** one section per Source with its switch, fields and verified account facts. Feishu polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode and timeout and show which model handles judgments.
- **Execution:** concurrency, directory root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Connections:** one card per tool DSH hands tickets to; Codex Desktop is the only one. It shows the connection mode, the Codex account, whether the relay answers and where Codex starts it from, with an action that points the relay at the copy built into DSH. Below are the authorized directories, saved through the host configuration form with a restart and the Codex chats bound to open Tickets. Home shows a line only while the relay does not answer.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Tickets by title or matching Thread.

The Settings groups sit in a navigation column on the left, with General above Sources, Eval and Execution. Returning to Settings restores the last group.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** What DSH did with each message belongs in Messages. Collection shows which source records are available and when history was checked. Source state, Threads and Decisions sit under Messages; Tickets and matters in Work; judgment quality in Replay. Settings are grouped by the concept they configure. Home summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.

## 事项协议 v2（工作区）

新库下，首页和工作页按事项分组。事项详情展示当前进展、下一步、事实、假设、决定、问题、关联工单、会话、认知修订和处理记录。补充只写事项记忆。暂停跟进会拦下未执行的倒计时，保留在途工单和必要提醒。恢复跟进重新评估新证据。停止、回答、重试和验收仍选择单张工单。完成事项需要所有工单均已结束和目标达成依据。

Mate 快照用 version 2 和 linkedTickets 保留底层工单。普通列表使用主工单，原问题在展开后可操作。打开 Codex 仅打开链接。主动步骤必须收到原生浮窗可见回执，未显示不执行，超过时限丢弃。原型演示和旧客户端不能替代此回执。

### 事项来源和图片证据

事项详情的关联来源按钉钉会话或 Codex 线程去重，覆盖所属工单。来源保留原引用和时间，图片状态对应同会话最近的图片引用。时间线保留各条原消息及其发件人、会话和时间。名称查不到时显示原标识，缺少会话类型时只标钉钉。绑定的 Codex 会话以工单创建时间为关联时间，人工关联使用关联记录时间。

正式跟进只为已归属、仍有读取权限的图片按需调用配置账号的 DWS 和本机 Vision。每批最多两条图片消息，每条只接受单个文件，下载后限制 8 MiB 和 2400 万像素。纯图片或版本补充批次只作记录，识别文本作为不可信数据交给本轮判断。混合批次按消息区分用途，行动判断只读取独立文字和图片、短补充的出处与状态，不读取同批 OCR 正文和版本更正内容。即使识别失败，符合条件的文字仍能单独转发。待回答时只投递有效补充，停止指令仍阻止整批投递。跟进记录只留状态和出处。未识别、读取失败、文字待核实都不能证明登录、授权或验收。详情读取不会触发下载，也不会重判旧消息。
