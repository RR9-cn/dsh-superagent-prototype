/*
 * 面板重排原型的示例数据,按「事项统一模型」组织。人名、会话、编号和消息都已改写,不含真实同事消息。
 */
window.PANEL = {
  health: { listener: 'listening', relay: 'ok', paused: false },
  flow: { received: 412, attached: 37, created: 4, ignored: 368, failed: 1, filtered: 2 },
  evalGate: { code: 'a41c2e9', fail: 2, total: 26 },
  works: [
    {
      id: 'w1', title: '中转站接入流水线', state: 'countdown', owner: '你自己在推', mandate: '你自己的事 · 先说后做',
      sources: [{ icon: '钉钉', where: '单聊', who: '赵工（运维）' }, { icon: '钉钉', where: '单聊', who: '云效流水线机器人' }],
      chats: [{ title: '中转站流水线', who: '你的会话', id: '01a2…5ed9' }], at: '11:25', next: '重试第 #2 次运行的主机部署',
      step: { quote: '赵工说「放开了」', text: '在你的 Codex 会话「中转站流水线」里重试第 #2 次运行的主机部署', left: 102 },
      timeline: [
        { t: '10:56:27', k: 'ding', who: '你 → 赵工', text: '赵工，我想把公司那个中转站加到流水线里', dsh: { kind: 'new', text: '新事项：你自己在推的事' } },
        { t: '11:00:18', k: 'ding', who: '赵工', text: '应该是权限问题，我处理下，稍等', dsh: { kind: 'record', text: '只记下：赵工在处理' } },
        { t: '11:14:15', k: 'codex', who: '你', chat: '中转站流水线', text: '再试试', reply: '制品上传成功，部署主机下载制品返回 403，172.16.0.x 不在 IP 白名单。' },
        { t: '11:19:46', k: 'ding', who: '你 → 赵工', text: '重试后，制品上传成功了……不在 IP 白名单里。', dsh: { kind: 'link', text: '关联 Codex 会话「中转站流水线」：你贴的是它 11:19 的回复' } },
        { t: '11:23:33', k: 'ding', who: '赵工', text: '放开了', dsh: { kind: 'step', text: '先说后做：2 分钟后在「中转站流水线」里重试主机部署', end: '倒计时中' } },
      ],
    },
    {
      id: 'w2', title: '调整账单明细表格的字段', state: 'review', owner: '钱工（前端）提的请求', mandate: '明确请求 · 钱工',
      sources: [{ icon: '钉钉', where: '单聊', who: '钱工（前端）' }], chats: [{ title: 'DSH · 调整账单明细表格的字段', who: 'DSH 建的会话', id: '01a2…88b' }],
      at: '11:40', next: '验收：账单各页签列名与顺序', summary: '已按补好的字段清单改完代理商、商户两个页签，测试通过，未提交。',
      timeline: [
        { t: '10:26:20', k: 'ding', who: '钱工', text: '账单明细 还得在改改表格的字段', dsh: { kind: 'start', text: '直接开工：建工单，派给 Codex' } },
        { t: '10:26:39', k: 'codex', who: 'DSH', chat: 'DSH 会话', text: '（派工）', reply: '当前代理商页签 7 列、商户页签 11 列……要调整哪套模板、哪些列？', dsh: { kind: 'ask', text: '问你：要调整哪套模板、哪些列（已发自聊）' } },
        { t: '10:34:31', k: 'ding', who: '你 → 钱工', text: '那我先接一下把，按你这个交互', dsh: { kind: 'record', text: '只记下：你接下了这件事' } },
        { t: '11:01:48', k: 'codex', who: '你', chat: 'DSH 会话', text: '是 AI 订阅佣金的账单明细，先切到对应分支', reply: '已切到 feature 分支并拉取最新代码。' },
        { t: '11:04:33', k: 'ding', who: '钱工', text: '账单明细表格字段已补', dsh: { kind: 'record', text: '挂上证据，不另发：你正在会话里' } },
        { t: '11:40:55', k: 'codex', who: '你', chat: 'DSH 会话', text: '确认，开始分析吧', reply: '已按字段清单改完两个页签，测试通过。', dsh: { kind: 'review', text: '待验收：缺账单页实际渲染的截图' } },
      ],
    },
    {
      id: 'w3', title: '新模型接入百炼通道', state: 'acceptance_failed', owner: '李工（测试）提的请求', mandate: '明确请求 · 李工',
      sources: [{ icon: '钉钉', where: '单聊', who: '李工（测试）' }], chats: [{ title: 'DSH · 新模型接入百炼通道', who: 'DSH 建的会话', id: '01a2…259' }],
      at: '10:40', next: '人工确认或让 Codex 补证', summary: '自动验收未通过：缺 Gateway 侧读取新字段的直接观测。李工 10:37 说「测试了，可以」。', timeline: [],
    },
    {
      id: 'w4', title: '分析手动口播后换一条失败', state: 'working', owner: '孙工（产品）提的请求', mandate: '明确请求 · 孙工',
      sources: [{ icon: '钉钉', where: '群', who: '视频剪辑项目群' }], chats: [{ title: 'DSH · 分析换一条失败', who: 'DSH 建的会话，你在用', id: '01a2…5c6' }],
      at: '刚刚', next: '你正在会话里复测，DSH 暂不转述新消息', timeline: [],
    },
    {
      id: 'w5', title: '导出中心弹窗按 App 交互调整', state: 'others', owner: '钱工在做', mandate: '在留意',
      sources: [{ icon: '钉钉', where: '单聊', who: '钱工（前端）' }], chats: [], at: '09:37', next: '钱工改回显示链接，与「我的设备」一致', timeline: [],
    },
    {
      id: 'w6', title: '退款口径补进月度报表', state: 'waiting', owner: '财务提的请求', mandate: '明确请求 · 周工',
      sources: [{ icon: '钉钉', where: '单聊', who: '周工（财务）' }], chats: [{ title: 'DSH · 补导出退款口径', who: 'DSH 建的会话', id: '01a2…3d5' }],
      at: '昨天', next: '等周工给 11 月结算单，约定今天 18:00 前', timeline: [],
    },
    {
      id: 'w7', title: '查询商户对应的开通业务员', state: 'done', owner: '吴工提的请求', mandate: '明确请求 · 吴工',
      sources: [{ icon: '钉钉', where: '群', who: '商户签约群' }], chats: [{ title: 'DSH · 查询开通业务员', who: 'DSH 建的会话', id: '01a2…cb7' }],
      at: '昨天', next: '', timeline: [],
    },
  ],
  messages: [
    { t: '11:18:10', from: '云效流水线机器人', where: '单聊', card: true, text: '流水线主机部署失败 · 第 #2 次运行', result: 'attach', work: 'w1', why: '同一会话「中转站流水线」跑的流水线，它已自己报告原因' },
    { t: '11:23:33', from: '赵工（运维）', where: '单聊', text: '放开了', result: 'attach', work: 'w1', why: '同一单聊，同一件事；解锁重试，先说后做' },
    { t: '11:04:33', from: '钱工（前端）', where: '单聊', text: '账单明细表格字段已补', result: 'attach', work: 'w2', why: '同一单聊，接着账单明细' },
    { t: '10:38:25', from: '钱工（前端）', where: '单聊', text: '可以', result: 'attach', work: 'w2', why: '同一单聊的确认' },
    { t: '10:30:40', from: '周工', where: '群 · 开票问题群', text: '现在批量开出来的票是没有明细的吗', result: 'ignore', why: '同事之间的讨论，没找你' },
    { t: '10:30:12', from: '监控机器人', where: '群 · 慢接口监控', card: true, text: '逾期任务汇总 · 待处理任务明细', result: 'ignore', why: '机器人汇总，与你的事无关' },
    { t: '10:26:20', from: '钱工（前端）', where: '单聊', text: '账单明细 还得在改改表格的字段', result: 'new', work: 'w2', why: '明确请求，直接开工' },
    { t: '09:57:12', from: '李工（测试）', where: '群 · 发布群', text: '@你 beta 发了没有', result: 'failed', why: '评估没有返回结论' },
  ],
}
