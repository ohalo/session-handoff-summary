// 「会话关闭即摘要」（session/disposed）宿主侧回归测试。
// mock 一个 Cordis ctx 直接 import() index.js 调 apply(ctx, config)，随后手工触发 session/disposed，
// 端到端验证：读盘 zstd 会话文件 → 死路由空流 → 候选重试 → 落盘摘要 → 幂等跳过 → 防 globalRoute 污染。
// 依赖（typert-protocol / dsh-llm / schemastery）由 index.js 的 importFirst 按绝对路径候选解析，
// 任意 cwd 都可 import，无需 NODE_PATH 之类的 hack。
// 测试只写 os.tmpdir()：绝不触碰真实 $DSH_HOME/session-handoff、~/.mnemon、obsidian vault、profiles/。
// 用法：node test-close-summarize.mjs（在插件目录下跑）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const INDEX = '/vol1/@appshare/fn-deepseek-harness/session-handoff-summary/index.js'
const REAL_DIAG = '/vol1/@apphome/fn-deepseek-harness/session-handoff/diagnostics.jsonl'
const ZSTD = '/usr/bin/zstd'
const PURPOSE = 'session-handoff-summary'
const DEAD = { provider: 'dead-ai', model: 'dead/model' }        // 模拟端口拒连：空流不抛
const BACKUP = { provider: 'backup-llm', model: 'good/model' }   // 预置 lastGoodRoute（喂自 index.json）
const DEAD_STR = `${DEAD.provider}/${DEAD.model}`
const BACKUP_STR = `${BACKUP.provider}/${BACKUP.model}`
const SUMMARY_TEXT = '## 会话目标\n验证会话关闭即摘要链路端到端可用。\n## 关键结论与决定\n死路由空流时按候选重试到备份路由并落盘。\n'
const REASONING_MARK = '内部推理标记-不应出现在摘要文件里'

const SID1 = 'session-close-test-alpha'   // 带死路由 request/header，走重试
const SID2 = 'session-close-test-beta'    // 同样死路由；防污染回归：第一次之后仍必须重试成功
const SID3 = 'session-close-test-gamma'   // 没有 request/header：候选应只剩备份路由，1 次成功
const SID4 = 'session-close-test-delta'   // 死路由**直接抛异常**（另一类端口拒连表现）：仍须继续下一候选
const SID5 = 'session-close-test-epsilon' // 首次摘要进行中重复 dispose：第二次必须被去重且留下信标
const SEQ1 = 7, USERS1 = 3
const SEQ2 = 5, USERS2 = 2
const SEQ3 = 4, USERS3 = 2
const PRESET_SESSION_ID = 'session-preset-previous'

let assertions = 0
const ok = (cond, msg) => { assertions += 1; if (!cond) throw new Error(`断言失败: ${msg}`) }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const j = (v) => JSON.stringify(v)

// ---------- 断言 9 前置：真实目录基线（测试前后行数必须完全一致） ----------
const realCount = () => { try { return fs.readFileSync(REAL_DIAG, 'utf8').split('\n').filter(line => line !== '').length } catch { return 0 } }
const realBefore = realCount()

// ---------- 临时目录（自产自清） ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shs-close-test-'))
const home = path.join(tmp, 'home')
const baseDir = path.join(tmp, 'shs')
const summariesDir = path.join(baseDir, 'summaries')
const indexFile = path.join(baseDir, 'index.json')
const diagFile = path.join(baseDir, 'diagnostics.jsonl')

const userMessage = (seq, text) => ({ type: 'user/message', seq, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const assistantMessage = (seq, text) => ({ type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text }] } } })
const requestHeader = (seq, route) => ({ type: 'request/header', seq, data: { header: { config: { provider: route.provider, model: route.model } } } })

/** 写 JSONL 并用 /usr/bin/zstd -q 压成 session.v4.jsonl.zstd（读盘用 -dc 解回）。 */
function buildSession(sid, events) {
  const dir = path.join(home, 'sessions', 'ws-test', sid)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const jsonl = path.join(dir, 'session.v4.jsonl')
  fs.writeFileSync(jsonl, events.map(event => JSON.stringify(event)).join('\n') + '\n')
  execFileSync(ZSTD, ['-q', '-f', jsonl, '-o', `${jsonl}.zstd`])
  fs.rmSync(jsonl)
}

buildSession(SID4, [
  { type: 'session', id: SID4, createdAt: 1764899180000, origin: 'user' },
  requestHeader(1, DEAD),
  userMessage(2, `${SID4}：我的死路由会直接抛 ECONNREFUSED，验证抛错型断连也能换到下一条候选。`),
  assistantMessage(3, '收到：适配器抛错按此路不通处理。'),
  userMessage(4, '收尾：剩余候选必须继续尝试。'),
  requestHeader(5, DEAD),
])
buildSession(SID5, [
  { type: 'session', id: SID5, createdAt: 1764899240000, origin: 'user' },
  requestHeader(1, DEAD),
  userMessage(2, `${SID5}：我会在首次摘要完成前被 dispose 两次。`),
  assistantMessage(3, '收到：第二次应记 close-skip why=inflight 而不是静默。'),
  userMessage(4, '收尾：只能生成一条摘要。'),
  requestHeader(5, DEAD),
])

// 真人消息 ≥2、有 assistant 消息、request/header 是死路由、origin 非 subagent、seq 递增。
buildSession(SID1, [
  { type: 'session', id: SID1, createdAt: 1764899000000, origin: 'user' },
  requestHeader(1, DEAD),
  userMessage(2, `${SID1}：请做关闭摘要回归，目标是验证 dispose 即摘要。`),
  assistantMessage(3, '收到：将读取磁盘上的 zstd 会话记录并生成摘要。'),
  userMessage(4, '补充：模型调用必须带 purpose 防自污染。'),
  assistantMessage(5, '明白：死路由空流时按候选重试。'),
  requestHeader(6, DEAD),
  userMessage(7, '最后确认结果并落盘。'),
])
buildSession(SID2, [
  { type: 'session', id: SID2, createdAt: 1764899060000, origin: 'user' },
  userMessage(1, `${SID2}：第二个关闭会话，第一次摘要之后仍要重试成功（防污染回归）。`),
  assistantMessage(2, '好的：候选去重后逐个试到出正文。'),
  requestHeader(3, DEAD),
  userMessage(4, '收尾：globalRoute 不能被摘要器自己的调用污染。'),
  requestHeader(5, DEAD),
])
buildSession(SID3, [
  { type: 'session', id: SID3, createdAt: 1764899120000, origin: 'user' },
  userMessage(1, `${SID3}：我没有 request/header 路由记录，候选应该只剩备份路由一次命中。`),
  assistantMessage(2, '了解：会用索引里最近一次成功摘要的路由兜底。'),
  userMessage(3, '再补一句：断言 attempts 为 1。'),
  assistantMessage(4, '完成。'),
])

// ---------- 断言 3：预置 index.json，一条已有摘要 route=backup-llm/good/model → 喂 lastGoodRoute ----------
fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 })
const presetEntry = {
  sessionId: PRESET_SESSION_ID,
  generatedAt: '2026-12-04T20:00:00.000Z',
  generatedAtLocal: '2026/12/05 04:00:00',
  lastSeq: 42,
  // 故意放 summariesDir 之外：persistSummary 只删 summariesDir 里的 stale，不会去动假路径。
  file: path.join(tmp, 'preset-should-not-be-touched.md'),
  route: { provider: BACKUP.provider, model: BACKUP.model },
  title: '预设历史摘要（测试预置）',
  previousSessionId: '',
  content: '## 会话目标\n这是测试预置的历史条目，用来喂 lastGoodRoute。',
}
fs.writeFileSync(indexFile, JSON.stringify({ version: 1, entries: [presetEntry] }, null, 2))
// 预置条目的 file 真实落盘（在 summariesDir 之外）：stale 清理若越界删 summariesDir 外的文件，收尾断言会抓到。
fs.writeFileSync(presetEntry.file, '# 预置占位文件：summariesDir 之外，stale 清理不得触碰\n')

// ---------- 断言 1 前置：DSH_HOME 在 apply 之前指到临时 home ----------
const savedDshHome = process.env.DSH_HOME
process.env.DSH_HOME = home

// ---------- mock ctx：按 index.js 里 grep 出的 ctx.* 逐一覆盖 ----------
const listeners = {}
const cleanups = []
const provided = {}
const reflectProps = {}
const injectDeps = []
const loggerCalls = { debug: [], info: [], warn: [], error: [] }
const registeredRoutes = []
const streamCalls = []
const waterfallPasses = []

/** 流协议（dsh-llm BlockAssembler）：block-start → text-delta → block-end；reasoning 块只作干扰项。 */
async function* realChunks(streamOptions) {
  // 端口拒连有两种真实表现：静默空流，或适配器直接把错误抛出来。两类都必须能换到下一条候选。
  if (streamOptions.provider === DEAD.provider) {
    if (streamOptions.sessionId === SID4) throw new Error('connect ECONNREFUSED 192.168.3.168:8080')
    return // 空流：不抛异常、零块
  }
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: SUMMARY_TEXT }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: SUMMARY_TEXT } }
  yield { type: 'block-start', index: 1, blockType: 'reasoning' }
  yield { type: 'reasoning-delta', index: 1, text: REASONING_MARK }
  yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: REASONING_MARK } }
}

const mockCtx = {
  logger: Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level =>
    [level, (message, error) => { loggerCalls[level].push([String(message), String(error?.message ?? error ?? '')]) }])),
  // on：按事件名收集监听（忽略第三个 options 参数）。
  on: (event, fn) => { (listeners[event] ??= []).push(fn) },
  // effect：必须立即执行 fn（否则 apply 里的 ctx.on 注册不上），并收集 cleanup。
  effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return cleanup },
  get: (name) => provided[name],
  // reflect：cordis Service 构造只做 ctx.reflect.provide(name, self, check)；probeSrcClaims 读 props。
  reflect: {
    props: reflectProps,
    provide: (name, service) => { provided[name] = service; reflectProps[name] = { type: 'service' } },
    get: (name) => provided[name],
  },
  // inject(['webServer']|['clientModules'])：给子 ctx，effect/on 与根共用。
  inject: (deps, cb) => {
    injectDeps.push(deps)
    const sub = { effect: mockCtx.effect, on: mockCtx.on, logger: mockCtx.logger }
    for (const dep of deps) {
      if (dep === 'webServer') sub.webServer = { register: (reg) => { registeredRoutes.push(reg); return () => {} } }
      if (dep === 'clientModules') sub.clientModules = { graph: () => ({ rev: 1, entries: [] }) }
    }
    return cb(sub)
  },
  // agent/created 路径里 agent.ctx.systemPrompt.context 的镜像（真实宿主由 agent ctx 提供）。
  systemPrompt: { context: () => {} },
  llm: {
    prepareCall: async (options) => {
      streamCalls.push({ stage: 'prepareCall', provider: options.provider, model: options.model, maxTokens: options.maxTokens, purpose: options.purpose, sessionId: options.sessionId })
      return {
        stream: async function* (streamOptions) {
          streamCalls.push({
            stage: 'stream',
            provider: streamOptions.provider,
            model: streamOptions.model,
            purpose: streamOptions.purpose,
            sessionId: streamOptions.sessionId,
            maxTokens: streamOptions.maxTokens,
            systemHead: String(streamOptions.system ?? '').slice(0, 30),
            userHead: String(streamOptions.messages?.[0]?.content?.[0]?.text ?? '').slice(0, 40),
            sourceKind: streamOptions.messages?.[0]?.source?.kind,
          })
          // 忠实复刻宿主 waterfall：每次 stream 调用都跑一遍 llm/stream 监听（prepend 语义=先注册者在外层）。
          let dispatch = () => realChunks(streamOptions)
          for (const handler of [...(listeners['llm/stream'] ?? [])].reverse()) {
            const down = dispatch
            dispatch = () => handler(streamOptions, down)
          }
          waterfallPasses.push(1)
          const iterable = await dispatch()
          for await (const chunk of iterable) yield chunk
        },
      }
    },
    // 直接调 stream（不经 prepareCall）——index.js v1.4.1 改用此路径避开 DSH NEXT 的 callConfigEquals 校验。
    stream: async function* (streamOptions) {
      streamCalls.push({
        stage: 'stream-direct',
        provider: streamOptions.provider,
        model: streamOptions.model,
        purpose: streamOptions.purpose,
        sessionId: streamOptions.sessionId,
        maxTokens: streamOptions.maxTokens,
        systemHead: String(streamOptions.system ?? '').slice(0, 30),
        userHead: String(streamOptions.messages?.[0]?.content?.[0]?.text ?? '').slice(0, 40),
        sourceKind: streamOptions.messages?.[0]?.source?.kind,
      })
      let dispatch = () => realChunks(streamOptions)
      for (const handler of [...(listeners['llm/stream'] ?? [])].reverse()) {
        const down = dispatch
        dispatch = () => handler(streamOptions, down)
      }
      waterfallPasses.push(1)
      const iterable = await dispatch()
      for await (const chunk of iterable) yield chunk
    },
  },
}

const readDiags = (cursor = 0) => {
  let text
  try { text = fs.readFileSync(diagFile, 'utf8') } catch { return [] }
  const out = []
  for (const line of (cursor > 0 ? text.slice(cursor) : text).split('\n')) {
    if (line === '') continue
    try { out.push(JSON.parse(line)) } catch {}
  }
  return out
}
const diagCursor = () => { try { return fs.statSync(diagFile).size } catch { return 0 } }

/** 轮询诊断账本直到 pred 命中（带上限超时，不死循环）。 */
async function waitForDiag(pred, label, budgetMs, cursor = 0) {
  const t0 = Date.now()
  for (;;) {
    for (const diag of readDiags(cursor)) { const hit = pred(diag); if (hit !== undefined && hit !== null && hit !== false) return hit }
    if (Date.now() - t0 > budgetMs) {
      const tail = readDiags(cursor).slice(-15).map(diag => diag.kind)
      throw new Error(`超时（${budgetMs}ms）未等到 ${label}；账本尾部 kind=${j(tail)}`)
    }
    await sleep(60)
  }
}

/** 手工触发事件：把载荷调遍该事件的每个监听并 await（宿主 dispose 即如此）。 */
async function emit(event, ...args) {
  const handlers = listeners[event] ?? []
  ok(handlers.length >= 1, `存在 '${event}' 监听（实为 ${handlers.length} 个）`)
  for (const handler of handlers) await handler(...args)
}

const CLOSE_TERMINALS = ['close-summarized', 'close-skip', 'close-error']
const waitClose = (sid, budgetMs, cursor) => waitForDiag(
  diag => diag.sessionId === sid && CLOSE_TERMINALS.includes(diag.kind) ? diag : null,
  `session ${sid} 的关闭摘要终态`, budgetMs, cursor)

const streamCount = () => streamCalls.filter(call => call.stage === 'stream' || call.stage === 'stream-direct').length

// ==================== 主流程 ====================
async function run() {
  // ---------- import 插件模块（任意 cwd，依赖走 index.js 内部绝对路径候选） ----------
  const plugin = await import(pathToFileURL(INDEX).href)
  ok(plugin.Config !== undefined && plugin.Config !== null, 'Config 导出可用（schemastery 是否没装？）')
  ok(typeof plugin.apply === 'function', 'apply 是函数')

  // ---------- 断言 2：默认配置 + 测试覆盖 ----------
  const config = {
    ...plugin.Config({}), // schemastery：调 schema 函数即得全默认值
    summariesDir: baseDir,
    zstdPath: ZSTD,
    minUserMessages: 1,
    idleMs: 3600000, // 闲置计时器不参与本测试（也不触发 turn/end）
    timeoutMs: 8000,
    provider: '',
    model: '',
    summarizeOnClose: true,
    includeSubagents: false,
    // 测试绝不碰真实 Mnemon store / obsidian vault：四个开关全关 + 路径再上一道保险。
    mnemonEnabled: false,
    obsidianEnabled: false,
    obsidianKbAdd: false,
    obsidianAutoPublish: false,
    obsidianVault: path.join(tmp, 'vault-unused'),
    holographicStore: path.join(tmp, 'mnemon-unused'),
  }
  for (const [key, want] of [['minUserMessages', 1], ['idleMs', 3600000], ['timeoutMs', 8000], ['provider', ''], ['model', ''], ['summarizeOnClose', true], ['mnemonEnabled', false], ['obsidianEnabled', false], ['mnemonEnabled', false]]) {
    ok(config[key] === want, `config.${key}=${want}`)
  }

  // ---------- apply ----------
  plugin.apply(mockCtx, config)

  // ---------- 断言 4：apply 实际注册的钩子与依赖 ----------
  for (const event of ['llm/stream', 'session/disposed', 'session/event', 'agent/created']) {
    ok((listeners[event] ?? []).length >= 1, `ctx.on('${event}') 已注册`)
  }
  ok((listeners['llm/stream'] ?? []).length === 1, `llm/stream 只注册 1 个（实为 ${listeners['llm/stream']?.length}）`)
  ok(injectDeps.some(deps => deps.includes('webServer')), "ctx.inject(['webServer']) 被调用")
  ok(injectDeps.some(deps => deps.includes('clientModules')), "ctx.inject(['clientModules']) 被调用")
  ok(registeredRoutes.length === 1 && registeredRoutes[0]?.path === '/session-handoff-ui', 'webServer 信标路由已注册')
  ok(provided.sessionHandoff !== undefined, 'Remote 服务经 ctx.reflect.provide 注册为 sessionHandoff')
  ok(fs.existsSync(path.join(baseDir, 'plugin-state.json')), 'plugin-state.json 心跳已写')
  const claims = readDiags().find(diag => diag.kind === 'src-claim-probe' && diag.phase === 'immediate')?.claims ?? []
  ok(claims.includes('sessionHandoff/overview') && claims.includes('sessionHandoff/backfill'), `src-claim-probe 认领端点（实为 ${j(claims.slice(0, 3))}…）`)
  ok(readDiags().some(diag => diag.kind === 'activate'), 'activate 心跳已入账本')
  ok(streamCount() === 0, 'apply 阶段不产生任何 LLM 调用')

  // ---------- 断言 6：触发 session/disposed（SID1）→ 端到端 ----------
  let cursor = diagCursor()
  await emit('session/disposed', { id: SID1 })
  const done1 = await waitClose(SID1, 30000, cursor)
  ok(done1.kind === 'close-summarized', `SID1 终态是 close-summarized（实为 ${done1.kind} ${j(done1)}）`)
  ok(done1.seq === SEQ1, `close-summarized.seq=${SEQ1}（实为 ${done1.seq}）`)
  ok(done1.reason === 'disposed', `close-summarized.reason=disposed（实为 ${done1.reason}）`)
  ok(done1.userCount === USERS1, `close-summarized.userCount=${USERS1}（实为 ${done1.userCount}）`)
  ok(done1.route === BACKUP_STR, `close-summarized.route=${BACKUP_STR}（实为 ${done1.route}）`)
  ok(done1.attempts === 2, `close-summarized.attempts=2（实为 ${done1.attempts}）`)

  const all1 = readDiags()
  ok(all1.some(diag => diag.kind === 'session-disposed' && diag.sessionId === SID1 && diag.summarizeOnClose === true), 'session-disposed 信标已入账本')
  ok(all1.some(diag => diag.kind === 'close-route-retry' && diag.sessionId === SID1 && diag.attempt === 2 && diag.from === DEAD_STR && diag.to === BACKUP_STR), `close-route-retry attempt=2 ${DEAD_STR}→${BACKUP_STR}`)

  ok(streamCount() === 2, `SID1 的 LLM 实际被调用 2 次（实为 ${streamCount()}）`)
  const s1calls = streamCalls.filter(call => call.stage === 'stream' || call.stage === 'stream-direct')
  ok(s1calls[0]?.provider === DEAD.provider && s1calls[1]?.provider === BACKUP.provider, '第 1 次打【死路由、第 2 次重试到备份路由')
  for (const call of s1calls) {
    ok(call.purpose === PURPOSE, `每次 stream 调用都带 purpose=${PURPOSE}（防污染，实为 ${j(call.purpose)}）`)
    ok(call.sessionId === SID1, `stream 调用 sessionId=${SID1}`)
  }
  ok(waterfallPasses.length === streamCount(), '每次 stream 调用都真实穿过了 llm/stream waterfall')
  ok(s1calls.every(call => call.systemHead.startsWith('你是「会话交接摘要器」') && call.userHead.startsWith(`用户: ${SID1}`) && call.sourceKind === PURPOSE), 'system/messages/source 形状正确（转写来自磁盘会话文件）')

  const mdFiles = fs.readdirSync(summariesDir).filter(name => name.endsWith('.md'))
  ok(mdFiles.length === 1, `summaries/ 下恰好 1 个 .md（实为 ${j(mdFiles)}）`)
  ok(mdFiles[0].endsWith(`__${SID1}.md`), `摘要文件名含会话 ID（实为 ${mdFiles[0]}）`)
  const mdBody = fs.readFileSync(path.join(summariesDir, mdFiles[0]), 'utf8')
  ok(mdBody.includes('## 会话目标'), '摘要正文含「## 会话目标」')
  ok(!mdBody.includes(REASONING_MARK), 'reasoning 块没有混进摘要（generate 只取 text 块）')
  ok(mdBody.includes(`- lastSeq: ${SEQ1}`) && mdBody.includes(`- route: ${BACKUP_STR}`) && mdBody.includes(`- sessionId: ${SID1}`), '摘要头部元信息正确')

  let index1 = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
  ok(index1.version === 1 && index1.entries.length === 2, `index.json 变 2 条（实为 ${index1.entries?.length}）`)
  ok(index1.entries[0].sessionId === PRESET_SESSION_ID && index1.entries[0].route.provider === BACKUP.provider, '预置条目原位保留')
  const newEntry = index1.entries[1]
  ok(newEntry.sessionId === SID1 && newEntry.lastSeq === SEQ1, `新条目 lastSeq=${SEQ1}（实为 ${newEntry?.lastSeq}）`)
  ok(newEntry.route?.provider === BACKUP.provider && newEntry.route?.model === BACKUP.model, '新条目 route 是成功重试到的备份路由')
  ok(newEntry.previousSessionId === PRESET_SESSION_ID, '索引链 previousSessionId 指向预置条目')
  ok(typeof newEntry.content === 'string' && newEntry.content.includes('## 会话目标'), '索引条目自带正文（注入用）')

  // ---------- 断言 7：幂等 —— 同一会话再 dispose 一次 ----------
  await sleep(300) // 等第一次 closeInflight 的 finally 落地（信标落账与 finally 几乎同时）
  const callsBefore = streamCount()
  cursor = diagCursor()
  await emit('session/disposed', { id: SID1 })
  const skip1 = await waitForDiag(diag => diag.sessionId === SID1 && diag.kind === 'close-skip' ? diag : null, 'SID1 幂等 close-skip', 20000, cursor)
  ok(skip1.why === 'up-to-date', `close-skip.why=up-to-date（实为 ${skip1.why}）`)
  ok(skip1.lastSeq === SEQ1, `close-skip.lastSeq=${SEQ1}（实为 ${skip1.lastSeq}）`)
  ok(streamCount() === callsBefore && callsBefore === 2, `幂等后 LLM 调用总数不再增加（实为 ${streamCount()}）`)

  // ---------- 断言 8：防污染回归 —— 第二个会话（同样死路由）仍必须重试成功 ----------
  // 若 generate() 漏传 purpose，第一次流程里摘要器自己的死路由调用会把 globalRoute 写脏；
  // 每次调用都带 purpose 才是本用例锁死的行为（直接断言 + 下面第二个会话仍走完整重试）。
  cursor = diagCursor()
  await emit('session/disposed', { id: SID2 })
  const done2 = await waitClose(SID2, 30000, cursor)
  ok(done2.kind === 'close-summarized', `SID2 终态是 close-summarized（实为 ${done2.kind} ${j(done2)}）`)
  ok(done2.seq === SEQ2, `SID2 close-summarized.seq=${SEQ2}（实为 ${done2.seq}）`)
  ok(done2.userCount === USERS2, `SID2 userCount=${USERS2}（实为 ${done2.userCount}）`)
  const retry2 = readDiags(cursor).find(diag => diag.kind === 'close-route-retry' && diag.sessionId === SID2)
  ok(retry2 !== undefined && retry2.attempt === 2 && retry2.from === DEAD_STR && retry2.to === BACKUP_STR, `SID2 仍出现 close-route-retry attempt=2 ${DEAD_STR}→${BACKUP_STR}（globalRoute 未被污染）`)
  ok(streamCount() === 4, `SID2 之后 LLM 调用总数 4（实为 ${streamCount()}）`)
  const s2calls = streamCalls.filter(call => call.stage === 'stream' || call.stage === 'stream-direct').slice(2)
  ok(s2calls.length === 2 && s2calls[0].provider === DEAD.provider && s2calls[1].provider === BACKUP.provider, 'SID2 同样是 死路由→备份路由 两次')
  for (const call of s2calls) {
    ok(call.purpose === PURPOSE, `SID2 每次 stream 调用都带 purpose=${PURPOSE}（实为 ${j(call.purpose)}）`)
    ok(call.sessionId === SID2, `SID2 stream 调用 sessionId=${SID2}`)
  }

  // ---------- 加验：无 request/header 的会话只剩 lastGoodRoute 一条候选，1 次命中 ----------
  cursor = diagCursor()
  await emit('session/disposed', { id: SID3 })
  const done3 = await waitClose(SID3, 30000, cursor)
  ok(done3.kind === 'close-summarized' && done3.seq === SEQ3 && done3.route === BACKUP_STR && done3.attempts === 1, `SID3 一次命中备份路由（实为 ${j(done3)}）`)
  ok(!readDiags(cursor).some(diag => diag.kind === 'close-route-retry' && diag.sessionId === SID3), 'SID3 无 route-retry（info.route 缺失时直接走 lastGoodRoute，不陪死路由再死一次）')
  ok(streamCount() === 5, `全流程 LLM 调用总数 5（实为 ${streamCount()}）`)

  // ---------- 断言 9：候选抛异常（ECONNREFUSED）也必须继续试下一条 ----------
  cursor = diagCursor()
  await emit('session/disposed', { id: SID4 })
  const done4 = await waitClose(SID4, 30000, cursor)
  ok(done4.kind === 'close-summarized', `SID4 终态是 close-summarized（实为 ${done4.kind} ${j(done4)}）`)
  ok(done4.seq === 5, `SID4 close-summarized.seq=5（实为 ${done4.seq}）`)
  const routeErr = readDiags(cursor).find(diag => diag.kind === 'close-route-error' && diag.sessionId === SID4)
  ok(routeErr !== undefined && routeErr.attempt === 1 && routeErr.route === DEAD_STR, `SID4 死路由抛错被记为 close-route-error attempt=1（实为 ${j(routeErr)}）`)
  ok(String(routeErr?.message ?? '').includes('ECONNREFUSED'), `close-route-error 带上原始错误信息（实为 ${j(routeErr?.message)}）`)
  const retry4 = readDiags(cursor).find(diag => diag.kind === 'close-route-retry' && diag.sessionId === SID4)
  ok(retry4 !== undefined && retry4.attempt === 2 && retry4.to === BACKUP_STR, `SID4 抛错后仍换到备份路由成功 attempt=2（实为 ${j(retry4)}）`)
  ok(String(retry4?.lastError ?? '').includes('ECONNREFUSED'), `route-retry 带上前一条的失败原因（实为 ${j(retry4?.lastError)}）`)
  ok(streamCount() === 7, `SID4 之后 LLM 调用总数 7（实为 ${streamCount()}）`)
  const s4calls = streamCalls.filter(call => call.stage === 'stream' || call.stage === 'stream-direct').slice(5)
  ok(s4calls.length === 2 && s4calls[0].provider === DEAD.provider && s4calls[1].provider === BACKUP.provider, 'SID4 是 死路由抛错→备份路由 两次')
  for (const call of s4calls) ok(call.purpose === PURPOSE, `SID4 stream 调用带 purpose=${PURPOSE}`)

  // ---------- 断言 10：首次摘要进行中重复 dispose 必须去重且入账本（不再静默） ----------
  cursor = diagCursor()
  const beforeDup = streamCount()
  await Promise.all([emit('session/disposed', { id: SID5 }), emit('session/disposed', { id: SID5 })])
  // 谓词必须返回命中对象本身（waitForDiag 原样返回谓词返回值），否则拿不到字段做后续断言。
  const inflight = await waitForDiag(diag => (diag.kind === 'close-skip' && diag.sessionId === SID5 && diag.why === 'inflight' ? diag : null), 'SID5 close-skip why=inflight', 30000, cursor)
  ok(inflight.reason !== undefined, `inflight 信标带上触发原因（实为 ${j(inflight)}）`)
  // waitClose 会把 inflight 那条 close-skip 当成终态，这里要的是"真正跑完"的那条。
  const done5 = await waitForDiag(diag => (diag.sessionId === SID5 && (diag.kind === 'close-summarized' || (diag.kind === 'close-skip' && diag.why !== 'inflight')) ? diag : null), 'SID5 的真实终态', 30000, cursor)
  ok(done5.kind === 'close-summarized' && done5.seq === 5, `SID5 只生成一条摘要（实为 ${j(done5)}）`)
  ok(streamCount() === beforeDup + 2, `重复 dispose 没有重复生成（新增 ${streamCount() - beforeDup} 次调用，应为 2）`)
  ok(readDiags(cursor).filter(diag => diag.kind === 'close-summarized' && diag.sessionId === SID5).length === 1, 'SID5 只有一条 close-summarized')

  // ---------- 全程无 close-error ----------
  const closeErrors = readDiags().filter(diag => diag.kind === 'close-error')
  ok(closeErrors.length === 0, `账本里没有 close-error（实有 ${closeErrors.length} 条：${j(closeErrors.slice(0, 2))}）`)

  // ---------- 真实 Mnemon / obsidian / 预设假路径文件均未被动 ----------
  ok(fs.existsSync(path.join(tmp, 'preset-should-not-be-touched.md')), '预置条目 file（summariesDir 之外）未被误删')
  ok(!fs.existsSync(path.join(tmp, 'vault-unused')), '未创建 obsidian vault（镜像已关）')
  ok(!fs.existsSync(path.join(tmp, 'mnemon-unused')), '未触碰 Mnemon store（镜像已关）')
  console.log(`[close-test] dispose 5 次(+重复 1 次) → close-summarized×5、up-to-date skip×1、inflight skip×1、空流重试×2、抛错重试×1、LLM 调用 ${streamCount()} 次，全部带 purpose`)
}

// ==================== 执行 + 清理 + 断言 9 ====================
const t0 = Date.now()
let runError = null
try {
  await run()
} catch (error) {
  runError = error
}
for (const cleanup of cleanups.splice(0)) { try { cleanup() } catch {} }
if (savedDshHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = savedDshHome

// 断言 9：真实 $DSH_HOME/session-handoff/diagnostics.jsonl 行数必须与测试前完全一致。
const realAfter = realCount()
fs.rmSync(tmp, { recursive: true, force: true })
if (realAfter !== realBefore) {
  const detail = `真实目录被污染！${REAL_DIAG} 行数 ${realBefore} → ${realAfter}`
  if (runError !== null) throw new Error(`${runError.message}\n${detail}`)
  throw new Error(detail)
}
if (runError !== null) {
  try {
    const tail = fs.readFileSync(diagFile, 'utf8').split('\n').filter(Boolean).slice(-15)
    console.error('--- 测试账本尾部 ---\n' + tail.join('\n'))
  } catch {}
  throw runError
}
console.log(`[close-test] 真实 ${path.basename(path.dirname(REAL_DIAG))}/diagnostics.jsonl 行数前后一致：${realBefore}`)
console.log(`\nCLOSE TEST OK（${assertions} 条断言，${Date.now() - t0}ms）`)
