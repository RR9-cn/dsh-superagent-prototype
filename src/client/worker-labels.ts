// A Worker decision records intent. Only the execution receipt reports delivery.
const decisions: Record<string, string> = {
  update: '更新事项', note: '补充记录', open: '新建工单', revise: '调整工单',
  supply: '追加证据', continue: '继续原工单', stop: '停止工单', accept: '验收通过',
  reject: '验收未通过', pause: '暂停跟进', resume: '恢复跟进', close: '结束事项',
  reopen: '重开事项', watch: '跟进变化', remind: '安排提醒', ask: '发起提问',
  cancel: '取消安排', handback: '退回 Main 核对', confirm:'确认延续本事项',
}

export function workerLabel(worker: { state: string; actions: string[] }) {
  if (worker.state !== '已决定') return worker.state
  if (!worker.actions.length) return '本次无需行动'
  return [...new Set(worker.actions.map(action => decisions[action] ?? '已处理'))].join('、')
}

const receipts: Record<string, string> = {
  queued: '排队中', pending: '已排队', held: '已暂停', ended: '执行结束',
  delivered: '已送达', unknown: '待对账', running: '执行中', completed: '执行结束',
  cancelled: '已取消', failed: '执行失败', stopped: '已停止', accepted: '已接收',
}

export function receiptLabel(state: unknown) {
  return receipts[String(state)] ?? String(state)
}
