/**
 * session-handoff-summary — 会话交接摘要
 *
 * 会话闲置 N 分钟后自动生成结构化摘要（ctx.llm），落盘到
 * $DSH_HOME/session-handoff/summaries/（文件名含时间与会话 ID），并：
 *  - 镜像写入 Mnemon 记忆（当前部署为 Holographic provider 的 store.json，同 provider 落盘形态）；
 *  - 镜像写入 obsidian-wiki：vault/session-summaries/ 笔记 + `kb add` 入治理队列；
 *  - 新会话自动注入最近 K 条历史摘要（per-agent PromptContext，排除自身）。
 *
 * 全部外部镜像写入均为 best-effort：失败只记日志，不影响摘要文件与注入主链路。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

/** 插件版本：与 package.json 保持同步，激活时写入 plugin-state.json 作为心跳。 */
const VERSION = '1.4.1'

/** 随包发布的 obsidian 自动入库助手（用户已授权：会话摘要默认通过，无需人审）。 */
const KB_HELPER = (() => {
  try { return fileURLToPath(new URL('kb_auto_publish.py', import.meta.url)) } catch { return '' }
})()

export const name = 'session-handoff-summary'
export const inject = ['sessions', 'llm', 'systemPrompt']

/** 管理页 RPC 协议（宿主 → 浏览器 Typert Gateway）。 */
const TYPERT_SPECS = () => [
  '@deepseek-ai/dsh-typert-protocol',
  ...[process.env.DSH_INSTALL_DIR, '/vol1/@apphome/fn-deepseek-harness/.npm-global/lib/node_modules/@deepseek-ai/dsh']
    .filter((dir, index, list) => typeof dir === 'string' && dir !== '' && list.indexOf(dir) === index)
    .map(dir => pathToFileURL(path.join(dir, 'node_modules/@deepseek-ai/dsh-typert-protocol/lib/index.js')).href),
]
/** typert 协议包的 Remote 标记属性键（与 dsh-typert-protocol 内部常量一致）。 */
const REMOTE_MARKER_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods'
let RemoteServiceBase
try {
  const typert = await importFirst(TYPERT_SPECS())
  if (typeof typert?.TypertRemoteService === 'function') RemoteServiceBase = typert.TypertRemoteService
} catch {
  // 无 RPC 协议包时管理页降级：插件主链路（摘要/镜像/注入）不受影响。
}

/** 依赖解析：link 安装的 bundle 够不到 profile/dsh 的 node_modules，按候选路径防御式动态导入。 */
const DSH_LLM_SPECS = () => [
  '@deepseek-ai/dsh-llm',
  ...[process.env.DSH_INSTALL_DIR, '/vol1/@apphome/fn-deepseek-harness/.npm-global/lib/node_modules/@deepseek-ai/dsh']
    .filter((dir, index, list) => typeof dir === 'string' && dir !== '' && list.indexOf(dir) === index)
    .map(dir => pathToFileURL(path.join(dir, 'node_modules/@deepseek-ai/dsh-llm/lib/index.js')).href),
]
const SCHEMA_SPECS = () => [
  '@deepseek-ai/schemastery',
  ...[
    '/vol1/@apphome/fn-deepseek-harness/profiles/web/node_modules/@deepseek-ai/schemastery/lib/index.cjs',
    '/vol1/@apphome/fn-deepseek-harness/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/schemastery/lib/index.cjs',
  ].map(file => pathToFileURL(file).href),
]
async function importFirst(specs) {
  let last
  for (const spec of specs) {
    try { return await import(spec) } catch (error) { last = error }
  }
  throw last ?? new Error('no import candidates')
}
let Schema
let BlockAssembler
let createUserMessage
try {
  const llm = await importFirst(DSH_LLM_SPECS())
  BlockAssembler = llm.BlockAssembler
  createUserMessage = llm.createUserMessage ?? (message => ({ role: 'user', content: message.content, source: message.source }))
} catch {
  // 摘要模型不可用时插件降级为只读注入（不生成新摘要）。
  BlockAssembler = class { push() {} blocks() { return [] } }
  createUserMessage = message => ({ role: 'user', content: message.content, source: message.source })
}
try {
  const mod = await importFirst(SCHEMA_SPECS())
  Schema = mod.default ?? mod.Schema ?? mod
} catch {
  Schema = undefined
}

export const Config = Schema === undefined ? undefined : Schema.object({
  /** 最后一次 turn/end 之后静置多久触发摘要（毫秒）。 */
  idleMs: Schema.natural().min(3000).default(300000),
  /** 新会话注入最近几条摘要（0 关闭注入）。 */
  recentInject: Schema.natural().max(10).default(3),
  /** 至少多少条真人用户消息才值得摘要。 */
  minUserMessages: Schema.natural().min(1).default(2),
  /** 送进摘要模型的对话文本上限（字符）。 */
  maxInputChars: Schema.natural().min(1000).default(24000),
  /** 摘要模型输出 token 上限。 */
  maxOutputTokens: Schema.natural().min(64).default(1024),
  /** 注入时单条摘要截断（字符）。 */
  maxSummaryChars: Schema.natural().min(200).default(1200),
  /** 注入块总预算（字符）。 */
  injectCharBudget: Schema.natural().min(500).default(5000),
  /** 摘要模型调用超时（毫秒）。 */
  timeoutMs: Schema.natural().min(5000).default(90000),
  /** 摘要模型 provider（留空 = 用被摘要会话自己的最近路由）。 */
  provider: Schema.string().default(''),
  /** 摘要模型 model（与 provider 同时给出才生效）。 */
  model: Schema.string().default(''),
  /** 是否也摘要 subagent 会话。 */
  includeSubagents: Schema.boolean().default(false),
  /** 会话被宿主销毁（关闭标签/删除/进程退出）时立即补摘要，不等 idleMs。 */
  summarizeOnClose: Schema.boolean().default(true),
  /** 摘要目录（留空 = $DSH_HOME/session-handoff）。 */
  summariesDir: Schema.string().default(''),
  /** Mnemon（Holographic）镜像开关。 */
  mnemonEnabled: Schema.boolean().default(true),
  /** Holographic store.json 绝对路径覆盖（留空 = 从 memory-providers.json 解析）。 */
  holographicStore: Schema.string().default(''),
  /** obsidian-wiki 镜像开关。 */
  obsidianEnabled: Schema.boolean().default(true),
  /** obsidian-wiki fork 仓库目录（python -m obsidian_wiki 的 cwd）。留空 = 未配置，镜像自动跳过。 */
  obsidianWikiDir: Schema.string().default(''),
  /** vault 路径（留空 = 未配置，镜像自动跳过）。 */
  obsidianVault: Schema.string().default(''),
  /** vault 内存放摘要笔记的子目录。 */
  obsidianNoteDir: Schema.string().default('session-summaries'),
  /** python 可执行文件。 */
  obsidianPython: Schema.string().default('python3'),
  /** 是否把摘要 `kb add` 进 obsidian-wiki 治理队列（obsidianAutoPublish=false 时留在队列等人审）。 */
  obsidianKbAdd: Schema.boolean().default(true),
  /** 会话摘要默认通过：add→extract→挂证→发布→渲染主题页，无需人审（后续用 kb edit / kb undo 变更）。 */
  obsidianAutoPublish: Schema.boolean().default(true),
  /** obsidian 镜像命令超时（毫秒）。抽取走本地 7B 模型，默认放宽。 */
  obsidianTimeoutMs: Schema.natural().min(10000).default(300000),
  /** zstd 可执行文件（历史会话日志为 session.v4.jsonl.zstd，回填需要）。 */
  zstdPath: Schema.string().default('zstd'),
})

/** 摘要器系统提示词。 */
const SUMMARIZER_SYSTEM = [
  '你是「会话交接摘要器」。你将看到一段 AI 编码助手会话的对话记录（用户与助手）。',
  '请输出一份供“下一个会话”使用的交接摘要，纯 Markdown，不要寒暄、不要代码块围栏。',
  '严格按以下小节输出（没有内容的小节写“无”）：',
  '## 会话目标',
  '## 关键结论与决定',
  '## 涉及文件与路径',
  '## 未完成与下一步',
  '## 交接注意（坑、约定、凭据位置等，绝不写秘密明文）',
  '总长度 400 字以内，短句、信息密度优先；保留具体文件名、ID、命令与数字。',
].join('\n')

/** 记录一条日志（优先 cordis logger，退化 console）。 */
function log(ctx, level, message, error) {
  try {
    const logger = ctx.logger
    if (logger && typeof logger[level] === 'function') return logger[level](message, error)
    if (level === 'error') return console.error(`[session-handoff] ${message}`, error ?? '')
    if (level !== 'debug') console.log(`[session-handoff] ${message}`, error ?? '')
  } catch {}
}

/** 原子写：临时文件 + rename。 */
function writeFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  fs.writeFileSync(tmp, content, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** 取用户/助手消息的纯文本。 */
function contentText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n').trim()
}

/** 单字符压缩空白并截断。 */
function oneLine(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** 管理页可编辑的数字字段与取值范围（与 Config 语义一致，越界回传错误而非静默截断）。 */
const UI_NUMBER_FIELDS = {
  idleMs: [3000, 86400000], recentInject: [0, 10], minUserMessages: [1, 100],
  maxInputChars: [1000, 200000], maxOutputTokens: [64, 32768], maxSummaryChars: [200, 20000],
  injectCharBudget: [500, 100000], timeoutMs: [5000, 600000], obsidianTimeoutMs: [10000, 1800000],
}
/** 管理页可编辑的布尔字段。 */
const UI_BOOLEAN_FIELDS = ['summarizeOnClose', 'includeSubagents', 'mnemonEnabled', 'obsidianEnabled', 'obsidianKbAdd', 'obsidianAutoPublish']
/** 管理页可编辑的字符串字段（路径 / 路由选择）。 */
const UI_STRING_FIELDS = ['provider', 'model', 'summariesDir', 'holographicStore', 'obsidianWikiDir', 'obsidianVault', 'obsidianNoteDir', 'obsidianPython', 'zstdPath']

/** 逐字段清洗管理页提交的配置补丁；未知字段与越界值回传错误列表。 */
function sanitizeConfigPatch(raw) {
  const clean = {}
  const errors = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { clean, errors: ['patch must be a plain object'] }
  for (const [key, value] of Object.entries(raw)) {
    const range = UI_NUMBER_FIELDS[key]
    if (range !== undefined) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < range[0] || value > range[1]) errors.push(`${key}: expect number in [${range[0]}, ${range[1]}]`)
      else clean[key] = Math.floor(value)
      continue
    }
    if (UI_BOOLEAN_FIELDS.includes(key)) {
      if (typeof value !== 'boolean') errors.push(`${key}: expect boolean`)
      else clean[key] = value
      continue
    }
    if (UI_STRING_FIELDS.includes(key)) {
      if (typeof value !== 'string' || value.length > 512) errors.push(`${key}: expect string up to 512 chars`)
      else clean[key] = value
      continue
    }
    errors.push(`${key}: field is not editable from the page`)
  }
  return { clean, errors }
}

/** 生成管理页 Remote 服务类（纯 JS 手写 typert 协议包要求的原型标记，语义与 @Remote 编译产物一致）。 */
function buildRemoteService(Base) {
  class SessionHandoffRemote extends Base {
    /** @param ctx - 宿主 Context；@param bridge - apply 闭包提供的数据与操作句柄。 */
    constructor(ctx, bridge) {
      super(ctx, 'sessionHandoff')
      this.bridge = bridge
    }
    async remoteOverview() { return this.bridge.overview() }
    async remoteDiagnostics(limit) { return this.bridge.diagnostics(limit) }
    async remoteRemove(sessionId) { return this.bridge.remove(sessionId) }
    async remoteSaveConfig(patch) { return this.bridge.saveConfig(patch) }
    async remoteResetConfig() { return this.bridge.resetConfig() }
    async remoteSummarizeNow(sessionId) { return this.bridge.summarizeNow(sessionId) }
    async remoteBackfillHistory(limit, mirrorObsidian) { return this.bridge.backfillHistory(limit, mirrorObsidian) }
  }
  const marker = (method, exportName) => Object.freeze({
    method,
    ...(exportName === undefined || exportName === method ? {} : { exportName }),
    invocation: Object.freeze({ kind: 'direct' }),
  })
  Object.defineProperty(SessionHandoffRemote.prototype, REMOTE_MARKER_KEY, {
    configurable: true,
    value: Object.freeze({ version: 1, methods: Object.freeze([
      marker('remoteOverview', 'overview'),
      marker('remoteDiagnostics', 'diagnostics'),
      // 端点名避开 RemoteNamespaceService 成员（remove/has/empty/methods/name/namespace 等保留）。
      marker('remoteRemove', 'drop'),
      marker('remoteSaveConfig', 'saveConfig'),
      marker('remoteResetConfig', 'resetConfig'),
      marker('remoteSummarizeNow', 'summarizeNow'),
      marker('remoteBackfillHistory', 'backfill'),
    ]) }),
  })
  return SessionHandoffRemote
}

/** 配置覆盖层文件位置：固定在使用方默认可发现的 $DSH_HOME/session-handoff/ 下，避免自身 summariesDir 被覆盖时找不到。 */
function overlayPathOf(home) {
  return path.join(home, 'session-handoff', 'plugin-config.json')
}

/**
 * 读一个历史会话的 zstd 压缩 JSONL，产出摘要所需的转写与元信息。
 * @param file - session.v4.jsonl.zstd 绝对路径；@param zstdPath - zstd 可执行文件。
 * @returns 会话信息，或 null（文件坏/无法解析）。
 */
function readHistorySession(file, zstdPath, maxInputChars) {
  return new Promise(resolve => {
    // 先试 zstd 命令；失败（未安装等）降级用 python3 + zstandard 模块解压。
    execFile(zstdPath, ['-dc', file], { maxBuffer: 96 * 1024 * 1024, timeout: 120000, env: process.env }, (error, stdout) => {
      if (error === null && typeof stdout === 'string' && stdout !== '') return parseHistory(stdout, resolve, maxInputChars)
      // 降级：python3 -c "import zstandard,sys; dctx=zstandard.ZstdDecompressor(); ..."
      const script = [
        'import zstandard, sys',
        'dctx = zstandard.ZstdDecompressor()',
        'with open(sys.argv[1], "rb") as f:',
        '    reader = dctx.stream_reader(f)',
        '    sys.stdout.buffer.write(reader.read())',
      ].join('\n')
      execFile('python3', ['-c', script, file], { maxBuffer: 96 * 1024 * 1024, timeout: 120000, env: process.env }, (error2, stdout2) => {
        if (error2 !== null || typeof stdout2 !== 'string' || stdout2 === '') return resolve(null)
        parseHistory(stdout2, resolve, maxInputChars)
      })
    })
  })
}

/** 解压后的 JSONL 文本 → 会话信息（id / 转写 / 路由 / lastSeq）。 */
function parseHistory(stdout, resolve, maxInputChars) {
  const info = { id: '', origin: '', userCount: 0, firstUserText: '', transcript: '', lastSeq: -1, createdAt: 0, route: undefined }
  const lines = []
  for (const line of stdout.split('\n')) {
    if (line === '') continue
    let d
    try { d = JSON.parse(line) } catch { continue }
    if (d.type === 'session') {
      if (typeof d.id === 'string') info.id = d.id
      if (typeof d.origin === 'string') info.origin = d.origin
      if (typeof d.createdAt === 'number') info.createdAt = d.createdAt
      continue
    }
    if (typeof d.seq === 'number' && d.seq > info.lastSeq) info.lastSeq = d.seq
    if (d.type === 'user/message' && (d.data?.source?.kind ?? d.data?.source) === 'user') {
      const text = contentText(d.data)
      if (text !== '') {
        info.userCount += 1
        if (info.firstUserText === '') info.firstUserText = text
        lines.push(`用户: ${oneLine(text, 4000)}`)
      }
    } else if (d.type === 'assistant/message') {
      const text = contentText(d.data?.message)
      if (text !== '') lines.push(`助手: ${oneLine(text, 2000)}`)
    } else if (d.type === 'request/header') {
      const c = d.data?.header?.config
      if (typeof c?.provider === 'string' && typeof c?.model === 'string') info.route = { provider: c.provider, model: c.model }
    }
  }
  if (info.id === '' && lines.length === 0) return resolve(null)
  let transcript = lines.join('\n')
  if (transcript.length > maxInputChars) transcript = `${transcript.slice(0, maxInputChars)}\n…（对话过长已截断）`
  info.transcript = transcript
  resolve(info)
}

export function apply(ctx, config) {
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : path.join(os.homedir(), '.dsh')
  // 管理页配置覆盖层：saveConfig 保存的字段逐条覆盖补丁行 config（优先级更高），页面「恢复」即删除覆盖层。
  const overlayFile = overlayPathOf(home)
  const loadOverlayRaw = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(overlayFile, 'utf8'))
      return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    } catch { return {} }
  }
  const configAtBoot = { ...config }
  for (const [key, value] of Object.entries(sanitizeConfigPatch(loadOverlayRaw()).clean)) config[key] = value
  const baseDir = config.summariesDir !== '' ? config.summariesDir : path.join(home, 'session-handoff')
  const summariesDir = path.join(baseDir, 'summaries')
  const indexFile = path.join(baseDir, 'index.json')
  fs.mkdirSync(summariesDir, { recursive: true, mode: 0o700 })

  /** 内存缓存：PromptContext 的 text 回调必须同步返回，故只在异步侧刷新此缓存。 */
  let entries = []
  const loadCache = () => {
    try { entries = JSON.parse(fs.readFileSync(indexFile, 'utf8')).entries ?? [] } catch { entries = [] }
  }
  loadCache()
  /** 诊断账本：宿主日志不可见时，触发/跳过/错误逐条可查。 */
  const diagFile = path.join(baseDir, 'diagnostics.jsonl')
  let diagCount = 0
  const diag = (kind, payload) => {
    try {
      if (diagCount > 20000) return
      diagCount += 1
      fs.appendFileSync(diagFile, JSON.stringify({ at: new Date().toISOString(), kind, ...payload }) + '\n')
    } catch {}
  }
  // 激活心跳：便于真机验证当前装载的是哪一代代码。
  try { writeFileAtomic(path.join(baseDir, 'plugin-state.json'), JSON.stringify({ version: VERSION, activatedAt: new Date().toISOString(), baseDir, config }, null, 2)) } catch {}
  diag('activate', { version: VERSION })
  const saveCache = () => {
    try { writeFileAtomic(indexFile, JSON.stringify({ version: 1, entries }, null, 2)) } catch (error) { log(ctx, 'error', 'index write failed', error) }
  }

  /** 每会话状态。 */
  const states = new Map()
  /** 最近见过的会话对象（管理页 summarizeNow 用；小容量防泄漏）。 */
  const sessionsRef = new Map()
  /** 历史回填进度快照（overview 透出，页面据此显示状态）。 */
  const backfillState = { running: false, scanned: 0, queued: 0, done: 0, failed: 0, skipped: 0, total: 0, remaining: 0 }
  /** 全局最近路由回退：本会话没记录到 request/header 时用它（任何会话的最近一次调用）。 */
  let globalRoute
  /** 正在生成摘要的会话：这些会话此刻的 llm/stream 与 request/header 都来自摘要器自身，
   *  不得写进 globalRoute / routeBySession，否则死路由会自我污染，兜底永远指向同一条死路。 */
  const summarizing = new Set()
  /** 持久兜底路由：索引里最近一次成功摘要用的 provider/model。
   *  宿主刚重启时 globalRoute 还没被观测到，回填/闲置摘要仍需一个"确认能用"的路由。 */
  let lastGoodRoute = (() => {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const r = entries[i]?.route
      if (typeof r?.provider === 'string' && r.provider !== '' && typeof r?.model === 'string' && r.model !== '') {
        return { provider: r.provider, model: r.model }
      }
    }
    return undefined
  })()
  /** llm/stream 观测到的按会话路由（真实调用来源，优先于 state.route）。 */
  const routeBySession = new Map()
  const stateOf = session => {
    let state = states.get(session.id)
    if (state === undefined) {
      state = { userCount: 0, route: undefined, timer: undefined, gen: 0, inflight: false, lastSummarizedSeq: -1 }
      const recorded = entries.find(entry => entry.sessionId === session.id)
      if (recorded !== undefined) state.lastSummarizedSeq = recorded.lastSeq
      states.set(session.id, state)
    }
    return state
  }

  const sessionsRootDir = path.join(home, 'sessions')
  /** 定位某会话的压缩对话记录；找不到返回空串。 */
  const findSessionFile = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return ''
    try {
      for (const ws of fs.readdirSync(sessionsRootDir)) {
        const file = path.join(sessionsRootDir, ws, sessionId, 'session.v4.jsonl.zstd')
        try { if (fs.statSync(file).isFile()) return file } catch { continue }
      }
    } catch {}
    return ''
  }
  const closeInflight = new Set()
  /** 「会话关闭即摘要」：宿主销毁会话运行体（关标签 / 删除会话 / 进程退出）时，
   *  按磁盘上的对话记录立刻补一条摘要，不等 idleMs。已摘到同一 seq 则跳过，不重复消耗 token。 */
  const summarizeClosedSession = async (sessionId, reason) => {
    if (config.summarizeOnClose !== true) return
    if (typeof sessionId === 'string' && sessionId !== '' && closeInflight.has(sessionId)) {
      // 同一会话的 dispose 可能在首次摘要完成前再次到达；去重但不能静默，否则账本查不到。
      return diag('close-skip', { sessionId, reason, why: 'inflight' })
    }
    if (typeof sessionId !== 'string' || sessionId === '') return
    closeInflight.add(sessionId)
    try {
      const file = findSessionFile(sessionId)
      if (file === '') return diag('close-skip', { sessionId, reason, why: 'no-file' })
      const info = await readHistorySession(file, config.zstdPath, config.maxInputChars)
      if (info === null || info.id === '') return diag('close-skip', { sessionId, reason, why: 'parse-failed' })
      if (config.includeSubagents !== true && info.origin === 'subagent') return diag('close-skip', { sessionId, reason, why: 'subagent' })
      if (info.userCount < config.minUserMessages || info.transcript === '') {
        return diag('close-skip', { sessionId, reason, why: 'too-few-messages', userCount: info.userCount })
      }
      const recorded = entries.find(entry => entry.sessionId === sessionId)
      if (recorded !== undefined && typeof recorded.lastSeq === 'number' && recorded.lastSeq >= info.lastSeq) {
        return diag('close-skip', { sessionId, reason, why: 'up-to-date', lastSeq: info.lastSeq })
      }
      const candidates = routeCandidates(info.route)
      if (candidates.length === 0) return diag('close-skip', { sessionId, reason, why: 'no-route' })
      const best = await generateBestRoute(sessionId, info.transcript, candidates, config.timeoutMs, 'close')
      if (best.text === '') {
        return diag('close-skip', { sessionId, reason, why: 'empty-summary', route: `${best.route.provider}/${best.route.model}`, attempts: best.attempts })
      }
      await persistSummary(sessionId, best.text, best.route, { firstUserText: info.firstUserText, lastSeq: info.lastSeq })
      diag('close-summarized', { sessionId, reason, seq: info.lastSeq, attempts: best.attempts, userCount: info.userCount, route: `${best.route.provider}/${best.route.model}` })
    } catch (error) {
      diag('close-error', { sessionId, reason, message: String(error?.message ?? error) })
    } finally {
      closeInflight.delete(sessionId)
    }
  }

  const eligible = session => {
    if (config.includeSubagents) return true
    const header = session.header ?? {}
    // 只排除 subagent 会话；用户从 UI 分叉出的会话（isSeeded）是正常用户会话，应当摘要。
    return header.origin !== 'subagent'
  }

  /** 组装送给摘要模型的对话文本。 */
  const buildTranscript = (session, throughSeq) => {
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents(0, throughSeq) : []
    const lines = []
    for (const event of events) {
      if (event.type === 'user/message') {
        if (event.data?.source?.kind !== 'user') continue
        const text = contentText(event.data)
        if (text !== '') lines.push(`用户: ${oneLine(text, 4000)}`)
      } else if (event.type === 'assistant/message') {
        const text = contentText(event.data?.message)
        if (text !== '') lines.push(`助手: ${oneLine(text, 2000)}`)
      }
    }
    if (lines.length === 0) return ''
    let transcript = lines.join('\n')
    if (transcript.length > config.maxInputChars) {
      // 尾部偏重：交接摘要最重要的是"最后在做什么"，从头截断会把最近状态全丢掉。
      // 保留第一条真人消息（标题与目标来源）+ 尽量多的最近对话。
      const head = lines.length > 1 ? `${lines[0]}\n…（中间对话已省略）\n` : ''
      const budget = config.maxInputChars - head.length
      transcript = head + lines.slice(1).join('\n').slice(-budget)
    }
    return transcript
  }

  /** 摘要用路由候选：死路由（provider 端口拒连 / 模型下架）不抛异常，只是流里一个块都没有，
   *  只能"逐个试到有人吐正文为止"。会话自带路由优先，其次最近一次真实调用，最后索引里
   *  最近一次成功摘要用的路由；按 provider+model 去重。设置里显式钉死 provider+model 时只用那一条。 */
  const routeCandidates = (infoRoute) => {
    const out = []
    const push = (r) => {
      if (typeof r?.provider !== 'string' || r.provider === '') return
      if (typeof r?.model !== 'string' || r.model === '') return
      if (out.some(c => c.provider === r.provider && c.model === r.model)) return
      out.push({ provider: r.provider, model: r.model })
    }
    if (config.provider !== '' && config.model !== '') push({ provider: config.provider, model: config.model })
    else { push(infoRoute); push(globalRoute); push(lastGoodRoute) }
    return out
  }

  /** 用指定路由生成一次摘要，每次都有独立的超时预算。 */
  const generateWithRoute = async (sessionId, transcript, route, timeoutMs) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('summary timeout')), timeoutMs)
    timer.unref?.()
    try { return await generate({ id: sessionId }, transcript, route, controller.signal) }
    finally { clearTimeout(timer) }
  }

  /** 试遍路由候选直到出正文；返回 { text, route, attempts }。 */
  const generateBestRoute = async (sessionId, transcript, candidates, timeoutMs, tag) => {
    let lastError = null
    for (let i = 0; i < candidates.length; i += 1) {
      const route = candidates[i]
      let text = ''
      try {
        text = await generateWithRoute(sessionId, transcript, route, timeoutMs)
      } catch (error) {
        // 端口拒连有两种表现：静默空流，或适配器直接把错误抛出来。两者都只说明"这条路不通"，
        // 必须继续试下一条候选——穿透出去会让后面（很可能是现役可用）的路由永远轮不到。
        lastError = String(error?.message ?? error)
        diag(`${tag}-route-error`, { sessionId, route: `${route.provider}/${route.model}`, attempt: i + 1, message: lastError })
      }
      if (text !== '') {
        if (i > 0) diag(`${tag}-route-retry`, { sessionId, from: `${candidates[0].provider}/${candidates[0].model}`, to: `${route.provider}/${route.model}`, attempt: i + 1, lastError })
        return { text, route, attempts: i + 1, lastError }
      }
    }
    return { text: '', route: candidates[0], attempts: candidates.length, lastError }
  }

  /** 调 LLM 生成摘要正文。 */
  const generate = async (session, transcript, route, signal) => {
    const assembler = new BlockAssembler()
    summarizing.add(session.id)
    try {
      // 直接调 ctx.llm.stream()，不走 prepareCall——prepareCall 会经过 resolveCallWithInfo
      // 给 maxTokens 补默认值，导致 callConfigEquals 校验失败（DSH NEXT 2.x 实测）。
      for await (const chunk of ctx.llm.stream({
        provider: route.provider,
        model: route.model,
        maxTokens: config.maxOutputTokens,
        messages: [createUserMessage({ content: [{ type: 'text', text: transcript }], source: { kind: 'session-handoff-summary' } })],
        system: SUMMARIZER_SYSTEM,
        sessionId: session.id,
        // 关键：llm/stream 钩子靠 purpose 排除自身调用。不传它，摘要调用会把（可能已失效的）
        // 模型写进 globalRoute，之后所有兜底都指向同一条死路由。
        purpose: 'session-handoff-summary',
        signal,
      })) assembler.push(chunk)
    } finally {
      summarizing.delete(session.id)
    }
    const blocks = assembler.blocks()
    const text = blocks.filter(block => block?.type === 'text').map(block => block.text).join('\n').trim()
    // 空摘要要能远程定性：只有 reasoning 块 / 完全空流 / 被中止，是三种完全不同的故障。
    if (text === '') {
      diag('generate-empty', {
        sessionId: session.id,
        route: `${route.provider}/${route.model}`,
        blocks: blocks.length,
        blockTypes: [...new Set(blocks.map(block => block?.type ?? typeof block))].slice(0, 8),
        aborted: signal?.aborted === true,
      })
    }
    return text
  }

  /** 解析 Mnemon（Holographic）store.json 路径；未配置或找不到活动空间返回空串。 */
  const resolveHolographicStore = () => {
    try {
      if (config.holographicStore !== '') return config.holographicStore
      const registryPath = path.join(os.homedir(), '.mnemon', 'state', 'memory-providers.json')
      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'))
      const body = (registry.bodies ?? []).find(item => item.active === true && item.providerId === 'holographic')
      return body?.externalId ?? ''
    } catch { return '' }
  }

  /** Mnemon / Holographic 镜像（同 provider 的落盘形态：version/facts/trustScore…）。 */
  const mirrorToMnemon = (entry, summaryText) => {
    if (!config.mnemonEnabled) return
    try {
      const storePath = resolveHolographicStore()
      if (storePath === '') return log(ctx, 'debug', 'mnemon mirror skipped: no active holographic body')
      let store = { version: 1, facts: [] }
      if (fs.existsSync(storePath)) {
        const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'))
        if (parsed?.version === 1 && Array.isArray(parsed.facts)) store = parsed
      }
      const marker = `[session-handoff ${entry.sessionId}]`
      const now = new Date().toISOString()
      const content = `${marker} 上次会话交接摘要（${entry.generatedAt}）：\n${summaryText}`
      if (store.facts.some(fact => fact.content === content)) return
      store.facts.push({
        id: `holo-${randomUUID()}`,
        content,
        category: 'context',
        tags: ['session-handoff', `session:${entry.sessionId}`],
        entities: [entry.sessionId],
        trustScore: 0.8,
        importance: 4,
        createdAt: now,
        updatedAt: now,
      })
      writeFileAtomic(storePath, JSON.stringify(store, null, 2))
      diag('mnemon-mirrored', { sessionId: entry.sessionId, storePath, facts: store.facts.length })
    } catch (error) {
      diag('mnemon-failed', { sessionId: entry.sessionId, message: String(error?.message ?? error) })
      log(ctx, 'warn', 'mnemon mirror failed', error)
    }
  }

  /** obsidian-wiki 镜像：vault 笔记 + kb add 入队（不自动抽取/发布）。 */
  const mirrorToObsidian = (entry, summaryText, summaryFile) => new Promise(resolve => {
    if (!config.obsidianEnabled) return resolve()
    const done = () => resolve()
    try {
      const vault = config.obsidianVault !== '' ? config.obsidianVault : ''
      if (vault !== '') {
        fs.mkdirSync(vault, { recursive: true })
        const globalConfigDir = path.join(process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME !== '' ? process.env.XDG_CONFIG_HOME : path.join(os.homedir(), '.config'), 'obsidian-wiki')
        const globalConfig = path.join(globalConfigDir, 'config')
        try {
          if (!fs.existsSync(globalConfig) && !fs.existsSync(path.join(os.homedir(), '.obsidian-wiki', 'config'))) {
            fs.mkdirSync(globalConfigDir, { recursive: true })
            fs.writeFileSync(globalConfig, `OBSIDIAN_VAULT_PATH=${vault}\n`)
          }
        } catch {}
        const noteDir = path.join(vault, config.obsidianNoteDir)
        fs.mkdirSync(noteDir, { recursive: true })
        const noteFile = path.join(noteDir, path.basename(summaryFile))
        writeFileAtomic(noteFile, summaryText)
        if (!config.obsidianKbAdd) return done()
        if (config.obsidianWikiDir === '') {
          // 只配了 vault 没配治理库目录：笔记已落盘，kb 步骤跳过（防混合配置下 execFile cwd 为空）。
          log(ctx, 'debug', 'obsidian kb step skipped: no wiki dir configured')
          return done()
        }
        const title = `会话摘要 ${entry.generatedAtLocal} ${entry.sessionId}`
        let args
        let cwd = config.obsidianWikiDir
        if (config.obsidianAutoPublish && KB_HELPER !== '') {
          // 默认通过：随包助手 add→extract→挂证→发布→渲染，仅作用于本源条目。
          args = [KB_HELPER, '--wiki-dir', config.obsidianWikiDir, '--vault', vault, '--title', title, '--file', noteFile, '--json']
          cwd = config.obsidianWikiDir
        } else {
          args = ['-m', 'obsidian_wiki', 'kb', 'add', '--title', title, '--source', 'session-handoff', '--file', noteFile, '--json', '--vault', vault]
        }
        execFile(config.obsidianPython, args, { cwd, timeout: config.obsidianTimeoutMs, env: process.env }, (error, stdout, stderr) => {
          // 入库结果进诊断账本：以前只 log(ctx)，宿主日志一不可见「图谱没建成」就没人知道。
          let kbStats = null
          try { kbStats = JSON.parse(String(stdout ?? '').trim().split('\n').pop() ?? '') } catch {}
          if (kbStats !== null && typeof kbStats !== 'object') kbStats = null
          const exitCode = error?.code ?? 0
          const extraction = kbStats?.extraction
          const kbEmpty = kbStats === null || !((extraction?.entities ?? 0) || (extraction?.claims ?? 0) || (extraction?.relations ?? 0))
          diag(kbEmpty || exitCode !== 0 ? 'kb-failed' : 'kb-published', {
            sessionId: entry.sessionId,
            exitCode,
            sourceId: kbStats?.source_id ?? null,
            extraction: extraction ?? null,
            published: { claims: kbStats?.claims ?? null, relations: kbStats?.relations ?? null, entities: kbStats?.entities ?? null },
            pages: Array.isArray(kbStats?.pages) ? kbStats.pages.length : 0,
            helperErrors: Array.isArray(kbStats?.errors) ? kbStats.errors.slice(0, 5) : [],
            rawHead: typeof kbStats?.raw_head === 'string' ? oneLine(kbStats.raw_head, 160) : undefined,
            stderr: exitCode !== 0 ? oneLine(stderr, 300) : undefined
          })
          if (error !== null) log(ctx, 'warn', `obsidian ${config.obsidianAutoPublish ? 'auto-publish' : 'kb add'} failed (exit ${error?.code}): ${oneLine(stderr, 400)}`)
          else if (config.obsidianAutoPublish) log(ctx, 'info', `obsidian auto-publish: ${oneLine(stdout, 600)}`)
          done()
        })
      } else {
        log(ctx, 'debug', 'obsidian mirror skipped: no vault')
        done()
      }
    } catch (error) {
      log(ctx, 'warn', 'obsidian mirror failed', error)
      done()
    }
  })

  /** 完整摘要流水线。 */
  /** 摘要持久化公共段：写文件、更新索引链、三处镜像。闲置路径与历史回填共用。 */
  const persistSummary = async (sessionId, summaryText, route, opts) => {
    const { firstUserText, lastSeq, mirrorObsidian = true } = opts
    if (typeof route?.provider === 'string' && route.provider !== '' && typeof route?.model === 'string' && route.model !== '') {
      lastGoodRoute = { provider: route.provider, model: route.model }
    }
    const now = new Date()
    const generatedAt = now.toISOString()
    const generatedAtLocal = now.toLocaleString('zh-CN', { hour12: false })
    // 先移除同会话旧版，上一条 = 移除后索引里的最后一条（重新生成时不会指向自己）。
    const index = entries.findIndex(item => item.sessionId === sessionId)
    if (index >= 0) {
      const stale = entries[index].file
      entries.splice(index, 1)
      if (typeof stale === 'string' && stale !== '' && path.dirname(stale) === summariesDir) {
        try { fs.rmSync(stale) } catch {}
      }
    }
    const previousSessionId = entries.length >= 1 ? entries[entries.length - 1].sessionId : ''
    const entry = {
      sessionId,
      generatedAt,
      generatedAtLocal,
      lastSeq,
      file: '',
      route,
      title: firstUserText !== undefined && firstUserText !== '' ? oneLine(firstUserText, 60) : '',
      previousSessionId,
      content: summaryText,
    }
    const fileName = `${generatedAt.replace(/[:.]/g, '-')}__${sessionId}.md`
    entry.file = path.join(summariesDir, fileName)
    const fileBody = [
      `<!-- session-handoff-summary -->`,
      `- sessionId: ${sessionId}`,
      `- generatedAt: ${generatedAt}`,
      `- generatedAtLocal: ${generatedAtLocal}`,
      `- lastSeq: ${lastSeq}`,
      `- route: ${route.provider}/${route.model}`,
      `- previousSession: ${entry.previousSessionId === '' ? '(none)' : entry.previousSessionId}`,
      `- summariesDir: ${summariesDir}`,
      '',
      summaryText,
    ].join('\n')
    writeFileAtomic(entry.file, fileBody)
    entries.push(entry)
    if (entries.length > 200) entries = entries.slice(entries.length - 200)
    saveCache()
    log(ctx, 'info', `summarized session ${sessionId} (seq ${lastSeq}) → ${fileName}`)
    diag('summarized', { sessionId, seq: lastSeq, route, file: entry.file })
    // Mnemon 镜像同步先做（毫秒级）：obsidian 抽取走本地 7B 模型可达数分钟，不能让记忆镜像等它。
    mirrorToMnemon(entry, summaryText)
    if (mirrorObsidian) await mirrorToObsidian(entry, fileBody, entry.file)
    return entry
  }

  const summarize = async (session, state) => {
    if (state.inflight) return
    const throughSeq = session.seq
    if (throughSeq <= state.lastSummarizedSeq) return
    const route = config.provider !== '' && config.model !== '' ? { provider: config.provider, model: config.model } : state.route ?? routeBySession.get(session.id) ?? globalRoute ?? lastGoodRoute
    if (route === undefined) {
      log(ctx, 'warn', `skip summary for ${session.id}: no route recorded yet`)
      diag('skip', { sessionId: session.id, reason: 'no-route', retry: state.retries ?? 0, observed: state.observed })
      // 激活时机撞上已发出的 request/header 时会没路由：短窗重试，避免整段闲置被浪费。
      if ((state.retries ?? 0) < 2 && state.timer === undefined) {
        state.retries = (state.retries ?? 0) + 1
        state.timer = setTimeout(() => { state.timer = undefined; void summarize(session, state) }, 60000)
        state.timer.unref?.()
      }
      return
    }
    state.inflight = true
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('summary timeout')), config.timeoutMs)
    timer.unref?.()
    try {
      const transcript = buildTranscript(session, throughSeq)
      if (transcript === '') return diag('skip', { sessionId: session.id, reason: 'empty-transcript' })
      // 断点恢复的会话内存计数为零，按对话记录里的真人消息行数判定。
      const userLines = transcript.split('\n').filter(line => line.startsWith('用户: ')).length
      if (state.userCount < config.minUserMessages && userLines < config.minUserMessages) return diag('skip', { sessionId: session.id, reason: 'too-few-user-messages', userCount: state.userCount, userLines })
      const summaryText = await generate(session, transcript, route, controller.signal)
      if (summaryText === '') return diag('skip', { sessionId: session.id, reason: 'empty-summary', route })
      await persistSummary(session.id, summaryText, route, { firstUserText: state.firstUserText, lastSeq: throughSeq })
      state.lastSummarizedSeq = throughSeq
      state.retries = 0
    } catch (error) {
      if (controller.signal.aborted) log(ctx, 'warn', `summary timeout for ${session.id}`)
      else log(ctx, 'error', `summary failed for ${session.id}`, error)
      diag('error', { sessionId: session.id, reason: controller.signal.aborted ? 'llm-timeout' : 'llm-error', message: String(error?.message ?? error), retry: state.retries ?? 0 })
      // LLM 失败（模型忙/网关抖动）短时重试一次。
      if ((state.retries ?? 0) < 1 && !controller.signal.aborted && state.timer === undefined) {
        state.retries = (state.retries ?? 0) + 1
        state.timer = setTimeout(() => { state.timer = undefined; void summarize(session, state) }, 120000)
        state.timer.unref?.()
      }
    } finally {
      clearTimeout(timer)
      state.inflight = false
    }
  }

  ctx.effect(() => {
    // 路由观测主通道：llm/stream waterfall（每次真实 LLM 调用携带 provider/model，
    // dsh-session-title 同款姿势）。request/header 是 step 内补记的日志事件，可能不进 session/event。
    ctx.on('llm/stream', (options, next) => {
      try {
        if (typeof options?.provider === 'string' && typeof options?.model === 'string' && options.purpose !== 'session-handoff-summary') {
          globalRoute = { provider: options.provider, model: options.model }
          if (typeof options.sessionId === 'string') {
            const observed = routeBySession.get(options.sessionId)
            if (observed === undefined || observed.provider !== globalRoute.provider || observed.model !== globalRoute.model) routeBySession.set(options.sessionId, globalRoute)
          }
        }
      } catch {}
      return next()
    }, { global: true, prepend: true })

    // 会话关闭即摘要：宿主销毁会话运行体时触发（关标签常常只是 detach，不一定 dispose，
    // 故用 session-disposed 信标在真机上确认到底哪些动作会走到这里）。
    ctx.on('session/disposed', (session) => {
      const id = session?.id
      try {
        const state = states.get(id)
        if (state !== undefined) {
          if (state.timer !== undefined) { clearTimeout(state.timer); state.timer = undefined }
          state.gen += 1
          state.inflight = false
        }
      } catch {}
      diag('session-disposed', { sessionId: id, active: sessionsRef.size, summarizeOnClose: config.summarizeOnClose === true })
      if (config.summarizeOnClose === true) void summarizeClosedSession(id, 'disposed')
      // 运行体已销毁：清掉按会话缓存，让它重新变成「回填历史」的候选。
      try { sessionsRef.delete(id); states.delete(id) } catch {}
    }, { global: true, prepend: true })

    ctx.on('session/event', (session, event) => {
      // 诊断：记录实际到达的事件类型，防止再被事件形状假设蒙蔽。
      let state
      try {
        state = stateOf(session)
        state.observed = state.observed ?? {}
        state.observed[event.type] = (state.observed[event.type] ?? 0) + 1
      } catch {}
      // request/header 在 eligible 之前记录：subagent 的路由也能作全局回退。
      if (event.type === 'request/header' && summarizing.has(session.id)) {
        // 该会话正在生成摘要，这条 request/header 是摘要器自己发的，不能当作用户的现役路由。
      } else if (event.type === 'request/header') {
        const headerConfig = event.data?.header?.config
        if (typeof headerConfig?.provider === 'string' && typeof headerConfig?.model === 'string') {
          globalRoute = { provider: headerConfig.provider, model: headerConfig.model }
          if (state) state.route = globalRoute
        }
        return
      }
      if (!eligible(session)) return
      state = state ?? stateOf(session)
      if (event.type === 'user/message') {
        if (event.data?.source?.kind === 'user') {
          state.userCount += 1
          if (state.firstUserText === undefined) state.firstUserText = contentText(event.data)
        }
        return
      }
      if (event.type === 'turn/end') {
        if (state.timer !== undefined) clearTimeout(state.timer)
        state.gen += 1
        diag('idle-scheduled', { sessionId: session.id, seq: session.seq, in: config.idleMs, observed: state.observed, hasRoute: state.route !== undefined || routeBySession.has(session.id) || globalRoute !== undefined })
        state.timer = setTimeout(() => {
          state.timer = undefined
          void summarize(session, state)
        }, config.idleMs)
        state.timer.unref?.()
      }
    })

    // 每个新 agent 注册一份 per-agent 的动态上下文（text 同步返回缓存内容）。
    // subagent 也注入：摘要块很小，且委派任务知道"最近在做什么"有帮助；被排除的只是摘要生成。
    ctx.on('agent/created', payload => {
      const agent = payload?.agent
      const session = agent?.session
      if (session === undefined || agent.ctx?.systemPrompt === undefined) return
      try {
        agent.ctx.systemPrompt.context({
          name: 'session-handoff-summary',
          order: 8600,
          interpolate: false,
          text: () => {
            if (config.recentInject <= 0 || entries.length === 0) return ''
            const picks = entries.filter(entry => entry.sessionId !== session.id).slice(-config.recentInject).reverse()
            if (picks.length === 0) return ''
            const lines = [`【会话交接摘要 · session-handoff-summary 自动生成 · 最近 ${picks.length} 条（新→旧）】用户提到“上次 / 之前 / 继续”时优先依据以下摘要；需要更多上下文可读 summariesDir 下的文件（每条含 sessionId）。`]
            let used = 0
            for (const pick of picks) {
              const body = (pick.content ?? '').replace(/\s+/g, ' ')
              const clipped = body.length > config.maxSummaryChars ? `${body.slice(0, config.maxSummaryChars - 1)}…` : body
              const line = `◆ 会话 ${pick.sessionId}｜${pick.generatedAtLocal}｜上一条: ${pick.previousSessionId === '' || pick.previousSessionId === undefined ? '(无)' : pick.previousSessionId}｜文件: ${pick.file}\n${clipped}`
              if (used + line.length > config.injectCharBudget) break
              used += line.length + 1
              lines.push(line)
            }
            return lines.join('\n')
          },
        })
      } catch (error) {
        // 同名注册等意外不致命。
        log(ctx, 'warn', `prompt context registration failed for ${session.id}`, error)
      }
    })

    return () => {
      for (const state of states.values()) if (state.timer !== undefined) clearTimeout(state.timer)
      states.clear()
    }
  }, 'session-handoff-summary lifecycle')

  // 信标通道：浏览器 client 各阶段（factory/依赖/$mount/注册/渲染）fetch 上报到这里，
  // 落自己的诊断账本——宿主日志与浏览器控制台都不可见时，这是唯一的远程观测点。
  ctx.inject(['webServer'], (webCtx) => webCtx.effect(() => {
    try {
      return webCtx.webServer.register({
        kind: 'prefix',
        path: '/session-handoff-ui',
        resource: async (request) => {
          try {
            const url = new URL(request.url, 'http://local')
            diag('ui-beacon', { stage: url.searchParams.get('stage') ?? 'unknown', detail: (url.searchParams.get('detail') ?? '').slice(0, 300) })
            return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
          } catch { return new Response('err', { status: 500 }) }
        },
      })
    } catch (error) {
      diag('ui-beacon-register-failed', { error: String(error?.message ?? error) })
      return () => {}
    }
  }, 'session-handoff ui beacon'))

  // 管理页 RPC 服务：浏览器经 Typert Gateway 调 sessionHandoff/* 端点。
  // 形参名即 wire 名（网关 SRC 模式按形参名校验），不得改名或引入解构/默认值。
  // 自证：client 组装表里有我们才有页面。宿主日志不可见，探测结果落自己的诊断账本。
  ctx.inject(['clientModules'], (probeCtx) => {
    const probe = (phase) => {
      try {
        const graph = probeCtx.clientModules.graph?.()
        const rows = Array.isArray(graph?.entries) ? graph.entries : []
        const mine = rows.find(entry => entry?.id === 'session-handoff-summary')
        diag('client-table-probe', { phase, inTable: mine !== undefined, rows: rows.length, ...(mine === undefined ? {} : { rev: graph.rev }) })
      } catch (error) {
        diag('client-table-probe', { phase, inTable: false, error: String(error?.message ?? error) })
      }
    }
    probe('immediate')
    const timer = setTimeout(() => probe('delayed'), 5000)
    timer.unref?.()
  })
  if (RemoteServiceBase !== undefined) {
    try {
      const bridge = {
        overview: () => {
          diag('remote-overview', {}) // 浏览器页面拉了数据 = UI 装载成功
          return ({
          version: VERSION,
          baseDir, summariesDir, overlayFile, diagFile,
          config: { ...config },
          overlay: loadOverlayRaw(),
          entries: entries.slice(-100).reverse().map(entry => ({
            ...entry,
            content: typeof entry.content === 'string' && entry.content.length > 4000 ? `${entry.content.slice(0, 4000)}…` : String(entry.content ?? ''),
          })),
          activeSessions: [...sessionsRef.keys()],
          backfill: { ...backfillState },
          })
        },
        diagnostics: (limit) => {
          const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 200
          try {
            const size = fs.statSync(diagFile).size
            const start = Math.max(0, size - 131072)
            const fd = fs.openSync(diagFile, 'r')
            try {
              const buffer = Buffer.alloc(size - start)
              fs.readSync(fd, buffer, 0, buffer.length, start)
              const lines = buffer.toString('utf8').split('\n').filter(line => line.trim() !== '')
              if (start > 0 && lines.length > 0) lines.shift() // 首条可能被窗口截断一半
              const out = []
              for (const line of lines.slice(-n).reverse()) { try { out.push(JSON.parse(line)) } catch {} }
              return out
            } finally { fs.closeSync(fd) }
          } catch { return [] }
        },
        remove: (sessionId) => {
          if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, errors: ['sessionId required'] }
          const removed = { index: false, file: false, note: false, facts: 0 }
          const index = entries.findIndex(item => item.sessionId === sessionId)
          if (index >= 0) {
            const stale = entries[index].file
            entries.splice(index, 1)
            saveCache()
            removed.index = true
            if (typeof stale === 'string' && stale !== '') {
              if (path.dirname(stale) === summariesDir) { try { fs.rmSync(stale); removed.file = true } catch {} }
              // vault 笔记与摘要文件同名；治理库条目保留（有审计），需要撤除用 kb undo。
              const noteFile = path.join(config.obsidianVault, config.obsidianNoteDir, path.basename(stale))
              if (config.obsidianVault !== '' && fs.existsSync(noteFile)) { try { fs.rmSync(noteFile); removed.note = true } catch {} }
            }
          }
          // Mnemon 镜像里该会话的摘要 fact 一并删除（双重限定 tag + 内容前缀，不误伤用户自写记忆）。
          try {
            const storePath = resolveHolographicStore()
            if (storePath !== '' && fs.existsSync(storePath)) {
              const store = JSON.parse(fs.readFileSync(storePath, 'utf8'))
              if (Array.isArray(store.facts)) {
                const before = store.facts.length
                store.facts = store.facts.filter(fact => !(
                  Array.isArray(fact?.tags) && fact.tags.includes(`session:${sessionId}`)
                  && String(fact?.content ?? '').startsWith(`[session-handoff ${sessionId}]`)
                ))
                const dropped = before - store.facts.length
                if (dropped > 0) { writeFileAtomic(storePath, JSON.stringify(store, null, 2)); removed.facts = dropped }
              }
            }
          } catch {}
          diag('ui-remove', { sessionId, removed })
          return { ok: true, removed }
        },
        saveConfig: (patch) => {
          const { clean, errors } = sanitizeConfigPatch(patch)
          if (errors.length > 0) return { ok: false, errors }
          if (Object.keys(clean).length === 0) return { ok: true, config: { ...config }, unchanged: true }
          try {
            writeFileAtomic(overlayFile, JSON.stringify({ ...loadOverlayRaw(), ...clean }, null, 2))
            for (const [key, value] of Object.entries(clean)) config[key] = value
            try { writeFileAtomic(path.join(baseDir, 'plugin-state.json'), JSON.stringify({ version: VERSION, activatedAt: new Date().toISOString(), baseDir, config, overlay: clean }, null, 2)) } catch {}
            diag('ui-save-config', { keys: Object.keys(clean) })
            return { ok: true, config: { ...config } }
          } catch (error) { return { ok: false, errors: [String(error?.message ?? error)] } }
        },
        resetConfig: () => {
          try { if (fs.existsSync(overlayFile)) fs.rmSync(overlayFile) } catch (error) { return { ok: false, errors: [String(error?.message ?? error)] } }
          for (const key of Object.keys(config)) if (!Object.is(config[key], configAtBoot[key])) config[key] = configAtBoot[key]
          diag('ui-reset-config', {})
          return { ok: true, config: { ...config } }
        },
        summarizeNow: async (sessionId) => {
          if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, errors: ['sessionId required'] }
          const session = sessionsRef.get(sessionId)
          if (session === undefined) return { ok: false, errors: [`session ${sessionId} is not active in this process`] }
          const state = stateOf(session)
          if (state.inflight === true) return { ok: false, errors: ['a summary run is already in flight for this session'] }
          if (state.timer !== undefined) { clearTimeout(state.timer); state.timer = undefined }
          await summarize(session, state)
          diag('ui-summarize', { sessionId, lastSummarizedSeq: state.lastSummarizedSeq })
          return { ok: true, lastSummarizedSeq: state.lastSummarizedSeq }
        },
        // 历史回填：扫描 $DSH_HOME/sessions/ 的压缩日志，为「插件安装前已结束」的会话批量补摘要。
        // 立即返回，解压/生成在后台串行跑；进度经 overview.backfill 透出。
        backfillHistory: (limit, mirrorObsidian) => {
          if (backfillState.running === true) return { ok: false, errors: ['backfill already running'] }
          // limit<=0 表示"跑完全部候选"（上限 500 条，单轮串行跑完，页面关掉也继续）。
          const n = typeof limit === 'number' && Number.isFinite(limit)
            ? (limit <= 0 ? 500 : Math.max(1, Math.min(500, Math.floor(limit))))
            : 20
          const wantObsidian = mirrorObsidian === true
          const sessionsRoot = path.join(home, 'sessions')
          const files = []
          try {
            for (const ws of fs.readdirSync(sessionsRoot)) {
              const wsDir = path.join(sessionsRoot, ws)
              let dirs
              try { dirs = fs.readdirSync(wsDir) } catch { continue }
              for (const dirName of dirs) {
                if (dirName.startsWith('mnemon-review') || dirName.startsWith('.')) continue
                const file = path.join(wsDir, dirName, 'session.v4.jsonl.zstd')
                try { if (fs.statSync(file).isFile()) files.push(file) } catch {}
              }
            }
          } catch (error) {
            return { ok: false, errors: [`scan failed: ${String(error?.message ?? error)}`] }
          }
          backfillState.running = true
          backfillState.scanned = files.length
          backfillState.queued = 0
          backfillState.done = 0
          backfillState.failed = 0
          backfillState.skipped = 0
          diag('backfill-start', { scanned: files.length, limit: n, obsidian: wantObsidian })
          void (async () => {
            try {
              const summarized = new Set(entries.map(entry => entry.sessionId))
              const queue = []
              for (const file of files) {
                const info = await readHistorySession(file, config.zstdPath, config.maxInputChars)
                if (info === null || summarized.has(info.id) || sessionsRef.has(info.id)
                  || (config.includeSubagents !== true && info.origin === 'subagent')
                  || info.userCount < config.minUserMessages || info.transcript === '') {
                  backfillState.skipped += 1
                  continue
                }
                queue.push(info)
              }
              // 按会话创建时间升序：旧的先入库，previousSessionId 链才自然。
              queue.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
              backfillState.queued = Math.min(queue.length, n)
              // total/remaining 供页面显示「剩 ~N」：按 候选总数 - 已完成 计，失败项仍无摘要故计入。
              backfillState.total = queue.length
              backfillState.remaining = Math.max(0, queue.length - backfillState.done)
              for (const info of queue.slice(0, n)) {
                // 路由选择复用共享候选逻辑（与「会话关闭即摘要」同一份实现，避免两处再次分叉）；
                // 回填给两倍时限（历史对话普遍更长）。
                const candidates = routeCandidates(info.route)
                diag('backfill-candidates', { sessionId: info.id, pinned: config.provider !== '' && config.model !== '', candidates: candidates.map(c => `${c.provider}/${c.model}`), globalRoute: globalRoute ? `${globalRoute.provider}/${globalRoute.model}` : null, lastGoodRoute: lastGoodRoute ? `${lastGoodRoute.provider}/${lastGoodRoute.model}` : null, entries: entries.length })
                if (candidates.length === 0) { backfillState.failed += 1; diag('backfill-skip', { sessionId: info.id, reason: 'no-route' }); continue }
                try {
                  const best = await generateBestRoute(info.id, info.transcript, candidates, config.timeoutMs * 2, 'backfill')
                  if (best.text === '') {
                    backfillState.failed += 1
                    diag('backfill-skip', { sessionId: info.id, reason: 'empty-summary', route: `${best.route.provider}/${best.route.model}` })
                    continue
                  }
                  await persistSummary(info.id, best.text, best.route, { firstUserText: info.firstUserText, lastSeq: info.lastSeq, mirrorObsidian: wantObsidian })
                  summarized.add(info.id)
                  backfillState.done += 1
                } catch (error) {
                  backfillState.failed += 1
                  diag('backfill-error', { sessionId: info.id, message: String(error?.message ?? error) })
                } finally {
                  backfillState.remaining = Math.max(0, backfillState.total - backfillState.done)
                }
              }
            } catch (error) {
              diag('backfill-crash', { message: String(error?.message ?? error) })
            } finally {
              backfillState.running = false
              diag('backfill-finish', { scanned: backfillState.scanned, queued: backfillState.queued, done: backfillState.done, failed: backfillState.failed, skipped: backfillState.skipped, total: backfillState.total, remaining: backfillState.remaining })
            }
          })()
          return { ok: true, scanned: backfillState.scanned, note: '解压与生成在后台进行，完成后刷新列表' }
        },
      }
      new (buildRemoteService(RemoteServiceBase))(ctx, bridge)
      diag('remote-service', { namespace: 'sessionHandoff' })
      // 自证：复刻网关 collectSrcClaims 的扫描（reflect.props 里找带 typertRemote 绑定 +
      // Remote 标记的 service），确认我们的端点确实会被网关认领。
      const probeSrcClaims = (phase) => {
        try {
          const props = ctx.reflect?.props ?? {}
          let services = 0
          const claims = []
          for (const [key, definition] of Object.entries(props)) {
            if (definition?.type !== 'service') continue
            services += 1
            try {
              const receiver = ctx.get(key)
              if (receiver === null || typeof receiver !== 'object') continue
              const binding = Reflect.get(receiver, 'typertRemote')
              if (binding === null || typeof binding !== 'object' || typeof binding.namespace !== 'string') continue
              const markerProp = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(receiver), REMOTE_MARKER_KEY)?.value
              for (const m of markerProp?.methods ?? []) claims.push(`${binding.namespace}/${m.exportName ?? m.method}`)
            } catch {}
          }
          diag('src-claim-probe', { phase, services, claims })
        } catch (error) {
          diag('src-claim-probe', { phase, error: String(error?.message ?? error) })
        }
      }
      probeSrcClaims('immediate')
      const claimTimer = setTimeout(() => probeSrcClaims('delayed'), 4000)
      claimTimer.unref?.()
    } catch (error) {
      log(ctx, 'warn', 'admin page remote service unavailable', error)
    }
  }
}
