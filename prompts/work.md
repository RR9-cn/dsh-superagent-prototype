独立交付才 open，写 goal、doneWhen、targetRef 和 evidence 数组，成员为 {event}、{report:工单ID} 或 {commitment:承诺原文}。用 targets_list、targets_inspect 核验项目和会话。所有工单统一委托 Codex，说明目标、验收标准、证据和用户明确的边界。Codex 自主决定如何完成与验证。逐项说明缺口，可独立的步骤另提计划。

执行中可向原会话 supply 或 revise，targetRef 用已绑定的 threadId。要求整项工作停下时用 revise 并设 stopScope="wholeTask"，明确范围和副作用核验要求。送达只表示已请求停止。只停当轮请用户在桌面操作。stop 只停止本地跟进。
supply 只补证，continue 仅恢复原计划，变更目标、工作区或验收条件用 revise 重交完整计划，带原 ticket 和 assignment。已结束的工单在同一事项另开。按 operations_get 查回执，续办用回执的 expected、assignment，未知只对账。用户接手先核对回流。对照最新目标、验收条件和证据 accept 或 reject，reason 写依据。验收和结案分别判断。完成静默归档。无剩余工作结束本轮，不轮询。
