// 用真协议包校验 index.js 手写的 Remote 原型标记格式（不依赖 cordis ctx）。
import fs from 'node:fs'
const PKG = '/vol1/@apphome/fn-deepseek-harness/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-typert-protocol/lib/index.js'
const typert = await import(PKG)
const { remoteMethods, TypertRemoteService } = typert
const KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods'

// 复刻 index.js buildRemoteService 的类与标记（super 跳过：仅测原型标记）
class Fake extends TypertRemoteService {
  constructor() { this.x = 1 }
  async remoteOverview() { return [] }
  async remoteDiagnostics(limit) { return limit }
  async remoteRemove(sessionId) { return sessionId }
  async remoteSaveConfig(patch) { return patch }
  async remoteResetConfig() { return true }
  async remoteSummarizeNow(sessionId) { return sessionId }
  async remoteBackfillHistory(limit, mirrorObsidian) { return [limit, mirrorObsidian] }
}
const marker = (method, exportName) => Object.freeze({
  method,
  ...(exportName === undefined || exportName === method ? {} : { exportName }),
  invocation: Object.freeze({ kind: 'direct' }),
})
Object.defineProperty(Fake.prototype, KEY, {
  configurable: true,
  value: Object.freeze({ version: 1, methods: Object.freeze([
    marker('remoteOverview', 'overview'),
    marker('remoteDiagnostics', 'diagnostics'),
    marker('remoteRemove', 'drop'),
    marker('remoteSaveConfig', 'saveConfig'),
    marker('remoteResetConfig', 'resetConfig'),
    marker('remoteSummarizeNow', 'summarizeNow'), marker('remoteBackfillHistory', 'backfill'),
  ]) }),
})
const instance = Object.create(Fake.prototype)
const methods = remoteMethods(instance)
console.log('remoteMethods ok:', methods.length === 7, JSON.stringify(methods.map(m => [m.method, m.exportName, m.invocation.kind])))
for (const m of ['remoteOverview', 'remoteDiagnostics', 'remoteRemove', 'remoteSaveConfig', 'remoteResetConfig', 'remoteSummarizeNow', 'remoteBackfillHistory']) {
  const src = Function.prototype.toString.call(Fake.prototype[m])
  const open = src.indexOf('(')
  const close = src.indexOf(')', open)
  const body = src.slice(open + 1, close).trim()
  const parts = body === '' ? [] : body.split(',').map(p => p.trim())
  const bad = parts.some(p => !/^[$A-Z_a-z][$\w]*$/.test(p)) || new Set(parts).size !== parts.length
  console.log(m, 'params=', JSON.stringify(parts), bad ? 'BAD' : 'ok')
}
const idx = fs.readFileSync('/vol1/@appshare/fn-deepseek-harness/session-handoff-summary/index.js', 'utf8')
console.log('index.js marker key present:', idx.includes(KEY))
console.log('index.js marker count:', (idx.match(/marker\('remote/g) ?? []).length)
console.log('index.js super serviceKey:', idx.includes("super(ctx, 'sessionHandoff')"))
