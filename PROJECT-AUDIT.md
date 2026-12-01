# dsh-superagent 项目盘点:目的、功能、设计语言与设计资产

> 来源:仓库内文档(`README.md`、`docs/000` 至 `docs/003`、`docs/005`、`docs/007` 前半部分)和 `src/client/` 下的实际代码。
> 未覆盖:`docs/004`、`006`、`008`、`SETUP.md`,以及 `AGENTS.md` 指向的 Obsidian 研究地图(`/Users/tupac/doc/SuperAgent/研究地图.md`)。

---

## 一、项目目的与功能

### 1. 一句话

dsh-superagent 是 DeepSeek Harness (DSH) 的一个插件包(bundle)。它是一个主动型智能体:在团队的钉钉或飞书里监听请求,判断是否该接单,接单后派给执行器干活,再把结果回到原对话。README 声明它是研究原型,不是官方产品,也不能直接用于生产。

### 2. 目的:尽量少占用人的注意力

核心原则(`docs/000-philosophy.md`):**花最少的人类注意力,给最多的价值。** 一个能替整个团队行动的智能体,也能浪费整个团队的注意力。

- **只在被要求时行动。** 要么有被允许的人直接 @ 它,要么有团队写的规则授权。主动工作默认只记录"本来会做什么"。
- **只在有人需要行动或能用上结果时发言。** 接单时确认一次,干活时保持安静,有结果、需要决定或做不下去时才再说话,每次只问一个具体问题。
- **按影响停手,不按工作量停手。** 局部改动做到可评审的结果,需要设计决策的改动带着明确问题停下。
- **如实汇报。** 草稿标为未完成,失败就说失败。
- **设计上少概念、少设置。** 默认值能解决的不做设置,团队能用文字描述的行为写成 prompt。
- **运营者承担责任。** 建议从短白名单和"只记录"模式开始。噪音大就把 prompt 改短改严,不要用它批量制造 PR 或广播消息。

### 3. 工作流程

```
来源 Source → 触发 Trigger → 线程 Thread → 评估 Eval → 工单 Ticket → 派工 Assignment → 执行器 Executor → 渠道 Channel 回到来源
```

1. **来源**产生事件。已实现:飞书(实时事件、历史补读、订阅话题);挂载 HiFox 试点后的钉钉(@ 和引用)。
2. **触发**是一条不可变的事件,按线程归类。
3. **评估**分两层。准入(gate)是确定性规则,判断谁能发起工作、强度如何。研判(assessment)由主 Session 的模型判断。结果有四种:接单 accept、停止 stop、忽略 ignore、未完成 unavailable。
4. **接单**会创建带**授权(Mandate)**的**工单**。授权记录策略版本、范围、强度、命中规则和发起人身份,创建后不可变,只有人工停止或策略不再成立时才撤销。
5. **派工**把工单绑定到一个执行器:一个 DSH Session 加一个独立目录;钉钉场景下则是 HiFox 的任务和 Run。工单有自己的状态,不跟着执行器走。
6. **订阅与扇出**:接单后,同一线程里的后续消息直接送达工单的执行器,不再走评估,也不需要再 @ 智能体。已结束的工单遇到人的新消息,会在原授权下恢复。

### 4. 领域概念(`docs/001-domain.md`)

| 概念 | 中文 | 含义 |
| --- | --- | --- |
| Source | 来源 | 一类事件流;kind 是可复用实现,instance 是一份配置 |
| Trigger | 触发 | 一条不可变事件,审计和幂等的单位 |
| Thread | 线程 | 按时间排列的触发;同一时刻最多运行一个 Eval |
| Correlation | 关联 | 线程之间的关系,只补充上下文,不做路由 |
| Channel | 渠道 | 线程的写入侧(确认、回复、PR、已解决评审) |
| Policy | 策略 | 带版本的评估规则,以及每个来源的白名单、同步、bot 列表、准入表 |
| Eval | 评估 | 把一批触发变成一个决定,自身无状态 |
| Mandate | 授权 | 接单授予的内容:策略版本、范围、强度、命中规则 |
| Ticket | 工单 | 一个被授权的工作单元,只有 Eval 能创建 |
| Assignment | 派工 | 工单与一个执行器实例的绑定 |
| Subscription | 订阅 | 工单与线程的多对多关系,由线程持有 |

被明确拒绝的设计包括:把"人"做成实体、跨来源映射身份、工单状态跟随 DSH Session、策略变更时取消运行中的工单、让 Eval 自己调度延迟触发。

### 5. 授权模型(`docs/002-authorization.md`)

- 白名单内的人 @ 智能体,是**明确**请求(explicit)。
- 白名单外的人跟进,或白名单内 bot 发的消息,是**推断**候选(inferred)。
- 其他 bot 不准入。accept 模式为 `off` 时,所有推断情形都不准入。
- 每个来源有一张准入表,按接收范围(指定群、其他群、私聊)和三种情形配置:明确、推断、忽略。
- 消息、评论和引用文档只是决策输入,改不了权限。
- 执行器可以把超出工单范围的消息交还(hand back),消息再进入新一轮 Eval。

### 6. 执行(`docs/003-execution.md`)

- **工单阶段**按顺序匹配:输入未送达、等待回答、等待评审、受阻或失败、排队、等待触发(idle)、执行中。前四个"需要人"的阶段是面板重点。
- **执行器 Session** 每个工单一个,名为 `worker-<ticket id>`,以操作者的系统用户身份无需审批地运行命令。前台命令 5 秒后转后台,新消息能在下一步送达。文档明确说这只是默认约束,不是安全边界。
- **准备命令**在首次派工前运行一次(例如 `git worktree`),时限 10 分钟。
- **并发**有槽位限制,另留一个额外槽位,保证人的消息或状态询问不被新任务挤掉。
- **后台任务**每轮结束后最多 30 分钟,超时 shell 任务会被终止。
- **恢复**:重启后恢复 HiFox 卡片和 Run 的追踪,被中断的派工带着恢复说明重启。
- **报告**有六种:进展、等待、就绪、受阻、失败、无需处理。执行器用结构化字段向人提问。

### 7. 管理面板(`docs/005-panel.md`)

DSH Web 侧栏里的 **Superagent** 面板,回答三个问题:有事要我处理吗,系统健康吗,一件事从触发到评估到工单的历史是什么。

| Tab | 内容 |
| --- | --- |
| Overview | 需处理的工单、系统问题、24 小时活动计数、执行器负载 |
| Source | 来源状态、配置问题、被过滤的触发和丢弃的消息 |
| Trigger | 按订阅中、评估中、24 小时新触发、全部筛选线程 |
| Eval | 决定及其原因、命中的规则 |
| Execution | 执行器状态、暂停处理、按阶段筛选工单及详情 |
| Settings | 来源、评估、执行、Prompts、部署;每组带保存历史 |

可做的操作:搜索触发和工单、重新评估某条消息、重试或停止工单、取消订阅、暂停处理、编辑 prompt(含对比、历史、默认值更新提示)、配置来源准入和执行器。

### 8. 技术构成

| 层 | 内容 |
| --- | --- |
| `src/core` | 领域核心。Engine 是唯一写入者,同步事务,拆成 Intake、Evals、Tickets、Assignments、Replies 五个部分 |
| `src/app` | 运行时与胶水:Runtime(组合根)、Settings、Setup、Passes(每 2 秒一轮)、Outbox、Effects、Notices、Sessions、Store、Dreaming(记忆整理)、HiFox 桌面集成 |
| `src/sources` | 飞书来源实现;钉钉监听脚本在 `scripts/dingtalk-listener.py` |
| `src/client` | 面板前端(React 18),31 个 TS/TSX 文件 |
| `prompts/` | orchestrator、worker、admission、handoff、dispatch、replies,以及 `team/` 下的团队规范 |
| `skills/` | 飞书 skill |
| 存储 | 本地状态目录,`proper-lockfile` 加锁 |
| 测试 | `tests/` 下约 70 个 spec,vitest |
| 构建 | tsdown;`pnpm check` 依次运行 typecheck、test、build |

运行条件:Node 22.19 或更高,DSH `^0.2.1-alpha.2`。

### 9. 复用边界

概念和规则可复用:来源、触发、线程、策略、评估、授权、工单、派工、订阅。随部署而定的是:来源的具体实现、策略内容、执行器、渠道实现。`docs/008-cookbook.md` 讲如何新增一个来源。

---

## 二、设计语言

本项目没有独立的视觉品牌。所有视觉继承宿主 DSH 的设计令牌。

### 1. 令牌(全部来自宿主,本项目不定义任何令牌)

`client.css` 里没有自定义属性,也没有硬编码颜色,只有 4 处 `#000` 用于滚动渐隐遮罩。`var(--dsw-alias-*)` 使用次数如下。

| 类别 | 令牌(使用次数) |
| --- | --- |
| 文字 | `label-secondary`(28)、`label-primary`(22)、`label-caption`(16)、`label-tertiary`(15),另有 `label-dimmed`、`label-primary-foreground` |
| 边框 | `border-l3`(18,主分隔)、`border-l2`(8,弱分隔)、`border-l4`(3,输入框);边框统一 0.5px |
| 品牌与交互 | `brand-primary`(17,焦点环、开关、选中点)、`interactive-bg-hover`(9)、`interactive-bg-active`、`button-primary-fill`、`button-primary-hover`、`button-ghost-active-fill`、`button-ghost-active-border`、`link` |
| 状态 | `state-error-primary`(15)、`state-warn-primary`(14)、`state-success-primary`(4)、`state-business-primary`(3,表示进行中或 info)、`state-idle-primary` |
| 背景 | `bg-base`、`bg-layer-1`(5)、`bg-layer-2`(3)、`bg-layer-3`(3)、`bg-module-platform`(6)、`bg-mask-1` |
| 其他 | 阴影 `--dsw-elevation-soft`、`--dsw-elevation-prominent`、`--dsw-shadow-lv3`;模糊 `--dsw-mask-blur`;`tooltip-bg`、`toast-bg`;代码字体 `--ds-font-family-code`(回退 Menlo);macOS 顶部避让 `--dsh-frame-top-clearance` |

状态底色统一用 `color-mix(in srgb, <状态色> 10~12%, transparent)`,亮暗主题自动适配。

### 2. 排版、间距、圆角(CSS 实际取值)

- **字号**:11、12、13(32 处,主体)、14、15、16、20px。
- **字重**:400、500、600。数字用 `tabular-nums`。
- **间距**:以 4px 为基准,常用 2、4、6、8、12、16、20、24px。页面内边距 `clamp(24px, 4vw, 48px)`,内容最大宽度 960px。
- **圆角**:4、8(10 处)、10、12、16(卡片)、24(弹窗)。按钮是胶囊形(36px 高用 18px,28px 高用 14px)。
- **响应式**:用 container query(`@container (max-width: 640px)`),不用 viewport media query。

### 3. 视觉特征

- 低饱和、近乎纯中性,只用品牌色、橙(警告)、红(错误)、绿(成功)、蓝(进行中)做语义点缀。
- 0.5px 细线分隔代替重阴影。阴影只用于弹窗、搜索浮层和分段控件。
- 页面顶部 Tab 是下划线式(`inset 0 -1.5px`)。`.dt-tabs` 的胶囊底座被页面级规则覆盖。
- 状态用三种方式表达:工单和待办行左侧 2px 色条、10px 状态点、11px 圆角标签。
- 动效克制:120 到 180ms 过渡,尊重 `prefers-reduced-motion`。

### 4. 面板设计原则(`docs/005-panel.md`)

1. 每个元素只回答三个问题之一,否则删除。数字只在改变监督者行为时出现。
2. 分类精确且互斥。标签说明在等谁、需要什么,不写内部状态码。
3. 一个概念只放在一个页面,Overview 只汇总并链接。
4. 使用领域术语,内部标识符折叠起来,能解析成名称就用名称。
5. 计数必须等于它链接的列表长度,状态之间不能互相矛盾。
6. 默认安静:正常状态不占空间,问题必须可操作,页面说明限一句,更多内容放 (?) 提示,破坏性操作需确认。
7. 控件一致,每个设置块只有一个保存栏,仅在有改动时显示。

---

## 三、设计资产清单

### 1. 文件层面

| 类别 | 现状 |
| --- | --- |
| 位图、SVG 文件、字体、Logo | 无(`git ls-files` 无匹配) |
| 设计稿(Figma 等)、令牌文件、Tailwind 或主题配置 | 无 |
| 样式 | `src/client/client.css`,384 行 |
| 组件代码 | `src/client/` 下 31 个 TS/TSX 文件,约 3,400 行 |
| 图标 | 内联在 `src/client/controls.tsx` 的 `ICON_PATHS` |
| 文案 | `locale/zh.json`、`locale/en.json`,另有 `src/client/prompt-reference.zh.md` |
| 设计说明 | `docs/005-panel.md`;`docs/007-architecture.md` 第 404 行(控件说明) |
| 设计约束测试 | `tests/styles.spec.ts`、`tests/controls.spec.tsx`、`tests/locales.spec.ts` |

### 2. 基础控件(`controls.tsx`,本地复刻 DSH 控件)

包没有引入 `dsh-client-ui-primitives`,所以按它的标记结构、键盘行为和令牌自己实现。

- **控件**:Button(primary、ghost、outline;md、sm 两档)、Tag(outline、neutral、quiet、success、info、warning、danger)、Pill、Tabs、Segmented、Input、Select、Textarea、Switch、StateDot(done、warning、ongoing、error、idle)、Spinner、Disclosure、Modal、Toast、InfoTip。
- **业务组件**(`widgets.tsx`、`rows.tsx`、`settings-kit.tsx`):Section、Hint、KeyValues、LabelValue、MarkdownLite(安全 Markdown 子集,不解析原始 HTML)、chip(来源加事实)、ticket 行(左侧 2px 状态色条加阶段列)、attention 行、吸底 savebar、admission 表格、prompt diff(`ins`、`del`)。

### 3. 图标(35 个,24×24 画布,描边 1.8,圆角端点)

chevron-left、chevron-right、chevron-down、chevron-up、search、question、plus、trash、refresh、clock、history、shield、decision、message、inbox、hash、filter、user、close、settings、external、session、stop、pause、play、unsubscribe、dismiss、pull、copy、review、ask、alert、running、blocked、queue。

### 4. 规范约束(改样式前需知)

- `tests/styles.spec.ts` 强制两条:CSS 里的每个 `dt-*` 类必须被组件使用;每条规则单独一行,同一块内选择器不重复。
- 代码里的类名统一用 `dt-` 前缀。

---

## 四、风险与缺口

- **依赖宿主令牌。** 脱离 DSH 单独预览时,所有 `--dsw-alias-*` 都会失效,需要宿主环境或自备一份令牌。
- **复刻控件可能与宿主漂移。** 宿主升级后,本地控件可能出现视觉偏差。
- **数值未抽象。** 字号 7 档、圆角 8 档都是裸数字,没有本地变量。若要主题化或规范化,这是最大的缺口。
- **图标无导出资产。** 如果设计侧需要图标清单文件,得从 `ICON_PATHS` 另行导出。
- **执行器安全边界。** 执行器 Session 无需审批地以操作者身份运行命令,文档明确说这不是安全边界。
- **项目性质。** 研究原型,README 提示可能含 bug,代码风格不一致,发布版与内部版和论文描述不完全相同。

## 五、后续待补

- 读取 Obsidian 研究地图,补充设计决策和变更历史。
- 阅读 `docs/004-prompts.md`、`docs/006-deployment.md`、`docs/008-cookbook.md` 和 `SETUP.md`,补全 prompt 体系、部署和新增来源的内容。
