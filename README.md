# session-handoff-summary

DSH（DeepSeek Harness）插件：**会话闲置或关闭后自动生成交接摘要，并把最近摘要注入新会话**，让「上一个会话说过什么」带进每一个新会话。

- 包名：`session-handoff-summary`（npm 可发布名）· 版本 1.4.0
- 形态：宿主插件（index.js）+ Web 管理页（client.js）+ obsidian-wiki 入库助手（kb_auto_publish.py）

## 功能

1. **闲置触发**：会话最后一次回复后静置 `idleMs`（默认 5 分钟）即生成摘要；期间继续对话则顺延，不重复摘要。
2. **关闭即摘要**（`summarizeOnClose`，默认开）：宿主销毁会话时按磁盘对话记录立即补一条；同 seq 已摘过则跳过，不浪费 token。
3. **五段结构摘要**：会话目标 / 关键结论与决定 / 涉及文件与路径 / 未完成与下一步 / 交接注意。默认用被摘要会话自己的模型路由，也可固定 provider/model。
4. **落盘与索引链**：摘要写入 `$DSH_HOME/session-handoff/summaries/`（front-matter 含 sessionId、lastSeq、上一条会话 ID，形成时间链），索引在 `index.json`。
5. **Mnemon（Holographic）记忆镜像**（可选，默认开）：以 holographic provider 落盘形态把摘要追加进其 `store.json`，`mnemon_recall` 可搜；无活动 holographic 空间时自动跳过。
6. **obsidian-wiki 镜像**（可选，默认开）：摘要笔记写入 vault 的 `session-summaries/`，并由随包助手 `kb_auto_publish.py` 走 `kb add → 抽取 → 挂证 → 发布 → 渲染` 完整管线（仅作用于本源条目，不触碰人工审核队列）。
7. **新会话自动注入**：每个新会话提示词自动携带最近 `recentInject`（默认 3）条历史摘要，无需手动操作。
8. **Web 管理页**：摘要浏览/删除、手动回填（Backfill）、设置表单；走 Typert Remote 协议。

## 依赖与「没装会怎样」

| 依赖 | 性质 | 缺失时行为 |
|---|---|---|
| 宿主服务 `sessions` / `llm` / `systemPrompt` | DSH 标准 bundle 提供 | 标准安装必有 |
| `@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery` | peerDependencies（宿主提供） | 防御式动态导入失败 → 降级为**只读注入**（不生成新摘要），不崩 |
| `@deepseek-ai/dsh-typert-protocol` | 宿主包 | 仅管理页降级，摘要/镜像/注入主链路不受影响 |
| Mnemon（holographic 空间） | 可选外部 | 无活动空间 → debug 日志跳过，其余功能正常 |
| obsidian-wiki（fork 目录 + python3） | 可选外部 | 目录/命令缺失 → warn 日志跳过，主链路正常 |

所有外部集成均包在 try/catch 中，**任何一环缺失只降级、不崩溃、不阻塞会话**。

## 安装

```
# 先卸后装（对已装插件直接覆盖安装会被拒）
plugin_manager action=remove_bundle target=session-handoff-summary
plugin_manager action=install_bundle target=<插件目录绝对路径>
```

验证：插件数据目录 `plugin-state.json` 的 version/activatedAt 心跳、`diagnostics.jsonl` 的 activate 记录。

## 配置（cordis.patch.yml 行 config，全部可选）

| 字段 | 默认 | 说明 |
|---|---|---|
| `idleMs` | 300000 | turn/end 后静置多久触发 |
| `summarizeOnClose` | true | 会话销毁时立即补摘要 |
| `recentInject` | 3 | 新会话注入最近几条（0 关闭） |
| `minUserMessages` | 2 | 至少几条真人消息才摘要 |
| `provider` / `model` | 空 | 固定摘要模型（空 = 用会话自身路由） |
| `summariesDir` | `$DSH_HOME/session-handoff` | 摘要与索引目录 |
| `mnemonEnabled` / `holographicStore` | true / 空 | Mnemon 镜像开关 / store.json 路径覆盖 |
| `obsidianEnabled` / `obsidianWikiDir` / `obsidianVault` | true / 空 / 空 | obsidian 镜像三件套；wikiDir 或 vault 留空 = 未配置，镜像自动跳过 |
| `obsidianKbAdd` / `obsidianAutoPublish` | true / true | 入治理队列 / 默认通过免人审 |
| `includeSubagents` | false | 是否摘要 subagent 会话 |

细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## 测试

```bash
node --check index.js && node --check client.js
node test-remote-markers.mjs      # Remote 方法 wire 标记校验
node test-client-smoke.mjs        # client 冒烟（react stub）
node test-close-summarize.mjs     # 关闭即摘要钩子回归（mock Cordis ctx）
```

## 目录结构

```
index.js               宿主插件主体（摘要管线、镜像、注入、Remote 服务）
client.js              Web 管理页（$mount + 设置表单 + 摘要列表）
kb_auto_publish.py     obsidian-wiki 自动入库助手（随包发布）
cordis.patch.yml       bundle patch（Loader 行声明）
docs/DETAIL.md         详细说明文档
locale/                zh / en 文案
icon.svg               插件图标
test-*.mjs             回归测试
market-index.json      DSH 市场索引（format 1，Git commit 固定版本源）
```

## 发布到 DSH 市场（发现页）

仓库根目录自带 `market-index.json`（format 1，已过官方 `dsh-plugin-market-index` 校验器）。在 DSH「发现」页添加以下索引 URL 即可搜到本插件并一键安装：

```
https://raw.githubusercontent.com/ohalo/session-handoff-summary/main/market-index.json
```

- 版本来源为 **Git commit 固定**：当前 1.4.0 固定到提交 `8d56863`，安装 spec 为 `git+https://github.com/ohalo/session-handoff-summary.git#<commit>`。
- 发新版本：代码提交并推送后，在索引的 `versions` 数组头部加一条（version、publishTimestamp=Unix 秒、source.commit=新 SHA），推送索引即可；客户端缓存 TTL 默认 10 分钟。
- 兼容声明 `engines.dsh: ">=0.2.0"`（实测 0.2.2-rc.5 判定兼容）。

## 许可

个人项目，未指定开源许可证。