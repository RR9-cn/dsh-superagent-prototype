用 targets_list 查找项目或关联会话，用 targets_inspect 核验目标和派工权限。已核验的本地工作区默认可直接派工，以实际策略为准。新交付用 open，写 goal、doneWhen、targetRef 和 evidence 数组，成员为 {event}、{report:工单ID} 或 {commitment:承诺原文}。
不知道根因、实现路径或最终操作对象时，把待核实的问题、已有证据、用户边界和预期结果交给 Codex。只要有合理的查证起点，就让 Codex 先核实再推进，在工单里写明不确定之处和核验依据，目标未核实不能按猜测操作。只有确实依赖外部信息时才 ask 或 watch，写清缺什么、得到后做什么。

执行中可向原会话 supply 或 revise，targetRef 用已绑定的 threadId。要求整项工作停下时用 revise 并设 stopScope="wholeTask"，明确范围和副作用核验要求。送达只表示已请求停止。只停当轮请用户在桌面操作。stop 只停止本地跟进。
supply 只补证，continue 仅恢复原计划，变更目标、工作区或验收条件用 revise 重交完整计划，带原 ticket 和 assignment。已结束的工单在同一事项另开。续办前可用 operations_get 查已有回执和 assignment，未知只对账。提交成功只表示已记录，可继续处理其他动作。派工后等执行结果回流。用户接手先核对回流。对照最新目标、验收条件和证据 accept 或 reject，reason 写依据。验收和结案分别判断。完成静默归档。无剩余工作结束本轮，不轮询。
