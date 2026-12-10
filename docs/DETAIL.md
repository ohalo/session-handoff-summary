# 会话交接摘要（session-handoff-summary）

会话闲置后自动生成交接摘要，把"上一个会话说过什么"带进每一个新会话。

## 工作方式

1. **闲置触发**：每个会话最后一次回复结束（turn/end）后静置 `idleMs`（默认 5 分钟）即触发一次摘要；期间你回来继续说话，计时自动顺延，不会重复摘要没有新内容的会话。
2. **会话关闭即摘要**（`summarizeOnClose`，默认开）：宿主销毁该会话运行体（关闭会话 / 删除 / 进程退出）时，不等 `idleMs`，直接按磁盘上的对话记录补一条摘要。已摘到同一 `seq` 则跳过（记 `close-skip why=up-to-date`），不重复消耗 token；闲置计时器同时作废。注意关掉浏览器标签往往只是 detach、不一定 dispose，哪种动作会真正触发由 `session-disposed` 信标在真机上确认。
3. **自动生成**：用被摘要会话自己最近一次请求所用的模型路由（也可在配置里固定 provider/model）调模型，产出固定五段结构：会话目标 / 关键结论与决定 / 涉及文件与路径 / 未完成与下一步 / 交接注意。
4. **落盘**：摘要写入 `$DSH_HOME/session-handoff/summaries/<时间>__<会话ID>.md`（含 front-matter：sessionId、生成时间、lastSeq、上一条会话 ID，形成时间链），索引在 `index.json`。
5. **Mnemon 记忆镜像**：同时以 Holographic provider 的落盘形态把摘要追加进其 `store.json`（category=context，tags 含 `session-handoff` 与 `session:<会话ID>`），之后 `mnemon_recall` 可搜到。若该空间换成了其它 provider，会跳过这一路并记日志，不影响其它功能。
6. **obsidian-wiki 镜像（默认通过，无需人审）**：摘要笔记写入 `<vault>/session-summaries/`（Obsidian 直接可浏览、可搜索），并由随包助手 `kb_auto_publish.py` 走完整入库：`kb add` → Ollama 抽取声明 → 存疑声明以摘要原文挂出处 → **发布**（claims/relations/entities，审计事件记录授权理由）→ 渲染主题页。作用范围严格限定在本插件自己写入的 source 条目，不触碰 `/kb-ingest` 的文章审核队列；闸门未被绕过（存疑必挂出处由"以原文为摘录"满足，发布走官方 `store.publish` 管线原语，与 auto_publish 同路）。要改随时 `kb edit --set` / `kb history` / `kb undo`；想回到人审模式把 `obsidianAutoPublish` 设为 false。
7. **新会话自动注入**：每个新会话的提示词自动携带最近 `recentInject`（默认 3）条历史摘要（不含自己），每条注明会话 ID、生成时间与"上一条会话"，自动生效、无需手动操作。

## 配置（行 config，全部可选）

| 字段 | 默认 | 说明 |
|---|---|---|
| `idleMs` | 300000 | turn/end 后静置多久触发 |
| `summarizeOnClose` | true | 会话被宿主销毁时立即补摘要（不等 `idleMs`；同 seq 已摘过则跳过） |
| `recentInject` | 3 | 新会话注入最近几条（0 关闭） |
| `minUserMessages` | 2 | 至少几条真人消息才摘要 |
| `provider` / `model` | 空 | 固定摘要模型（空 = 用会话自身路由） |
| `summariesDir` | `$DSH_HOME/session-handoff` | 摘要与索引目录 |
| `mnemonEnabled` / `holographicStore` | true / 空 | Mnemon 镜像开关 / store.json 路径覆盖 |
| `obsidianEnabled` / `obsidianWikiDir` / `obsidianVault` | true / fork 目录 / `…/session-vault` | obsidian 镜像 |
| `obsidianKbAdd` | true | 是否把摘要写入 obsidian-wiki 治理库 |
| `obsidianAutoPublish` | true | 会话摘要默认通过（自动抽取+发布+渲染）；false = 只入队等人审 |
| `includeSubagents` | false | 是否摘要 subagent 会话 |

## 管理页（侧栏「会话交接」）

打开 Web 界面左侧栏的「会话交接」图标即进入管理页，四个标签：

1. **摘要列表**：按生成时间倒序展示全部摘要（标题、生成时间、模型路由、上一条会话、seq）。可展开正文、对**本进程活跃**的会话点「立即摘要」手动触发（会清掉待触发的闲置计时），或删除摘要——索引、摘要文件、vault 笔记与 Mnemon 镜像条目同步删除（obsidian 治理库条目保留审计，用 `kb undo` 撤除）。
2. **关系图**：以「上一条会话」链绘制泳道图（同一条续接链在同一行），点击节点直接阅读该会话摘要正文。
3. **诊断**：`diagnostics.jsonl` 尾部（时间、事件、详情），触发/跳过/镜像失败逐条可查，颜色区分成功/警告/失败。
4. **设置**：常用配置表单（触发阈值、注入条数、摘要模型、两路镜像开关与路径等）。保存写入**配置覆盖层** `$DSH_HOME/session-handoff/plugin-config.json`，**逐字段即时生效且优先于** `cordis.patch.yml` 的行 `config`；带「覆盖」徽章的字段来自覆盖层。点「恢复配置文件值」删除覆盖层回到补丁/默认值。字段级校验在宿主完成，越界或未知字段会整批拒绝并列出原因。

页面数据经宿主 `sessionHandoff` RPC 命名空间（overview / diagnostics / drop / saveConfig / resetConfig / summarizeNow / backfill）读取，全部为本地调用。删除端点叫 `drop` 而非 `remove`：`remove` 是 `RemoteNamespaceService` 基类成员名，用它会整批 `$mount` 失败。

### 历史回填（「回填历史」按钮）

插件安装**之前**就已结束的会话不会被闲置钩子看到，用右上角「回填历史」一次性补齐：

1. **扫描**：遍历 `$DSH_HOME/sessions/<workspace>/<会话ID>/session.v4.jsonl.zstd`（`zstd -dc` 解压），读 `session` 事件取 `id / origin / createdAt`。
2. **筛选**：真人消息数 ≥ `minUserMessages`、非 subagent（除非 `includeSubagents`）、不在索引里、当前不活跃；再按 `createdAt` **升序**串行生成——旧会话先入库，`previousSessionId` 续接链才自然。
3. **一次跑完**：点一次即处理全部候选（客户端传 `limit=0`，宿主上限 500），后台串行，每条约 10~30 秒；**关掉页面也继续跑**。按钮与标题显示「回填中 done/queued · 剩 ~N」，进度经 `overview.backfill` 透出，页面每 5 秒轮询。
4. **不做 obsidian 镜像**：回填默认 `mirrorObsidian=false`——obsidian 那一路要走本地 7B 抽取，单条可能好几分钟，批量回填会被它拖死；需要时单独对某个会话补。
5. **可重复点**：已完成（在索引里）的会话会被跳过，重复点击只补还缺的。

### 模型路由兜底（回填/闲置都适用）

死路由（provider 端口拒连、模型下架）**不抛异常，只是流里一个块都没有**，因此不能靠 try/catch 发现，只能"逐个试到有人吐正文为止"：

- 候选顺序：会话自带路由（`request/header` 记的）→ `globalRoute`（最近一次真实调用）→ `lastGoodRoute`（索引里最近一次成功摘要用的路由，重启后依然可用）；按 `provider+model` 去重，逐条试到出正文，成功记 `backfill-route-retry`（含 `attempt` 序号）。
- **摘要器自身的调用不得污染路由源**：`call.stream` 必须带 `purpose: 'session-handoff-summary'`，`llm/stream` 钩子据此排除自身；`request/header` 通道则用 `summarizing` 集合排除"正在被摘要的会话"。漏掉这两道防护时，一条死路由会被摘要器自己写进 `globalRoute`，导致所有兜底指向同一条死路（实测踩过：7 个历史会话连续四轮回填全部空转）。
- 空摘要必记 `generate-empty` 信标（`blocks` / `blockTypes` / `aborted`），用来区分"只有 reasoning 块"「完全空流」「被中止」三种完全不同的故障。
- 在「设置」里显式钉死 `provider` + `model` 时**不做兜底**（尊重用户指定，只用这一条）。

## 边界

- 摘要模型调用消耗真实 token（闲置 5 分钟一次、无新内容不重跑）；subagent 会话默认不摘要。
- Mnemon 镜像依赖当前部署的 Holographic provider 的 JSON 落盘形态；obsidian 镜像依赖 fork 仓库可 `python3 -m obsidian_wiki` 运行。两路均为 best-effort：失败只记日志，不影响摘要文件与新会话注入主链路。
- 进程重启前一刻仍在活跃、未达到闲置条件的会话不会补摘要——用「回填历史」补（回填只认索引里没有的会话）。
- 「立即摘要」只对当前 web 进程内存中的会话有效；已关闭的历史会话走「回填历史」。
- 宿主半改动必须**停用→启用**重载（`activate` 信标的 `version` 可自证加载的是哪一代代码，记得同步 `index.js` 的 `VERSION` 与 `package.json`）；浏览器半 `client.js` 由 `dsh-client-modules` 增量扫描，刷新页面即生效（看 `client-table-probe` 的 `rev`）。
