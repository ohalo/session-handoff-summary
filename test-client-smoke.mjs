// 浏览器侧 client.js 冒烟 + 渲染回归。
// 两个目的：
//  1) $mount → 消费 fiber 拿到 remote.sessionHandoff（Cordis 点号服务只对本 fiber inject 里
//     声明过的名字可见；未声明会抛 cannot get property "remote.sessionHandoff" without inject）。
//  2) 真渲染 ShsPage：走完 overview 到达后的第二次 render，捕获"裸标识符 ReferenceError 被宿主
//     错误边界吞成空白面板"这类 bug（2026-12-05 就是这样：h(SummariesTab,{...,remote,...}) 的
//     remote 从未定义）。
import fs from 'node:fs'
globalThis.window = {}
const CLIENT = process.env.SHHS_CLIENT || '/vol1/@appshare/fn-deepseek-harness/session-handoff-summary/client.js'
const METHODS = ['overview', 'diagnostics', 'drop', 'saveConfig', 'resetConfig', 'summarizeNow', 'backfill']
const requireMap = {}
const PLAIN_REACT = { createElement: (...a) => ({ type: a[0], props: a[1], children: a.slice(2) }), useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (f) => f, useMemo: (f) => f(), Fragment: 'Fragment' }
requireMap.react = PLAIN_REACT
try { requireMap.zod = (await import('/vol1/@apphome/fn-deepseek-harness/profiles/web/node_modules/zod/index.js')).default ?? await import('zod') } catch { try { requireMap.zod = await import('zod') } catch { console.log('WARN: zod import failed') } }
const req = (spec) => {
  const hit = requireMap[spec]
  if (hit !== undefined) return hit.default ?? hit
  throw new Error('not seeded: ' + spec)
}
const code = fs.readFileSync(CLIENT, 'utf8')
const loadOnce = () => {
  let def = null
  globalThis.window.__ModuleLoader__ = { load: (d) => { def = d } }
  new Function('window', 'require', code)(globalThis.window, req)
  return def
}
const first = loadOnce()
console.log('factory registered id:', first?.id)
console.log('surface.inject:', JSON.stringify(first.factory(req).inject))

// ---------- 极简 React：支持 hooks + 递归渲染函数组件 + setState 驱动重渲染 ----------
function makeReact() {
  let inst = null
  const bucket = () => {
    inst.bucketIdx ??= new Map()
    const key = inst.path.join('>')
    if (!inst.bucketIdx.has(key)) inst.bucketIdx.set(key, { idx: 0, hooks: {}, effects: {} })
    return inst.bucketIdx.get(key)
  }
  const depsChanged = (prev, deps) => !prev
    || !Array.isArray(deps)
    || deps.length !== prev.deps.length
    || deps.some((d, k) => d !== prev.deps[k])
  const stub = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      const node = { type, props: props ?? {}, children: children.flat(4) }
      if (typeof type === 'function' && inst) {
        const b = bucket()
        const seq = (b.seq = (b.seq ?? 0) + 1)
        inst.path.push(`${type.name ?? 'anon'}#${seq}`)
        try { node.rendered = type(node.props) } finally { inst.path.pop() }
      }
      return node
    },
    useState(init) {
      const b = bucket()
      const i = b.idx++
      if (!(i in b.hooks)) b.hooks[i] = typeof init === 'function' ? init() : init
      return [b.hooks[i], (v) => {
        const next = typeof v === 'function' ? v(b.hooks[i]) : v
        if (next === b.hooks[i]) return
        b.hooks[i] = next
        inst.dirty = true
        inst.changedSinceFlush = true
      }]
    },
    useEffect(fn, deps) {
      const b = bucket()
      const i = b.idx++
      const prev = b.effects[i]
      if (depsChanged(prev, deps)) inst.pending.push({ b, i, fn, deps, prevCleanup: prev?.cleanup })
    },
    useCallback(fn, deps) {
      const b = bucket()
      const i = b.idx++
      const prev = b.hooks[i]
      if (!prev || depsChanged(prev, deps)) b.hooks[i] = { fn, deps }
      return b.hooks[i].fn
    },
    useMemo(fn, deps) {
      const b = bucket()
      const i = b.idx++
      const prev = b.hooks[i]
      if (!prev || depsChanged(prev, deps)) b.hooks[i] = { value: fn(), deps }
      return b.hooks[i].value
    },
  }
  const flushEffects = () => {
    const pending = inst.pending.splice(0)
    for (const e of pending) {
      if (typeof e.prevCleanup === 'function') { try { e.prevCleanup() } catch {} }
      const cleanup = e.fn()
      e.b.effects[e.i] = { deps: e.deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
    }
  }
  const render = async (Comp, props, rounds = 6) => {
    inst = { path: [], bucketIdx: new Map(), pending: [], dirty: false, changedSinceFlush: false }
    let tree = null
    for (let round = 0; round < rounds; round++) {
      for (let pass = 0; pass < 12; pass++) {
        for (const b of inst.bucketIdx.values()) b.idx = 0
        inst.dirty = false
        tree = Comp(props)
        flushEffects()
        if (!inst.dirty) break
      }
      await new Promise(r => setImmediate(r))
      await new Promise(r => setImmediate(r))
      if (!inst.changedSinceFlush) break
      inst.changedSinceFlush = false
    }
    // 卸载：跑所有 effect cleanup，避免定时器把测试进程吊住
    for (const b of inst.bucketIdx.values()) {
      for (const e of Object.values(b.effects)) { if (typeof e.cleanup === 'function') { try { e.cleanup() } catch {} } }
    }
    return tree
  }
  return { stub, render }
}

// ---------- mock 宿主环境 ----------
const makeFetch = (beacons) => async (url) => {
  const m = /[?&]stage=([^&]*)/.exec(String(url))
  if (m) beacons.push(decodeURIComponent(m[1]))
  return { ok: true, status: 200 }
}
const makeNamespace = (calls, overviewValue) => {
  const ns = { namespace: 'sessionHandoff' }
  for (const m of METHODS) {
    Object.defineProperty(ns, m, {
      enumerable: true, configurable: true,
      get() {
        return async (...args) => {
          calls.push([m, args])
          if (m === 'overview') return { ok: true, value: overviewValue }
          if (m === 'diagnostics') return { ok: true, value: [] }
          return { ok: true, value: { [m]: true } }
        }
      },
    })
  }
  return ns
}
const makeCtx = ({ ns, withInject = true, withReflect = true, registered, mounted }) => {
  const ctx = {
    locale: {
      bind: (nsName) => (key) => `${nsName}.${key}`,
      register: () => () => {},
      subscribe: () => () => {},
    },
    // 顶层 remote 只给 $mount：真实 Cordis 在这里读点号属性会抛
    remote: { $mount: async (c) => { mounted.push(c); return async () => {} }, $on: () => () => {} },
    slots: {
      inject: (slot, fn) => { const reg = fn(); registered.push({ slot, reg }); return () => {} },
      register: (options, component) => ({ options, component }),
    },
    effect: (fn) => fn(),
  }
  if (withInject) ctx.inject = (deps, cb) => {
    ctx.__consumerDeps = deps
    const ret = cb({ remote: new Proxy({}, { get: (t, p) => (p === 'sessionHandoff' ? ns : undefined) }) })
    if (typeof ret === 'function') throw new Error('消费回调不得返回函数')
    return Object.assign(Promise.resolve(), { dispose: async () => { ctx.__consumerDisposed = true } })
  }
  if (withReflect) ctx.reflect = { get: (name, strict) => (name === 'remote.sessionHandoff' && strict === true ? ns : undefined) }
  return ctx
}
const overviewValue = {
  entries: [1, 2, 3].map((i) => ({
    sessionId: `session-${i}`, title: `摘要 ${i}`, generatedAt: `2026-12-0${i}T10:00:00Z`,
    generatedAtLocal: `2026-12-0${i} 18:0${i}`, previousSessionId: i > 1 ? `session-${i - 1}` : null,
    route: { provider: 'ollama', model: 'qwen3:8b' }, lastSeq: 10 + i,
  })),
  activeSessions: ['session-3'], backfill: { running: false, done: 13, queued: 20, total: 137, remaining: 124 },
  version: '1.3.1', baseDir: '/vol1/@apphome/fn-deepseek-harness/session-handoff',
}
// 由渲染树构造的假 DOM，够页面里的 dom-probe 用
const fakeDom = (countOf, firstOf) => ({
  querySelectorAll: (sel) => Array.from({ length: countOf(sel) }, () => ({ offsetParent: {} })),
  querySelector: (sel) => (countOf(sel) > 0 ? { offsetParent: {}, clientHeight: sel === '.shs-root' ? 480 : 28 } : null),
})
const countClass = (node, cls) => {
  if (!node || typeof node !== 'object') return 0
  let n = 0
  const props = node.props ?? {}
  if (typeof props.className === 'string' && props.className.split(' ').includes(cls)) n++
  const target = node.rendered ?? node
  if (target !== node) n += countClass(target, cls)
  for (const c of (node.children ?? [])) n += countClass(c, cls)
  return n
}

globalThis.window.addEventListener = () => {}
globalThis.window.removeEventListener = () => {}
globalThis.window.confirm = () => true
globalThis.window.alert = () => {}

// ---------- 场景 1/2/3：消费 fiber 主路径、reflect 回退、双缺必须显式失败 ----------
async function bootScenario(label, { withInject, withReflect }) {
  requireMap.react = { createElement: (...a) => ({ type: a[0], props: a[1], children: a.slice(2) }), useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (f) => f, useMemo: (f) => f(), Fragment: 'Fragment' }
  const beacons = []
  globalThis.fetch = makeFetch(beacons)
  const calls = []
  const ns = makeNamespace(calls, overviewValue)
  const registered = []
  const mounted = []
  const ctx = makeCtx({ ns, withInject, withReflect, registered, mounted })
  const surface = loadOnce().factory(req)
  const dispose = await surface.apply(ctx)
  const ok = beacons.includes('ns-ready') || beacons.includes('ns-reflect')
  console.log(`\n[${label}] beacons=${beacons.join(',')}`)
  if (!ok) throw new Error(`${label}: 未拿到 remote.sessionHandoff`)
  if (withInject) {
    if (!beacons.includes('ns-ready')) throw new Error(`${label}: 应走消费 fiber`)
    if (JSON.stringify(ctx.__consumerDeps) !== JSON.stringify(['remote', 'remote.sessionHandoff'])) throw new Error(`${label}: 消费 fiber inject 应为 ['remote','remote.sessionHandoff']，实为 ${JSON.stringify(ctx.__consumerDeps)}`)
  } else if (!beacons.includes('ns-reflect')) throw new Error(`${label}: 应回退 ctx.reflect.get`)
  await dispose()
  if (withInject && !ctx.__consumerDisposed) console.log(`note: ${label} 消费 fiber 未随 apply dispose`)
  return { beacons, calls }
}

await bootScenario('消费 fiber', { withInject: true, withReflect: true })
await bootScenario('reflect 回退', { withInject: false, withReflect: true })
try {
  await bootScenario('双缺', { withInject: false, withReflect: false })
  throw new Error('双缺场景应按预期失败')
} catch (error) {
  if (error.message === '双缺场景应按预期失败') throw error
  console.log(`\n[双缺] 按预期失败: ${String(error.message).slice(0, 70)}`)
}

// ---------- 场景 4：真渲染 ShsPage（回归"空面板"） ----------
{
  const react = makeReact()
  requireMap.react = react.stub
  const beacons = []
  globalThis.fetch = makeFetch(beacons)
  const calls = []
  const ns = makeNamespace(calls, overviewValue)
  const registered = []
  const mounted = []
  const ctx = makeCtx({ ns, registered, mounted })
  const surface = loadOnce().factory(req)
  const dispose = await surface.apply(ctx)

  const mainReg = registered.find(r => r.slot === 'main')?.reg
  const Page = mainReg?.component
  if (typeof Page !== 'function') throw new Error('main slot 未提供组件')
  const injectProps = typeof mainReg.options?.inject === 'function' ? mainReg.options.inject() : {}
  // 注意顺序：slot inject 里的 t 是 locale.bind 产物（会加命名空间前缀），测试要裸 key
  const props = { ...injectProps, t: (k) => String(k) }

  const ENTRY_COUNT = overviewValue.entries.length
  globalThis.document = fakeDom(
    (cls) => (cls === '.shs-row' ? renderedRows : cls === '.shs-tab' ? 4 : cls === '.shs-root' ? 1 : 0),
  )
  let renderedRows = 0
  const tree = await react.render(Page, props)
  renderedRows = countClass(tree, 'shs-row')
  const renderedTree = tree?.rendered ?? tree

  console.log(`\n[渲染] beacons=${beacons.join(',')}`)
  console.log(`[渲染] overview RPC 调用次数=${calls.filter(c => c[0] === 'overview').length}`)
  if (beacons.includes('render-threw')) throw new Error('渲染抛异常（被自报兜住），必须修')
  if (!beacons.includes('overview')) throw new Error('未触发 overview 调用')
  if (!calls.some(c => c[0] === 'overview')) throw new Error('命名空间未收到 overview 调用')
  if (countClass(tree, 'shs-tab') !== 4) throw new Error(`标签按钮应 4 个，实为 ${countClass(tree, 'shs-tab')}`)
  const probe = beacons.includes('dom-probe')
  if (!probe) throw new Error('dom-probe 信标缺失（数据到达后的第二次渲染没跑到）')
  if (renderedRows !== ENTRY_COUNT) throw new Error(`摘要行应 ${ENTRY_COUNT} 行，实为 ${renderedRows}`)
  // 「回填历史」按钮：必须存在、必须显示剩余候选、点击必须请求"跑完全部"(limit=0)
  const findButton = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    const kids = node.children ?? (node.props?.children != null ? [node.props.children] : [])
    if (node.type === 'button' && kids.some(k => pred(String(k)))) return node
    const hitRendered = findButton(node.rendered, pred)
    if (hitRendered) return hitRendered
    for (const c of kids) { const hit = findButton(c, pred); if (hit) return hit }
    return null
  }
  const btn = findButton(tree, (label) => label.startsWith('backfill') && !label.startsWith('backfill_'))
  if (!btn) throw new Error('「回填历史」按钮缺失')
  const btnLabel = String((btn.children ?? [])[0] ?? '')
  if (!btnLabel.includes('backfill_remaining')) throw new Error(`按钮未显示剩余候选数，实为 "${btnLabel}"`)
  btn.props.onClick?.()
  for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r))
  const bf = calls.find(c => c[0] === 'backfill')
  if (!bf) throw new Error('点击「回填历史」没有调用 backfill 端点')
  if (bf[1][0] !== 0) throw new Error(`回填应请求跑完全部（limit=0），实为 ${JSON.stringify(bf[1])}`)
  if (bf[1][1] !== false) throw new Error('回填默认不应做 obsidian 镜像（7B 抽取太慢）')
  await dispose()
  console.log(`[渲染] 摘要行=${renderedRows} 标签=4 回填按钮="${btnLabel}" → limit=${bf[1][0]}`)
}

console.log('\nSMOKE OK')
