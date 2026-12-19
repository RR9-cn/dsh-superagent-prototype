;(() => {
  // All actions stay in memory. Both views read the same matter records.
  const $ = (s) => document.querySelector(s),
    root = $('#app'),
    popup = $('#popup')
  const esc = (s) =>
    String(s)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
  const b = (cmd, label, cl = 'light') =>
    '<button type="button" class="' + cl + '" data-do="' + cmd + '">' + label + '</button>'
  const row = (...args) => '<div class="line">' + args.join('') + '</div>'
  const count = (n) => '<span class="num">' + n + '</span>'
  const nextArrow = '<span class="chev">›</span>'
  const labels = {
    stopped: '已停止',
    ask: '需要你',
    run: '执行中',
    watch: '跟进中',
    mine: '你在推进',
    look: '在留意',
    done: '已完成',
  }
  const colors = {
    stopped: 'dropped',
    ask: 'why',
    run: 'progress',
    watch: 'waiting',
    mine: 'codex',
    look: 'matter',
    done: 'ready',
  }

  const scenarioTips = [
    '模拟你直接在 Codex 里发消息。4 秒后自动回放分析结果，期间无需操作。',
    '模拟你在原会话对比图片，随后离开 10 分钟。',
    '接下来模拟你完成复测，商户确认问题解决。',
    '打开时间线可以查看处理结果如何回到原事项。',
  ]
  const stages = ['待回答', '你在推进', '结果回流', '验收完成']
  const hints = [
    '我需要商户 ID 或混剪任务 ID，才能继续查服务端记录。',
    '你正在 Codex 对比现场截图，我已收起原来的提问。',
    '你和 Codex 已对比截图。我会留意原片和上传耗时，暂时不用你补编号。',
    '你已验证上传恢复，商户也确认能正常混剪。',
  ]
  const names = ['首页', '事项', '消息', '消息中心', '评测', '设置']
  let mode = 'panel',
    page = '首页',
    filter = 'all',
    tab = 0,
    current = 0,
    phase = 0,
    quiet = false,
    expanded = true,
    level = 'sayDo',
    clock = 713,
    items = [],
    proposal = null,
    toastTimer,
    query = '',
    resultPulse = false,
    routeBack = '首页'
  const now = () =>
    String(Math.floor(clock / 60)).padStart(2, '0') + ':' + String(clock % 60).padStart(2, '0')
  const ids = (...states) => items.filter((x) => !states.length || states.includes(x.s))
  const ticket = (title, s, desc) => ({ title, s, desc })
  function make(s, title, place, source, progress, next, time, tickets = [], events = []) {
    return {
      id: items.length,
      s,
      title,
      place,
      source,
      progress,
      next,
      tickets,
      events: [[time, source, progress], ...events],
      facts: [],
      extra: [],
      outcome: '',
    }
  }
  function reset() {
    items = []
    phase = 0
    clock = 713
    quiet = false
    expanded = true
    level = 'sayDo'
    proposal = null
    resultPulse = false
    filter = 'all'
    query = ''
    page = '首页'
    tab = 0
    current = 0
    routeBack = '首页'
    items.push(
      make(
        'ask',
        '混剪上传后自动切片卡住',
        '混剪反馈群',
        'dingtalk',
        '商户现场显示 0 个场景，原片上传和智能分段都有可能卡住。',
        hints[0],
        '11:53',
        [ticket('定位混剪上传卡住的原因', 'answer', '查日志还缺商户 ID 或任务 ID。')],
        [
          ['11:51', 'codex', '我补交了原群里的型号、自测反馈和现场视频。'],
          ['11:16', 'dingtalk', '同事回复手机型号为华为 Mate 90，具体系统版本待确认。'],
          ['11:08', 'dingtalk', '你自测上传很快，已向同事索要原视频和型号。'],
          ['11:00', 'dingtalk', '我接下了排查任务，已委托 Codex 检查混剪链路。'],
        ],
      ),
    )
    items[0].facts = [
      '商户反馈每次上传都很慢。',
      '现场画面显示全屏加载，场景视频数量为 0。',
      '群里回复的手机型号为华为 Mate 90，尚未核实。',
    ]
    items.push(
      make(
        'ask',
        '账单明细导出字段调整',
        '结算产品组',
        'codex',
        '我补齐了交易渠道和手续费字段，12 个导出用例已通过。',
        '导出样例和测试结果已放好，等你验收。',
        '11:41',
        [
          ticket(
            '调整导出字段',
            'review',
            '交易渠道、手续费两列已加入。空手续费导出为 0.00。12 / 12 个用例通过。',
          ),
        ],
        [['10:12', 'dingtalk', '产品确认导出需包含交易渠道和手续费，空值保留两位小数。']],
      ),
    )
    items.push(
      make(
        'run',
        '中转站接入部署流水线',
        '研发协作群',
        'codex',
        '我正在核对测试环境的制品路径和下载权限。',
        '我会在检查结束后汇总结果。',
        '11:32',
        [
          ticket('核对制品路径', 'working', '已找到构建产物，正在核对下载权限。'),
          ticket('接入构建流程', 'done', '测试流水线构建成功。'),
        ],
        [['10:44', 'codex', '测试流水线构建通过，部署节点下载制品返回 403。']],
      ),
    )
    items.push(
      make(
        'watch',
        '商户进件资料校验',
        '进件项目群',
        'dingtalk',
        '产品同事会在下午补一份新的证件样例。',
        '我会留意群里的样例，收到后再核对。',
        '11:24',
      ),
    )
    items.push(
      make(
        'look',
        '结算报表增加门店筛选',
        '产品讨论群',
        'dingtalk',
        '产品正在讨论筛选范围，暂未确定排期。',
        '我会留意最终方案，暂不派工。',
        '11:05',
      ),
    )
    items.push(
      make(
        'watch',
        '收银台灰度验证',
        '客户端测试群',
        'dingtalk',
        '测试同事在两台设备上复测。',
        '等待测试结果，未约定具体时间。',
        '10:51',
      ),
    )
    items.push(
      make(
        'done',
        '退款回调重试验证',
        '支付研发群',
        'codex',
        '你已在 Codex 完成复测，重复通知只入账一次。',
        '目标已验证。',
        '10:37',
        [ticket('验证回调幂等性', 'done', '重试三次，仅入账一次。')],
      ),
    )
    items.push(
      make(
        'done',
        '更新对账接口说明',
        '文档协作群',
        'dingtalk',
        '同事确认文档已更新，接口示例与现网一致。',
        '无需继续跟进。',
        '09:48',
      ),
    )
  }
  reset()
  const status = (x) => '<span class="state ' + x.s + '">' + icon(colors[x.s], 'sm') + labels[x.s] + '</span>'
  const from = (x) => srcChip(x.source, x.source === 'codex' ? '执行会话' : x.place)
  const stage = (t) =>
    t.s === 'stopped'
      ? '已停止'
      : t.s === 'done'
        ? '<span class="fine">' + icon('ready') + ' 已完成</span>'
        : stageTag(t.s)
  const history = () =>
    items
      .flatMap((x) => x.events.map(([t, src, text]) => ({ t, src, text, x })))
      .sort((a, b) => b.t.localeCompare(a.t))
  const intro = (x) => (x.s === 'ask' ? x.next : x.progress)
  function toast(t) {
    $('#toast').textContent = t
    $('#toast').className = 'show'
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => ($('#toast').className = ''), 2600)
  }
  function log(x, src, text) {
    x.events.unshift([now(), src, text])
  }
  function complete(x, txt) {
    x.s = 'done'
    x.progress = txt
    x.next = '已达成目标，无需继续跟进。'
    x.tickets.forEach((t) => {
      t.s = 'done'
      t.desc = txt
    })
    log(x, 'ready', txt)
  }
  function changePhase(n) {
    const x = items[0]
    if (n !== phase + 1) return
    phase = n
    clock = Math.max(clock + 1, [713, 717, 728, 777][n])
    x.s = ['ask', 'mine', 'watch', 'done'][n]
    x.next = hints[n]
    if (n === 1) {
      x.progress = '你已在 Codex 接手排查，正在对照两边的截图。'
      log(x, 'codex', '你在原会话提出，现场看起来还没走到图片理解，可能是上传慢。')
      log(x, 'matter', '我暂停了重复提醒，没有再派工。')
    }
    if (n === 2) {
      x.progress = '你和 Codex 对比了截图，优先排查原片上传。原视频还没收到。'
      x.facts.push('你的自测有 5 个场景，商户现场为 0 个。')
      x.events.unshift(['11:58', 'codex', 'Codex 建议先查上传速度、文件大小和网络，仍无法排除智能分段。'])
      log(x, 'matter', '我把事项转为跟进中。原问题保留在排查工单，暂时不影响等原片。')
    }
    if (n === 3) {
      x.facts.push('模拟复测记录显示上传成功，商户确认可正常使用。')
      log(x, 'codex', '你在原会话完成复测，上传和自动切片均通过。')
      log(x, 'dingtalk', '商户反馈“已经正常了，可以混剪了”。')
      complete(x, hints[n])
      x.tickets[0].desc = '你补充了复测和现场确认，原排查目标已验收。编号未补，后续无需再查。'
      resultPulse = true
      setTimeout(() => {
        resultPulse = false
        document.querySelectorAll('[data-s="done"]').forEach((e) => (e.dataset.s = 'idle'))
      }, 2000)
    }
  }
  const verbs = ['模拟你在 Codex 发消息', '模拟结果回流', '模拟商户确认']
  const stepBtn = (cl = 'dark') =>
    items[0].s === 'stopped'
      ? b('reset', '重置演示', cl)
      : phase < 3
        ? b('step', verbs[phase], cl)
        : b('reset', '重新体验', cl)
  const codexLink = (cl) => b('codex', icon('codex') + '打开 Codex', cl)
  let replayTimer
  function action(x, cl = 'light') {
    if (x.s === 'done') return b('open:' + x.id, '查看结果', cl)
    if (x.id === 0 && !x.supplied && !x.reopened && x.s === ['ask', 'mine', 'watch'][phase])
      return codexLink(cl)
    if (x.id === 1 && x.s === 'ask') return b('review', '查看验收', cl)
    if (x.s === 'run') return b('result:' + x.id, '模拟执行结果', cl)
    if (x.s === 'ask') return b('review:' + x.id, '查看验收', cl)
    return b('add:' + x.id, '补充信息', cl)
  }
  function top() {
    return (
      '<header class="top">' +
      b('nav:首页', mateSVG('idle', 24) + 'SuperAgent', 'brand') +
      '<div class="switch">' +
      b('panel', 'DSH 面板', mode === 'panel' ? 'on' : '') +
      b('desktop', icon('desk') + 'Mate 桌面', mode === 'mate' ? 'on' : '') +
      '</div><div class="tools"><span class="demo">模拟数据</span>' +
      b('demo', icon('trigger') + '情景演示', 'light') +
      b('reset', '重置', 'plain') +
      '</div></header>'
    )
  }
  function navigation() {
    return (
      '<nav>' +
      names
        .map((n) => b('nav:' + n, n, n === page || (n === '事项' && page === '详情') ? 'selected' : ''))
        .join('') +
      '<div class="grow"></div>' +
      b('search', icon('queue') + '搜索事项 <kbd>⌘ K</kbd>', 'searchLink') +
      '</nav>'
    )
  }
  function head(txt, right = '') {
    return '<div class="heading"><h1>' + txt + '</h1>' + right + '</div>'
  }
  function group(t, arr, cmd = '') {
    return (
      '<div class="sectionHead"><h2>' +
      t +
      ' ' +
      count(arr.length) +
      '</h2>' +
      (cmd ? b(cmd, '查看全部 ' + nextArrow, 'link') : '') +
      '</div>'
    )
  }
  const shortSource = (x) =>
    '<span class="meta">' +
    icon(x.source, 'sm') +
    ' ' +
    (x.source === 'codex' ? 'Codex' : x.place) +
    '</span>'
  function card(x) {
    return (
      '<article class="item ' +
      x.s +
      '"><button class="bodyBtn" data-do="open:' +
      x.id +
      '"><strong>' +
      x.title +
      '</strong><p>' +
      intro(x) +
      '</p><div class="meta">' +
      shortSource(x) +
      '<i>·</i>' +
      x.events[0][0] +
      (x.tickets.length ? '<i>·</i>' + x.tickets.length + ' 张工单' : '') +
      '</div></button><div class="acts">' +
      action(x, x.id === 0 ? 'dark' : 'light') +
      (x.id === 0 && !x.supplied ? b('answer', '回答', 'plain') : '') +
      '</div></article>'
    )
  }
  function brief(x) {
    return (
      '<button data-do="open:' +
      x.id +
      '" class="brief"><div><strong>' +
      x.title +
      '</strong><p>' +
      x.progress +
      '</p></div>' +
      status(x) +
      nextArrow +
      '</button>'
    )
  }
  function stream(list, feed = false) {
    return (
      '<div class="stream">' +
      list
        .map(
          ({ t, src, text, x }) =>
            '<button data-do="' +
            (feed
              ? 'open:' + x.id
              : 'evidence:' + x.id + ':' + x.events.findIndex((e) => e[0] === t && e[2] === text)) +
            '"><span class="node">' +
            icon(src) +
            '</span><div class="grow"><div class="meta"><b>' +
            (feed ? x.title : ICONS[src][0]) +
            '</b><time>' +
            t +
            '</time></div><p>' +
            esc(text) +
            '</p></div></button>',
        )
        .join('') +
      '</div>'
    )
  }
  function home() {
    let ask = ids('ask'),
      rest = ids('mine', 'run', 'watch', 'look')
    const stats = [
      ['ask', '需要你'],
      ['run', '执行中'],
      ['follow', '持续跟进'],
      ['done', '今日完成'],
    ]
    return (
      head('工作概览', '<div class="date">' + icon('calendar') + '12 月 19 日 · 周六</div>') +
      '<div class="stats">' +
      stats
        .map(([k, t]) => {
          let n = k === 'follow' ? ids('watch', 'mine', 'look').length : ids(k).length
          return b(
            'filter:' + k,
            '<span class="metricIcon ' +
              k +
              '">' +
              icon(colors[k] || 'subscribe') +
              '</span><span>' +
              t +
              '<b>' +
              n +
              '</b></span>' +
              nextArrow,
            'stat',
          )
        })
        .join('') +
      '</div>' +
      '<div class="columns"><div>' +
      group('需要你', ask) +
      '<div class="box">' +
      (ask.map(card).join('') || '<div class="empty">暂时没有需要你处理的事。</div>') +
      '</div>' +
      group('正在推进和跟进', rest, 'filter:active') +
      '<div class="box">' +
      rest.map(brief).join('') +
      '</div></div><aside><div class="sectionHead"><h2>今日动态</h2>' +
      b('nav:消息', '全部动态 ' + nextArrow, 'link') +
      '</div><div class="box feed">' +
      stream(history().slice(0, 6), true) +
      '</div></aside></div>'
    )
  }
  function list() {
    const groups = {
      stopped: '已停止',
      all: '全部',
      ask: '需要你',
      run: '执行中',
      mine: '你在推进',
      follow: '持续跟进',
      done: '已完成',
      active: '推进和跟进',
    }
    let arr = items.filter(
      (x) =>
        (filter === 'all' ||
          (filter === 'follow' && ['watch', 'look', 'mine'].includes(x.s)) ||
          (filter === 'active' && ['watch', 'look', 'mine', 'run'].includes(x.s)) ||
          filter === x.s) &&
        [x.title, x.place, x.progress, x.next, ...x.events.flat()]
          .join(' ')
          .toLowerCase()
          .includes(query.toLowerCase()),
    )
    return (
      head(
        '事项 ' + count(arr.length),
        '<input id="find" placeholder="搜索标题、来源、消息" value="' +
          esc(query) +
          '" aria-label="搜索事项">',
      ) +
      '<div class="chips">' +
      Object.entries(groups)
        .filter(([k]) => (k !== 'active' || filter === k) && (k !== 'stopped' || ids('stopped').length))
        .map(([k, t]) => b('filter:' + k, t, filter === k ? 'chosen' : ''))
        .join('') +
      '</div><div class="box">' +
      (arr
        .map(
          (x) =>
            '<button class="listRow" data-do="open:' +
            x.id +
            '"><div><strong>' +
            x.title +
            '</strong><p>' +
            esc(x.progress) +
            '</p></div>' +
            shortSource(x) +
            '<span class="meta">' +
            (x.tickets.length ? x.tickets.length + ' 张工单' : '未派工') +
            '</span>' +
            status(x) +
            '<time>' +
            x.events[0][0] +
            '</time>' +
            nextArrow +
            '</button>',
        )
        .join('') || '<div class="empty">没有匹配的事项。' + b('filter:all', '清除筛选', 'link') + '</div>') +
      '</div>'
    )
  }
  function detail() {
    const x = items[current]
    const ticketView =
      x.tickets
        .map(
          (t, i) =>
            '<div class="field">' +
            row(
              icon('ticket'),
              '<strong>#0' + (x.tickets.length - i) + ' ' + t.title + '</strong>',
              stage(t),
            ) +
            '<p>' +
            esc(t.desc) +
            '</p>' +
            (t.s === 'answer'
              ? b('answer', '补充工单信息', 'light')
              : t.s === 'review'
                ? b('review:' + x.id, '查看验收', 'light')
                : '') +
            '</div>',
        )
        .join('') || '<div class="empty">这件事只需留意，目前没有派工。</div>'
    const field = (t, v) => '<div class="field"><b>' + t + '</b><p>' + esc(v) + '</p></div>'
    const memo =
      field('已知事实', [...(x.facts.length ? x.facts : [x.events.at(-1)[2]]), ...x.extra].join('\n')) +
      field(
        '假设',
        x.id === 0
          ? phase >= 2
            ? '原片上传慢优先排查，智能分段耗时仍有可能。鸿蒙兼容性尚未证实。'
            : '原片上传、智能分段或设备兼容性，均待核实。'
          : '暂无需要验证的假设。',
      ) +
      field(
        '决定',
        x.s === 'done'
          ? '已核对结果，结束跟进。'
          : x.id === 0 && phase
            ? '你已接手排查，暂停重复派工。'
            : '暂无新决定。',
      ) +
      field(
        '未决问题',
        x.id === 0 && !x.supplied && phase < 3
          ? '商户 ID 或任务 ID 尚未补齐。' + (phase === 2 ? '目前仍可等待原片，无需重复询问。' : '')
          : x.s === 'ask'
            ? x.next
            : '暂无。',
      )
    const sources = [...new Set(x.events.map((e) => e[1]))]
      .map(
        (src) =>
          '<div class="field">' +
          row(
            icon(src),
            '<strong>' +
              ICONS[src][0] +
              ' · ' +
              (src === 'dingtalk' ? x.place : src === 'codex' ? '关联会话' : '事项记录') +
              '</strong>',
          ) +
          x.events
            .map(([t, k, v], i) =>
              k === src
                ? b('evidence:' + x.id + ':' + i, '<time>' + t + '</time> ' + esc(v) + nextArrow, 'sourceBtn')
                : '',
            )
            .join('') +
          '</div>',
      )
      .join('')
    return (
      b('back', '‹　返回' + routeBack, 'plain back') +
      head(x.title, status(x)) +
      '<div class="columns details"><div><div class="box summary">' +
      field('当前进展', x.progress) +
      field('下一步', x.next) +
      '</div><div class="subtabs">' +
      ['动态时间线', '认知与记忆', '工单 ' + x.tickets.length, '关联信息']
        .map((n, i) => b('tab:' + i, n, tab === i ? 'selected' : ''))
        .join('') +
      '</div><div class="box detailContent">' +
      [stream(history().filter((e) => e.x === x)), memo, ticketView, sources][tab] +
      '</div></div><aside>' +
      (x.id === 0
        ? '<div class="box pad"><h2>关联会话</h2><p>Codex · 混剪上传异常排查</p>' +
          codexLink('light') +
          '</div>'
        : '') +
      '<div class="box pad"><h2>事项操作</h2><div class="stack">' +
      (['done', 'stopped'].includes(x.s)
        ? b('reopen:' + x.id, '恢复跟进')
        : ((x.id !== 0 || x.supplied) && x.s !== 'watch' && x.s !== 'look' ? action(x, 'dark') : '') +
          (x.id === 0 && !x.supplied && x.s === 'ask'
            ? b('answer', '补充编号')
            : b('add:' + x.id, '补充信息')) +
          (x.s === 'look' || (x.s === 'watch' && x.id !== 0) ? b('propose:' + x.id, '交给助手') : '') +
          b('end:' + x.id, '结束事项', 'plain')) +
      '</div></div><div class="pad meta">' +
      icon('subscribe') +
      ' 关联来源 · ' +
      (x.source === 'codex' ? 'Codex' : x.place) +
      '<br>最近更新 ' +
      x.events[0][0] +
      '</div></aside></div>'
    )
  }
  function scenario() {
    if (items[0].supplied || items[0].s === 'stopped' || items[0].reopened)
      return (
        '<div class="box pad scenario"><h2>混剪上传异常</h2><p>' +
        items[0].progress +
        '</p>' +
        b('reset', '重置Codex 联动演示', 'light') +
        '</div>'
      )
    return (
      '<div class="box pad scenario"><div class="meta">Codex 联动演示 <span>' +
      (phase + 1) +
      ' / 4</span></div><h2>混剪上传异常</h2><div class="steps">' +
      stages.map((s, i) => '<span class="' + (i <= phase ? 'past' : '') + '">' + s + '</span>').join('') +
      '</div><p>' +
      scenarioTips[phase] +
      '</p>' +
      stepBtn() +
      '</div>'
    )
  }
  function settings() {
    return (
      '<div class="box pad"><h2>主动程度</h2><p>只影响本原型里的导出测试演示。合并和发布始终只提醒。</p><div class="chips">' +
      Object.keys(AUTO)
        .map((k) => b('level:' + k, autoTag(k), level === k ? 'chosen' : ''))
        .join('') +
      '</div>' +
      b('quiet', icon('dnd') + (quiet ? '结束勿扰' : '开启勿扰')) +
      '</div>'
    )
  }
  function extra() {
    if (page === '设置') return head(page) + settings()
    if (page === '评测')
      return (
        head('场景评测') +
        '<div class="box pad"><h2>混剪上传 · 交互检查</h2><p>逐步检查当前演示中的界面状态。这里不运行真实模型。</p>' +
        stages
          .map(
            (s, i) =>
              '<div class="listRow">' +
              icon(phase >= i ? 'ready' : 'waiting') +
              ' ' +
              s +
              ' · ' +
              hints[i] +
              '</div>',
          )
          .join('') +
        b('demo', '情景演示', 'light') +
        '</div>'
      )
    if (page === '消息中心')
      return (
        head(page) +
        '<p>当前原型中的模拟记录，按来源查看。</p><div class="box">' +
        ['dingtalk', 'codex', 'matter', 'ready']
          .map((src) =>
            b(
              'source:' + src,
              icon(src) +
                '<strong>' +
                ICONS[src][0] +
                '</strong><div class="grow"></div>' +
                history().filter((e) => e.src === src).length +
                ' 条记录 ' +
                nextArrow,
              'brief',
            ),
          )
          .join('') +
        '</div>'
      )
    return head('消息') + '<div class="box pad">' + stream(history(), true) + '</div>'
  }
  function dock() {
    const x = items[0]
    const btn = (x) =>
      '<button class="mateRow" data-do="peek:' +
      x.id +
      '"><div class="grow"><strong>' +
      x.title +
      '</strong><p>' +
      intro(x) +
      '</p></div>' +
      (x.s === 'ask' || x.s === 'run' ? stage(x.tickets[0]) : judgeTag(x.s === 'mine' ? 'none' : 'wait')) +
      '</button>'
    const part = (title, list) =>
      list.length
        ? '<section><h3>' + title + ' ' + count(list.length) + '</h3>' + list.map(btn).join('') + '</section>'
        : ''
    return (
      '<div class="floatPanel"><div class="fphead">' +
      mateSVG(quiet ? 'holding' : 'listening', 24) +
      '<strong>超级助手</strong><div class="grow"></div>' +
      b('quiet', icon('dnd') + (quiet ? '结束勿扰' : '勿扰'), quiet ? 'btn go' : 'btn') +
      b('toggle', '×', 'close') +
      '</div><div class="fpbody">' +
      (quiet ? '' : part('要你', ids('ask'))) +
      part('手上在做', ids('run')) +
      part('替你盯着', ids('mine', 'watch')) +
      part('在留意的事', ids('look')) +
      part('攒着等你空', quiet ? ids('ask') : []) +
      '</div><div class="fpfoot">' +
      b('auto', '主动程度 <div class="grow"></div>' + autoTag(level) + nextArrow, 'brief') +
      b('talk', icon('reply') + ' 跟它说话…', 'talk') +
      '</div></div>'
    )
  }
  function bubble() {
    const x = items[0]
    if (quiet) return ''
    if (proposal !== null)
      return (
        '<div class="speech">' +
        row(lvTag('heavy'), '<b>我准备补导出测试</b>') +
        '<p>我会在 <b id="seconds">' +
        remaining() +
        '</b> 秒后开始，只运行本地测试。</p>' +
        why() +
        row(b('hold', '等等', 'btn stop'), b('send', '现在开始', 'btn go')) +
        '</div>'
      )
    if (resultPulse) return '<div class="speech">你做完了混剪复测，我已把结果放在桌上。</div>'
    if (phase === 0 && !x.supplied && x.s === 'ask')
      return (
        '<div class="speech">' +
        row(lvTag('heavy'), '<strong>混剪上传卡住</strong>') +
        '<p>' +
        x.next +
        '</p>' +
        srcChip('dingtalk', '混剪反馈群', '同事') +
        '<div class="scopes">' +
        scopeChip('核对服务端记录') +
        scopeChip('修改代码', true) +
        '</div>' +
        reason('群内点名排查', '明确委托 · 只读排查') +
        row(codexLink('btn go'), b('answer', '补充编号', 'btn')) +
        '</div>'
      )
    return ''
  }
  function reason(basis, policy) {
    return (
      '<details><summary>为什么能做</summary><p>' +
      basis +
      '。' +
      policy +
      '。团队规则禁止自动合并和发布。主动程度「' +
      AUTO[level][0] +
      '」，策略版本 3。</p></details>'
    )
  }
  function why() {
    return (
      from(items[1]) +
      '<div class="scopes">' +
      scopeChip('本地导出测试') +
      scopeChip('合并或发布', true) +
      '</div>' +
      reason('已委托核对导出结果', '推断下一步 · 仅限测试')
    )
  }
  function desktop() {
    const mood = quiet
      ? 'holding'
      : proposal !== null
        ? 'countdown'
        : resultPulse
          ? 'done'
          : phase === 0 && !items[0].supplied && items[0].s === 'ask'
            ? 'wants'
            : ids('run').length
              ? 'working'
              : 'idle'
    let notes = ids('done')
      .filter((x) => x.outcome !== 'taken' && x.id !== 7)
      .slice(0, 2)
    return (
      '<div class="desktop">' +
      wallpaper +
      '<div class="menubar">' +
      b('toggle', mateSVG(mood, 16) + ' Mate', '') +
      '<div class="grow"></div>' +
      (quiet ? '勿扰已开启　' : '') +
      '12月19日 周六　' +
      now() +
      '</div>' +
      (quiet
        ? ''
        : '<div class="notes">' +
          notes
            .map((x) =>
              b(
                'take:' + x.id,
                '<span class="k">' +
                  icon('desk', 'sm') +
                  ' 放你桌上 · ' +
                  x.events[0][0] +
                  '</span><b>' +
                  x.title +
                  '</b><small>' +
                  esc(x.progress) +
                  '</small>',
                'note',
              ),
            )
            .join('') +
          '</div>') +
      (expanded ? dock() : '') +
      '<div class="buddy">' +
      bubble() +
      b('toggle', mateSVG(mood, 56) + (quiet ? count(ids('ask').length) : ''), 'buddyBtn ' + mood) +
      '</div></div>'
    )
  }
  function draw(scroll = false) {
    root.innerHTML =
      top() +
      (mode === 'mate'
        ? desktop()
        : '<div class="panel">' +
          navigation() +
          '<main>' +
          (page === '首页' ? home() : page === '事项' ? list() : page === '详情' ? detail() : extra()) +
          '</main></div>')
    if (scroll) window.scrollTo(0, 0)
  }
  function modal(title, body) {
    popup.innerHTML =
      '<div class="modalHead"><h2>' + title + '</h2>' + b('close', '×', 'close') + '</div>' + body
    if (!popup.open) popup.showModal()
    popup.scrollTop = 0
  }
  function view(x) {
    modal(
      x.title,
      from(x) +
        '<p>' +
        esc(x.progress) +
        '</p><p>' +
        esc(x.next) +
        '</p><div class="buttons">' +
        b('open:' + x.id, '事项详情') +
        (x.s === 'done' ? '' : action(x, 'dark')) +
        '</div>',
    )
  }
  function promptText(x, talk = false) {
    modal(
      talk ? '跟它说话' : '补充信息',
      '<p>' +
        (talk ? '把补充内容记到哪件事？' : x.title) +
        '</p>' +
        (talk
          ? '<select id="dest">' +
            items.map((y) => '<option value="' + y.id + '">' + y.title + '</option>').join('') +
            '</select>'
          : '') +
        '<form id="entry"><textarea required maxlength="300" aria-label="补充内容" placeholder="输入进展或线索，仅本次模拟可见"></textarea><div class="buttons">' +
        b('close', '取消') +
        '<button class="dark">记入事项</button></div></form>',
    )
    $('textarea').focus()
    $('#entry').onsubmit = (e) => {
      e.preventDefault()
      const text = $('textarea').value.trim()
      if (!text) return
      const dest = $('#dest') ? items[Number($('#dest').value)] : x
      if (!dest) return
      clock++
      dest.extra.push(text)
      log(dest, 'matter', '你补充了「' + text + '」')
      popup.close()
      draw()
      toast('已记入事项时间线。未发送到外部。')
    }
  }
  let timer
  function remaining() {
    return Math.max(0, Math.ceil((proposal - Date.now()) / 1000))
  }
  function startStep() {
    if (quiet) {
      toast('勿扰中，结束勿扰后再启动演示。')
      return
    }
    mode = 'mate'
    expanded = true
    if (level === 'remind') {
      draw()
      toast('只提醒模式，我建议补一轮导出测试。')
      return
    }
    if (level === 'ask') {
      draw()
      modal('要补一轮导出测试吗？', why() + row(b('close', '取消'), b('send', '同意执行', 'dark')))
      return
    }
    if (level === 'do') {
      sendStep()
      return
    }
    proposal = Date.now() + 6000
    clearInterval(timer)
    timer = setInterval(() => {
      if (!proposal) return clearInterval(timer)
      if ($('#seconds')) $('#seconds').textContent = remaining()
      if (!remaining()) sendStep()
    }, 150)
    draw()
  }
  function sendStep() {
    clearInterval(timer)
    proposal = null
    const x = items[1]
    if (x.s !== 'ask' || quiet) {
      draw()
      toast('事项已变化，取消这一步。')
      return
    }
    x.s = 'run'
    x.progress = '我正在本地补跑导出测试，原验收记录保留。'
    x.next = '跑完后请你验收。'
    x.tickets.unshift(ticket('补跑本地导出测试', 'working', '仅运行本地测试，不发布。'))
    log(x, 'codex', x.progress)
    draw()
    toast('已模拟派工，可在手上在做中查看。')
  }
  function act(cmd) {
    const [k, v, w] = cmd.split(':'),
      x = items[Number(v)] || items[0]
    const was = popup.open
    if (was) popup.close()
    if (k === 'close') return
    if (proposal && !['hold', 'send', 'toggle'].includes(k)) {
      clearInterval(timer)
      proposal = null
      draw()
      toast('切换操作，已暂停自动派工。')
    }
    if (k === 'demo')
      return modal(
        '情景演示',
        scenario() +
          '<div class="stack">' +
          b('countdown', '体验先说后做 · 6 秒') +
          b('review:1', '查看导出结果与验收') +
          b('reset', '重置全部模拟数据', 'plain') +
          '</div>',
      )
    switch (k) {
      case 'desktop':
        mode = 'mate'
        expanded = true
        break
      case 'panel':
        mode = 'panel'
        break
      case 'nav':
        mode = 'panel'
        page = v
        filter = 'all'
        query = ''
        break
      case 'filter':
        mode = 'panel'
        page = '事项'
        filter = v
        query = ''
        break
      case 'toggle':
        expanded = !expanded
        break
      case 'open':
        if (page !== '详情') routeBack = page
        page = '详情'
        current = x.id
        mode = 'panel'
        tab = 0
        break
      case 'tab':
        tab = Number(v)
        draw()
        return
      case 'back':
        page = routeBack
        break
      case 'search':
        mode = 'panel'
        page = '事项'
        filter = 'all'
        query = ''
        draw(true)
        $('#find').focus()
        return
      case 'reset':
        clearTimeout(replayTimer)
        reset()
        toast('已恢复到 11:53 的模拟现场。')
        break
      case 'codex':
        return modal(
          'Codex · 原会话预览',
          '<p>混剪上传异常排查</p>' +
            items[0].events.filter(e => e[1] === 'codex').reverse()
              .map(([t, , text]) => '<div class="sample"><time>' + t + '</time><p>' + esc(text) + '</p></div>').join('') +
            '<p>这里只展示模拟会话。打开或阅读不会改变事项状态。</p>' +
            b('close', '返回'),
        )
      case 'step':
        if (items[0].s === 'stopped' || (items[0].s === 'done' && phase !== 3)) {
          reset()
          break
        }
        clearTimeout(replayTimer)
        changePhase(phase + 1)
        if (phase === 1)
          replayTimer = setTimeout(() => {
            if (phase !== 1 || items[0].s !== 'mine' || items[0].supplied || items[0].reopened) return
            changePhase(2)
            draw()
            if (!quiet) toast('Codex 已回传分析结果。我会继续盯着原片。')
          }, 4000)
        draw()
        if (!quiet)
          toast(
            ['', '已暂停同一步派工。', '已转为跟进中，原问题仍保留。', '验收完成，结果已放在桌上。'][phase],
          )
        return
      case 'peek':
        return view(x)
      case 'evidence': {
        let [t, src, msg] = x.events[Number(w)]
        return modal('动态依据', row(icon(src), ICONS[src][0], t) + '<p>' + esc(msg) + '</p>' + fieldRef(x))
      }
      case 'source':
        return modal(
          ICONS[v][0] + ' · 模拟记录',
          stream(
            history().filter((e) => e.src === v),
            true,
          ) || '暂无记录',
        )
      case 'answer': {
        modal(
          '回答排查工单',
          '<p>我会把这条线索补给原排查工单，继续核对服务端记录。</p><form id="answerForm"><input required maxlength="48" aria-label="模拟编号" placeholder="输入模拟商户 ID 或任务 ID"><p>请使用虚构编号，仅用于本地演示。</p><div class="buttons">' +
            b('close', '取消') +
            '<button class="dark">提交回答</button></div></form>',
        )
        $('#answerForm input').focus()
        $('#answerForm').onsubmit = (e) => {
          e.preventDefault()
          const code = $('#answerForm input').value.trim()
          if (!code) return
          const a = items[0]
          a.supplied = true
          a.s = 'run'
          clock++
          a.tickets[0].s = 'working'
          a.tickets[0].desc = '已补交编号，正在核对相关记录。'
          a.progress = '你补充了编号，我正在核对服务端记录。'
          a.next = '我会把核查结果交给你验收。'
          log(a, 'matter', '你补充了模拟编号 ' + code + '，我已转给原工单。')
          a.extra.push('已补充编号 ' + code)
          popup.close()
          draw()
          toast('已模拟补交，继续原排查工单。')
        }
        return
      }
      case 'add':
        return promptText(x)
      case 'talk':
        return promptText(x, true)
      case 'review': {
        const a = items[v ?? 1]
        if (a.s !== 'ask' || (a.id === 0 && !a.supplied)) return view(a)
        return modal(
          '验收 · ' + a.title,
          '<p>' +
            a.tickets[0].desc +
            '</p>' +
            (a.id === 1
              ? '<div class="sample"><b>交易渠道　　 手续费</b><br>支付宝　　　 0.60<br>银行卡　　　 0.00</div>'
              : '') +
            from(a) +
            '<div class="buttons">' +
            b('reject:' + a.id, '退回补充') +
            b('approve:' + a.id, '验收通过', 'dark') +
            '</div>',
        )
      }
      case 'reject':
        x.s = 'run'
        x.tickets[0].s = 'working'
        x.progress = '你退回了结果，我正在补充验证证据。'
        log(x, 'codex', x.progress)
        break
      case 'approve':
        clock++
        if (x.id === 0) {
          x.s = 'watch'
          x.tickets[0].s = 'done'
          x.progress = '排查结论已验收，商户使用情况仍待确认。'
          x.next = '等待商户复测反馈。'
          log(x, 'ready', x.progress)
          toast('工单已完成，事项继续跟进。')
          break
        }
        complete(x, '你已验收通过，相关工单已完成。')
        toast('验收通过，已移至今日完成。')
        break
      case 'result':
        clock++
        x.s = 'ask'
        x.tickets[0].s = 'review'
        x.tickets[0].desc =
          x.id === 0
            ? '服务端记录显示原片上传耗时较长，分段请求正常。待验收的是排查结论。'
            : x.id === 1
              ? '本地补测 3 项通过，导出空值格式正确。'
              : x.id === 2
                ? '已验证制品路径，测试节点下载成功。'
                : '已核对现有记录，结果等待你确认。'
        x.progress = x.tickets[0].desc
        x.next = '我已放好验证结果，等你验收。'
        log(x, 'codex', x.progress)
        break
      case 'take':
        x.outcome = 'taken'
        draw()
        return view(x)
      case 'end':
        return modal(
          '结束这件事？',
          '<p>模拟停止后续跟进和未完成工单，保留已有记录。不会把未验证的结果标为成功。</p>' +
            row(b('close', '取消'), b('finish:' + x.id, '停止跟进', 'dark')),
        )
      case 'finish':
        x.s = 'stopped'
        x.progress = '你已停止跟进，记录已保留。'
        x.next = '暂停后不再主动执行。'
        x.tickets.forEach((t) => {
          if (t.s !== 'done') t.s = 'stopped'
        })
        log(x, 'matter', x.progress)
        break
      case 'reopen':
        x.reopened = true
        x.s = 'watch'
        x.progress = '你已恢复跟进，历史工单保持原状。'
        x.next = '我会留意后续消息。'
        log(x, 'matter', x.progress)
        break
      case 'quiet':
        quiet = !quiet
        toast(quiet ? '勿扰已开启，新的提醒先攒着。' : '勿扰已结束，已重新核对待处理事项。')
        break
      case 'auto':
        return modal('主动程度', settings())
      case 'level':
        level = v
        draw()
        if (was) modal('主动程度', settings())
        return
      case 'countdown':
        if (items[1].s !== 'ask')
          return modal(
            '导出测试已处理',
            '<p>这条演示使用账单导出事项。重置后可重新体验。</p>' + b('reset', '重置全部模拟数据'),
          )
        return startStep()
      case 'hold':
        proposal = null
        clearInterval(timer)
        toast('已拦下，没有新增工单。')
        break
      case 'send':
        return sendStep()
      case 'propose':
        return modal(
          '交给助手',
          '<p>我会在当前事项下核对已有资料，整理一份缺失信息清单。仅限模拟，不联系他人。</p>' +
            from(x) +
            '<div class="buttons">' +
            b('close', '取消') +
            b('dispatch:' + x.id, '确认派工', 'dark') +
            '</div>',
        )
      case 'dispatch':
        x.s = 'run'
        x.tickets.unshift(ticket('核对已有资料', 'working', '只读核对本事项下的资料。'))
        x.progress = '我正在整理缺失信息清单。'
        x.next = '完成后交给你验收。'
        clock++
        log(x, 'codex', x.progress)
        break
    }
    draw(!['toggle', 'quiet', 'hold', 'level'].includes(k))
  }
  function fieldRef(x) {
    return '<div class="field">所属事项 · ' + x.title + '</div>'
  }
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-do]')
    if (el) act(el.dataset.do)
    else if (e.target === popup && e.offsetX < 0) popup.close()
  })
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault()
      act('search')
    }
  })
  document.addEventListener('input', (e) => {
    if (e.target.id === 'find' && !e.isComposing) {
      query = e.target.value
      const pos = e.target.selectionStart
      draw()
      $('#find').focus()
      $('#find').setSelectionRange(pos, pos)
    }
  })
  if (location.hash === '#mate') mode = 'mate'
  if (location.hash === '#detail') {
    page = '详情'
    current = 0
  }
  draw()
})()
