/**
 * session-handoff-summary — 管理页（浏览器侧）
 *
 * 左侧栏「会话交接」面板：摘要列表 / 会话关系图 / 诊断账本 / 设置。
 * 数据经 Typert Gateway 调宿主 sessionHandoff/* 端点；descriptor 形参 wire 名
 * 必须与宿主 Remote 方法形参名一致（见 index.js buildRemoteService）。
 */
window.__ModuleLoader__.load({
  id: '@local/session-handoff-summary',
  factory(require) {
    // ---------- 信标：各阶段上报宿主落诊断账本（宿主/浏览器日志都不可见时的远程观测） ----------
    const beacon = (stage, detail) => {
      try {
        fetch(`/session-handoff-ui/report?stage=${encodeURIComponent(stage)}&detail=${encodeURIComponent(String(detail ?? '').slice(0, 200))}`, { credentials: 'same-origin' }).catch(() => {})
      } catch {}
    }
    beacon('factory')

    const React = require('react')
    const z = require('zod')
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo } = React
    beacon('deps', `react=${!!React && typeof React.createElement === 'function'} zod=${!!z && typeof z.any === 'function'}`)

    const PKG = '@local/session-handoff-summary'
    const REMOTE_NS = 'sessionHandoff'
    const PANEL_ID = 'session-handoff'
    const L10N = 'session-handoff'

    // ---------- Remote 契约（纯数据；客户端只做宽松传输校验，语义校验在宿主） ----------
    const loose = () => z.any()
    const param = (name) => ({ name, wire: name, source: 'json', codec: { mode: 'strict', typeSymbol: 'any', create: loose } })
    const endpoint = (method, parameters) => ({
      id: `${PKG}#${REMOTE_NS}/${method}`,
      service: REMOTE_NS,
      namespace: REMOTE_NS,
      method,
      invocation: { kind: 'direct' },
      parameters,
      result: { mode: 'src-json' },
    })
    const contribution = {
      package: PKG,
      descriptors: [
        endpoint('overview', []),
        endpoint('diagnostics', [param('limit')]),
        // 'remove' 等是 RemoteNamespaceService 保留成员名，$mount 会整批拒绝。
        endpoint('drop', [param('sessionId')]),
        endpoint('saveConfig', [param('patch')]),
        endpoint('resetConfig', []),
        endpoint('summarizeNow', [param('sessionId')]),
        endpoint('backfill', [param('limit'), param('mirrorObsidian')]),
      ],
    }

    // ---------- 文案 ----------
    const zh = {
      panel: '会话交接',
      title: '会话交接摘要',
      tab_summaries: '摘要列表',
      tab_graph: '关系图',
      tab_diagnostics: '诊断',
      tab_settings: '设置',
      refresh: '刷新',
      loading: '加载中…',
      load_failed: '加载失败',
      empty: '还没有摘要。会话在最后一次回复后闲置超过 idleMs 会自动生成；插件安装前已结束的历史会话，点右上角「回填历史」。',
      backfill: '回填历史',
      backfilling: '回填中 {done}/{queued}…',
      backfill_hint: '为插件安装前已结束的历史会话批量补摘要：点一次跑完全部候选（后台串行，每条约 10~30 秒，关页面也继续）',
      backfill_remaining: '剩 ~{n}',
      entries: '条摘要',
      last_generated: '最近生成',
      never: '从未',
      open_settings_hint: '在「设置」页可调整触发阈值与镜像开关；修改保存在配置覆盖层，优先于配置文件。',
      route: '模型',
      generated_at: '生成于',
      previous: '上一条',
      none: '无',
      details: '展开正文',
      collapse: '收起',
      copy_id: '复制会话 ID',
      copied: '已复制',
      summarize_now: '立即摘要',
      remove: '删除',
      remove_confirm: '删除该会话的摘要（索引、摘要文件、vault 笔记与 Mnemon 镜像同步删除；obsidian 治理库条目保留可 kb undo）。确定？',
      active_only: '（仅本进程活跃的会话）',
      save: '保存',
      save_ok: '已保存并即时生效',
      save_failed: '保存失败',
      restore: '恢复配置文件值',
      restore_hint: '删除配置覆盖层，回到 cordis.patch.yml / 默认值',
      edited: '已修改',
      overlay_badge: '覆盖',
      diagnostics_empty: '暂无诊断记录。',
      version: '版本',
      base_dir: '数据目录',
      close: '关闭',
      ok: '完成',
      failed: '失败',
      select_node: '点击节点查看摘要',
      current_config: '当前配置',
    }
    const en = {
      panel: 'Handoff',
      title: 'Session handoff summaries',
      tab_summaries: 'Summaries',
      tab_graph: 'Graph',
      tab_diagnostics: 'Diagnostics',
      tab_settings: 'Settings',
      refresh: 'Refresh',
      loading: 'Loading…',
      load_failed: 'Failed to load',
      empty: 'No summaries yet. Idle sessions are summarized automatically; use Backfill for sessions that ended before the plugin was installed.',
      backfill: 'Backfill',
      backfilling: 'backfilling {done}/{queued}…',
      backfill_hint: 'Summarize historical sessions that ended before installation: one click runs all candidates (serial, ~10-30s each, keeps going after you close the page)',
      backfill_remaining: '~{n} left',
      entries: 'summaries',
      last_generated: 'Last generated',
      never: 'never',
      open_settings_hint: 'Adjust thresholds and mirrors in Settings; changes persist in a config overlay that wins over the config file.',
      route: 'Model',
      generated_at: 'Generated',
      previous: 'Previous',
      none: 'none',
      details: 'Expand',
      collapse: 'Collapse',
      copy_id: 'Copy session id',
      copied: 'Copied',
      summarize_now: 'Summarize now',
      remove: 'Delete',
      remove_confirm: 'Delete this summary (index, file, vault note and Mnemon mirror; obsidian governance entries remain, undoable via kb undo). Sure?',
      active_only: '(sessions active in this process)',
      save: 'Save',
      save_ok: 'Saved, applied live',
      save_failed: 'Save failed',
      restore: 'Restore file config',
      restore_hint: 'Remove the config overlay; fall back to cordis.patch.yml / defaults',
      edited: 'edited',
      overlay_badge: 'overlay',
      diagnostics_empty: 'No diagnostics yet.',
      version: 'Version',
      base_dir: 'Data dir',
      close: 'Close',
      ok: 'OK',
      failed: 'failed',
      select_node: 'Click a node to read its summary',
      current_config: 'Current config',
    }

    const CSS = `
.shs-root { --shs-gap: 14px; height: 100%; display: flex; flex-direction: column; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 13px; }
.shs-header { display: flex; align-items: center; gap: 12px; padding: 14px 18px 0 18px; }
.shs-title { font-size: 16px; font-weight: 600; }
.shs-meta { color: var(--dsw-alias-label-tertiary); font-size: 11.5px; font-family: var(--dsw-font-mono, ui-monospace, monospace); }
.shs-header-actions { margin-left: auto; display: flex; gap: 8px; }
.shs-tabs { display: flex; gap: 2px; padding: 10px 18px 0 18px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.shs-tab { appearance: none; border: none; background: none; padding: 8px 12px; font-size: 13px; color: var(--dsw-alias-label-secondary); cursor: pointer; border-bottom: 2px solid transparent; border-radius: 6px 6px 0 0; }
.shs-tab:hover { background: var(--dsw-alias-interactive-bg-hover); }
.shs-tab[data-active=true] { color: var(--dsw-alias-label-primary); font-weight: 600; border-bottom-color: var(--dsw-alias-label-primary); }
.shs-body-scroll { flex: 1; overflow: auto; padding: 14px 18px 24px 18px; }
.shs-btn { appearance: none; border: 0.5px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-radius: 6px; padding: 5px 11px; font-size: 12px; cursor: pointer; }
.shs-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.shs-btn:disabled { opacity: .5; cursor: default; }
.shs-btn-danger { color: var(--dsw-alias-state-error-primary); }
.shs-error { margin: 8px 0; padding: 8px 12px; border-radius: 8px; background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.shs-hint { color: var(--dsw-alias-label-tertiary); font-size: 12px; margin: 6px 0 14px 0; }
.shs-rows { list-style: none; margin: 0; padding: 0; }
.shs-row { padding: 12px 2px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.shs-row:last-child { border-bottom: 0; }
.shs-row-line { display: flex; align-items: center; gap: 16px; min-width: 0; }
.shs-row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.shs-row-id { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.shs-row-sub { font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 11.5px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.shs-chip { display: inline-block; padding: 1px 7px; border-radius: 99px; border: 0.5px solid var(--dsw-alias-border-l3); font-size: 11px; color: var(--dsw-alias-label-secondary); margin-right: 6px; }
.shs-chip-accent { border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-state-business-primary); }
.shs-chip-warn { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }
.shs-chip-ok { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }
.shs-chip-err { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.shs-row-actions { display: flex; gap: 6px; flex: none; }
.shs-md { margin: 8px 0 4px 0; padding: 12px 14px; background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; }
.shs-md-h { font-weight: 600; margin: 10px 0 4px 0; }
.shs-md-h:first-child { margin-top: 0; }
.shs-md-li { padding-left: 16px; position: relative; margin: 2px 0; color: var(--dsw-alias-label-secondary); }
.shs-md-li::before { content: '•'; position: absolute; left: 4px; color: var(--dsw-alias-label-tertiary); }
.shs-md-p { margin: 3px 0; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; }
.shs-diag-table { width: 100%; border-collapse: collapse; }
.shs-diag-table th { text-align: left; font-weight: 500; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); padding: 4px 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.shs-diag-table td { padding: 5px 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); font-size: 12px; vertical-align: top; }
.shs-diag-mono { font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 11px; color: var(--dsw-alias-label-secondary); word-break: break-all; }
.shs-form { max-width: 720px; }
.shs-field { display: flex; align-items: center; gap: 12px; padding: 7px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.shs-field-label { width: 220px; flex: none; display: flex; align-items: center; gap: 6px; }
.shs-field-key { font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 12px; }
.shs-field-hint { color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.shs-input { flex: 1; min-width: 0; background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l3); color: var(--dsw-alias-label-primary); border-radius: 6px; padding: 5px 9px; font-size: 12px; }
.shs-input[data-type=number] { max-width: 180px; }
.shs-input[data-invalid=true] { border-color: var(--dsw-alias-state-error-primary); }
.shs-check { width: 16px; height: 16px; accent-color: var(--dsw-alias-state-business-primary); }
.shs-form-actions { display: flex; align-items: center; gap: 10px; margin-top: 16px; }
.shs-form-msg { font-size: 12px; }
.shs-form-msg[data-kind=ok] { color: var(--dsw-alias-state-success-primary); }
.shs-form-msg[data-kind=err] { color: var(--dsw-alias-state-error-primary); }
.shs-graph-wrap { overflow: auto; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
.shs-graph-node { cursor: pointer; }
.shs-graph-node rect { fill: var(--dsw-alias-bg-base); stroke: var(--dsw-alias-border-l3); }
.shs-graph-node[data-selected=true] rect { stroke: var(--dsw-alias-state-business-primary); stroke-width: 2; }
.shs-graph-node text { fill: var(--dsw-alias-label-primary); font-size: 12px; }
.shs-graph-node tspan.shs-sub { fill: var(--dsw-alias-label-tertiary); font-size: 10.5px; }
.shs-graph-edge { stroke: var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); fill: none; stroke-width: 1.5; }
.shs-footer { display: flex; gap: 14px; padding: 8px 18px; border-top: 0.5px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-tertiary); font-size: 11px; font-family: var(--dsw-font-mono, ui-monospace, monospace); }
.shs-empty { padding: 40px 0; text-align: center; color: var(--dsw-alias-label-tertiary); }
`

    // ---------- 小组件 ----------
    function Icon(props) {
      return h('svg', {
        viewBox: '0 0 24 24', width: props.size ?? 20, height: props.size ?? 20,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('path', { d: 'M4 7h10' }),
        h('path', { d: 'M10 3.5 13.5 7 10 10.5' }),
        h('path', { d: 'M20 17H10' }),
        h('path', { d: 'M14 13.5 10.5 17 14 20.5' }),
      )
    }
    function ShsIcon() {
      return h('span', { style: { display: 'inline-flex', color: 'var(--dsw-alias-label-secondary)' } }, h(Icon, { size: 20 }))
    }

    function MarkdownLite(props) {
      const lines = String(props.text ?? '').split('\n')
      return h('div', { className: 'shs-md' }, lines.map((line, i) => {
        if (/^#{1,4}\s/.test(line)) return h('div', { key: i, className: 'shs-md-h' }, line.replace(/^#+\s*/, ''))
        if (/^\s*[-*]\s/.test(line)) return h('div', { key: i, className: 'shs-md-li' }, line.replace(/^\s*[-*]\s*/, ''))
        if (line.trim() === '') return null
        return h('div', { key: i, className: 'shs-md-p' }, line)
      }))
    }

    const short = (id, n) => (typeof id === 'string' && id.length > n ? `${id.slice(0, n)}…` : String(id ?? ''))

    // ---------- 入口注入的运行句柄 ----------
    // NS = 消费 fiber 里取到的 remote.sessionHandoff 命名空间对象。
    // 关键：Cordis 的点号服务只对「自己 inject 里声明过该点号名」的 fiber 可见；
    // 我们的 apply fiber 只 inject 了 'remote'（挂载由它触发，不能声明点号名，否则永久 park），
    // 所以 $mount 完成后必须另开一个 inject ['remote','remote.sessionHandoff'] 的消费 fiber 来读。
    let NS = null
    let TT = (key) => key
    const call = (method, ...args) => {
      if (NS === null) return Promise.resolve({ ok: false, error: { code: 'not-mounted', message: 'remote namespace not ready' } })
      let fn
      try {
        fn = NS[method]
        if (typeof fn !== 'function') {
          beacon('call-missing', `${method}: typeof=${typeof fn} keys=${Object.keys(NS).join(',')}`)
          return Promise.resolve({ ok: false, error: { code: 'method-missing', message: `sessionHandoff.${method} unavailable` } })
        }
      } catch (error) {
        beacon('call-threw', `${method}: ${String(error?.message ?? error)}`)
        return Promise.resolve({ ok: false, error: { code: 'call-threw', message: String(error?.message ?? error) } })
      }
      // 看门狗：RPC 挂起 20s 记 timeout、rejection 记 rejected——界面绝不永远停在"加载中"。
      return new Promise((resolve) => {
        let settled = false
        const finish = (r) => { if (!settled) { settled = true; resolve(r) } }
        const timer = setTimeout(() => { beacon('call-timeout', method); finish({ ok: false, error: { code: 'client-timeout', message: `${method} no response in 20s` } }) }, 20000)
        try {
          fn.call(NS, ...args).then(
            (r) => { clearTimeout(timer); finish(r) },
            (error) => { clearTimeout(timer); beacon('call-rejected', `${method}: ${String(error?.message ?? error)}`); finish({ ok: false, error: { code: 'rejected', message: String(error?.message ?? error) } }) },
          )
        } catch (error) {
          clearTimeout(timer)
          beacon('call-threw-sync', `${method}: ${String(error?.message ?? error)}`)
          finish({ ok: false, error: { code: 'threw', message: String(error?.message ?? error) } })
        }
      })
    }

    // ---------- 摘要列表 ----------
    function SummariesTab(props) {
      const { entries, activeSessions, t, reload } = props
      const [expanded, setExpanded] = useState(null)
      const [busy, setBusy] = useState(null)
      const act = async (kind, sessionId) => {
        setBusy(`${kind}:${sessionId}`)
        try {
          if (kind === 'remove') {
            if (!window.confirm(t('remove_confirm'))) return
            const r = await call('drop', sessionId)
            if (!r.ok) window.alert(`${t('failed')}: ${r.error?.message ?? 'remote error'}`)
          } else if (kind === 'summarize') {
            const r = await call('summarizeNow', sessionId)
            if (!r.ok) window.alert(`${t('failed')}: ${r.error?.message ?? 'remote error'}`)
          }
          reload()
        } finally { setBusy(null) }
      }
      if (!entries || entries.length === 0) return h('div', { className: 'shs-empty' }, t('empty'), h('div', { className: 'shs-hint' }, t('open_settings_hint')))
      return h('ul', { className: 'shs-rows' }, entries.map(entry => {
        const key = entry.sessionId
        const isOpen = expanded === key
        const active = Array.isArray(activeSessions) && activeSessions.includes(key)
        return h('li', { key, className: 'shs-row' },
          h('div', { className: 'shs-row-line' },
            h('div', { className: 'shs-row-main' },
              h('div', { className: 'shs-row-id' },
                entry.title !== '' && entry.title != null ? entry.title : short(key, 26),
              ),
              h('div', { className: 'shs-row-sub' },
                `${entry.generatedAtLocal ?? ''} · ${entry.route ? `${entry.route.provider}/${entry.route.model}` : '?'}`,
              ),
              h('div', {},
                h('span', { className: 'shs-chip' }, `${t('previous')}: ${entry.previousSessionId ? short(entry.previousSessionId, 18) : t('none')}`),
                active ? h('span', { className: 'shs-chip shs-chip-ok' }, 'active') : null,
                entry.lastSeq != null ? h('span', { className: 'shs-chip' }, `seq ${entry.lastSeq}`) : null,
              ),
            ),
            h('div', { className: 'shs-row-actions' },
              h('button', { className: 'shs-btn', onClick: () => setExpanded(isOpen ? null : key) }, isOpen ? t('collapse') : t('details')),
              active ? h('button', {
                className: 'shs-btn', disabled: busy !== null, onClick: () => act('summarize', key),
              }, busy === `summarize:${key}` ? '…' : t('summarize_now')) : null,
              h('button', {
                className: 'shs-btn shs-btn-danger', disabled: busy !== null, onClick: () => act('remove', key),
              }, t('remove')),
            ),
          ),
          isOpen ? h(MarkdownLite, { text: entry.content }) : null,
        )
      }))
    }

    // ---------- 关系图（previousSessionId 链 + 泳道布局） ----------
    function GraphTab(props) {
      const { entries, t } = props
      const [selected, setSelected] = useState(null)
      const layout = useMemo(() => {
        const items = (entries ?? []).slice().sort((a, b) => String(a.generatedAt).localeCompare(String(b.generatedAt)))
        const byId = new Map(items.map(e => [e.sessionId, e]))
        const depthOf = (e, seen) => {
          let d = 0
          let cursor = e
          const visited = new Set([cursor.sessionId])
          while (true) {
            const prev = cursor.previousSessionId ? byId.get(cursor.previousSessionId) : undefined
            if (prev === undefined || visited.has(prev.sessionId)) break
            visited.add(prev.sessionId)
            cursor = prev
            d += 1
            if (d > 64) break
          }
          return d
        }
        const lanes = []
        const nodes = items.map(e => {
          const depth = depthOf(e)
          if (!lanes[depth]) lanes[depth] = new Set()
          let lane = 0
          while (lanes[depth].has(lane)) lane += 1
          lanes[depth].add(lane)
          return { entry: e, depth, lane, x: 24 + depth * 240, y: 20 + lane * 92 }
        })
        const nodeById = new Map(nodes.map(n => [n.entry.sessionId, n]))
        const edges = []
        for (const n of nodes) {
          const prev = n.entry.previousSessionId ? nodeById.get(n.entry.previousSessionId) : undefined
          if (prev !== undefined) edges.push({ from: prev, to: n })
        }
        const width = nodes.length === 0 ? 0 : Math.max(...nodes.map(n => n.x)) + 210
        const height = nodes.length === 0 ? 0 : Math.max(...nodes.map(n => n.y)) + 100
        return { nodes, edges, width, height, nodeById }
      }, [entries])
      if (!layout.nodes || layout.nodes.length === 0) return h('div', { className: 'shs-empty' }, t('empty'))
      const W = 190
      const H = 64
      const sel = selected != null ? layout.nodeById.get(selected) : undefined
      return h('div', {},
        h('div', { className: 'shs-hint' }, t('select_node')),
        h('div', { className: 'shs-graph-wrap', style: { marginBottom: 14 } },
          h('svg', { width: layout.width, height: layout.height, style: { display: 'block' } },
            layout.edges.map((e, i) => {
              const x1 = e.from.x + W
              const y1 = e.from.y + H / 2
              const x2 = e.to.x
              const y2 = e.to.y + H / 2
              const mx = (x1 + x2) / 2
              return h('path', { key: i, className: 'shs-graph-edge', d: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}` })
            }),
            layout.nodes.map(n => h('g', {
              key: n.entry.sessionId,
              className: 'shs-graph-node',
              'data-selected': selected === n.entry.sessionId,
              transform: `translate(${n.x},${n.y})`,
              onClick: () => setSelected(selected === n.entry.sessionId ? null : n.entry.sessionId),
            },
              h('rect', { width: W, height: H, rx: 10 }),
              h('text', { x: 12, y: 25 }, (n.entry.title || short(n.entry.sessionId, 18)).slice(0, 20)),
              h('text', { x: 12, y: 46, className: 'shs-sub' }, `${(n.entry.generatedAtLocal ?? '').split(' ')[1] ?? n.entry.generatedAtLocal ?? ''}`),
            ))
          )
        ),
        sel != null ? h('div', {},
          h('div', { className: 'shs-row-id', style: { marginBottom: 4 } }, sel.entry.title || short(sel.entry.sessionId, 26)),
          h('div', { className: 'shs-row-sub', style: { marginBottom: 6 } }, `${t('generated_at')} ${sel.entry.generatedAtLocal} · ${sel.entry.route ? `${sel.entry.route.provider}/${sel.entry.route.model}` : '?'}`),
          h(MarkdownLite, { text: sel.entry.content }),
        ) : null,
      )
    }

    // ---------- 诊断 ----------
    function DiagnosticsTab(props) {
      const { t } = props
      const [rows, setRows] = useState(null)
      const [error, setError] = useState('')
      const load = useCallback(async () => {
        const r = await call('diagnostics', 300)
        if (r.ok) { setRows(r.value); setError('') } else setError(r.error?.message ?? 'remote error')
      }, [])
      useEffect(() => { void load() }, [load])
      const kindChip = (kind) => {
        if (/failed|error/.test(kind)) return 'shs-chip shs-chip-err'
        if (/skip|idle/.test(kind)) return 'shs-chip shs-chip-warn'
        if (/summarized|published|mirrored/.test(kind)) return 'shs-chip shs-chip-ok'
        return 'shs-chip'
      }
      return h('div', {},
        h('div', { style: { margin: '0 0 10px 0' } }, h('button', { className: 'shs-btn', onClick: () => void load() }, t('refresh'))),
        error !== '' ? h('div', { className: 'shs-error' }, `${t('load_failed')}: ${error}`) : null,
        rows === null ? h('div', { className: 'shs-hint' }, t('loading')) : rows.length === 0 ? h('div', { className: 'shs-empty' }, t('diagnostics_empty')) : h('table', { className: 'shs-diag-table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'time'), h('th', {}, 'kind'), h('th', {}, 'detail'))),
          h('tbody', {}, rows.map((row, i) => {
            const payload = { ...row }
            delete payload.at
            delete payload.kind
            let detail
            try { detail = JSON.stringify(payload) } catch { detail = '' }
            const time = typeof row.at === 'string' ? row.at.replace('T', ' ').slice(5, 19) : ''
            return h('tr', { key: i },
              h('td', { className: 'shs-diag-mono' }, time),
              h('td', {}, h('span', { className: kindChip(String(row.kind ?? '')) }, String(row.kind ?? ''))),
              h('td', { className: 'shs-diag-mono' }, detail.length > 320 ? `${detail.slice(0, 320)}…` : detail),
            )
          }))
        ),
      )
    }

    // ---------- 设置 ----------
    const FIELDS = [
      { key: 'idleMs', kind: 'number', hint: 'turn/end 后静置多久触发（ms）' },
      { key: 'minUserMessages', kind: 'number', hint: '至少几条真人消息才摘要' },
      { key: 'recentInject', kind: 'number', hint: '新会话注入最近几条（0=关）' },
      { key: 'maxSummaryChars', kind: 'number', hint: '注入时单条截断（字符）' },
      { key: 'injectCharBudget', kind: 'number', hint: '注入块总预算（字符）' },
      { key: 'provider', kind: 'text', hint: '固定摘要模型 provider（空=会话自身路由）' },
      { key: 'model', kind: 'text', hint: '与 provider 同时给出才生效' },
      { key: 'maxOutputTokens', kind: 'number', hint: '摘要输出 token 上限' },
      { key: 'timeoutMs', kind: 'number', hint: '摘要调用超时（ms）' },
      { key: 'summarizeOnClose', kind: 'check', hint: '会话关闭即补摘要（不等闲置阈值）' },
      { key: 'includeSubagents', kind: 'check', hint: '是否也摘要 subagent 会话' },
      { key: 'mnemonEnabled', kind: 'check', hint: 'Mnemon（Holographic）镜像' },
      { key: 'holographicStore', kind: 'text', hint: 'store.json 路径覆盖（空=自动解析）' },
      { key: 'obsidianEnabled', kind: 'check', hint: 'obsidian-wiki 镜像总开关' },
      { key: 'obsidianAutoPublish', kind: 'check', hint: '默认通过：抽取后直接发布（false=入队人审）' },
      { key: 'obsidianKbAdd', kind: 'check', hint: '写入 obsidian 治理库' },
      { key: 'obsidianVault', kind: 'text', hint: 'vault 路径' },
      { key: 'obsidianNoteDir', kind: 'text', hint: 'vault 内摘要子目录' },
      { key: 'obsidianWikiDir', kind: 'text', hint: 'obsidian-wiki 仓库目录' },
      { key: 'obsidianPython', kind: 'text', hint: 'python 可执行文件' },
      { key: 'obsidianTimeoutMs', kind: 'number', hint: 'obsidian 入库超时（ms）' },
      { key: 'zstdPath', kind: 'text', hint: 'zstd 可执行文件（历史回填用）' },
      { key: 'summariesDir', kind: 'text', hint: '摘要与索引目录（空=默认）' },
    ]
    function SettingsTab(props) {
      const { t, overview, reload } = props
      const base = overview.config ?? {}
      const overlayKeys = new Set(Object.keys(overview.overlay ?? {}))
      const [draft, setDraft] = useState(() => Object.fromEntries(FIELDS.map(f => [f.key, base[f.key] ?? ''])))
      const [msg, setMsg] = useState(null)
      useEffect(() => {
        setDraft(Object.fromEntries(FIELDS.map(f => [f.key, base[f.key] ?? ''])))
        setMsg(null)
      }, [overview])
      const changed = () => {
        const patch = {}
        for (const f of FIELDS) {
          const want = draft[f.key]
          const cur = base[f.key]
          if (f.kind === 'number') {
            const num = want === '' || want == null ? NaN : Number(want)
            if (Number.isNaN(num)) continue
            if (num !== cur) patch[f.key] = num
          } else if (f.kind === 'check') {
            const b = want === true || want === 'true'
            if (b !== cur) patch[f.key] = b
          } else {
            const s = want == null ? '' : String(want)
            const c = cur == null ? '' : String(cur)
            if (s !== c) patch[f.key] = s
          }
        }
        return patch
      }
      const save = async () => {
        setMsg(null)
        const r = await call('saveConfig', changed())
        if (r.ok) { setMsg({ kind: 'ok', text: t('save_ok') }); reload() }
        else {
          const reason = (r.error?.message ?? (r.error == null ? '' : String(JSON.stringify(r.error) === '{}' ? r.error : JSON.stringify(r.error)))) || 'remote error'
          setMsg({ kind: 'err', text: `${t('save_failed')}: ${reason}` })
        }
      }
      const restore = async () => {
        setMsg(null)
        const r = await call('resetConfig')
        if (r.ok) { setMsg({ kind: 'ok', text: t('save_ok') }); reload() }
        else setMsg({ kind: 'err', text: `${t('save_failed')}: ${r.error?.message ?? 'remote error'}` })
      }
      return h('div', { className: 'shs-form' },
        h('div', { className: 'shs-hint' }, t('open_settings_hint')),
        FIELDS.map(f => {
          const edited = overlayKeys.has(f.key)
          const numInvalid = f.kind === 'number' && draft[f.key] !== '' && draft[f.key] != null && Number.isNaN(Number(draft[f.key]))
          return h('div', { key: f.key, className: 'shs-field' },
            h('div', { className: 'shs-field-label' },
              h('span', { className: 'shs-field-key' }, f.key),
              edited ? h('span', { className: 'shs-chip shs-chip-accent' }, t('overlay_badge')) : null,
            ),
            f.kind === 'check'
              ? h('input', { className: 'shs-check', type: 'checkbox', checked: draft[f.key] === true || draft[f.key] === 'true', onChange: e => setDraft(d => ({ ...d, [f.key]: e.target.checked })) })
              : h('input', {
                className: 'shs-input', 'data-invalid': numInvalid, type: f.kind === 'number' ? 'number' : 'text',
                value: draft[f.key] ?? '', onChange: e => setDraft(d => ({ ...d, [f.key]: e.target.value })),
              }),
            h('span', { className: 'shs-field-hint' }, f.hint),
          )
        }),
        h('div', { className: 'shs-form-actions' },
          h('button', { className: 'shs-btn', onClick: () => void save() }, t('save')),
          h('button', { className: 'shs-btn shs-btn-danger', onClick: () => window.confirm(t('restore_hint')) ? void restore() : undefined }, t('restore')),
          msg != null ? h('span', { className: 'shs-form-msg', 'data-kind': msg.kind }, msg.text) : null,
        ),
      )
    }

    // ---------- 页面 ----------
    function ShsPage(props) {
      const { t, mountError } = props
      const [tab, setTab] = useState('summaries')
      const [overview, setOverview] = useState(null)
      const [error, setError] = useState(mountError ?? '')
      const [loading, setLoading] = useState(true)
      const reload = useCallback(async () => {
        const r = await call('overview')
        beacon('overview', r.ok ? `ok entries=${(r.value?.entries ?? []).length}` : `fail ${r.error?.code ?? ''} ${r.error?.message ?? ''}`)
        if (r.ok) { setOverview(r.value); setError('') } else setError(r.error?.message ?? 'remote error')
        setLoading(false)
      }, [])
      useEffect(() => { beacon('page-rendered'); void reload() }, [reload])
      useEffect(() => {
        const onFocus = () => { void reload() }
        window.addEventListener('focus', onFocus)
        return () => window.removeEventListener('focus', onFocus)
      }, [reload])
      const entries = overview?.entries ?? []
      const backfill = overview?.backfill ?? null
      const tabs = [['summaries', t('tab_summaries')], ['graph', t('tab_graph')], ['diagnostics', t('tab_diagnostics')], ['settings', t('tab_settings')]]
      // 候选总数减已完成/失败 = 还剩多少没补；点一次即跑完全部（limit=0，后台串行，关页面也继续）。
      const remaining = backfill?.remaining ?? 0
      const remainLabel = remaining > 0 ? ` · ${t('backfill_remaining').replace('{n}', remaining)}` : ''
      const startBackfill = () => { void (async () => { await call('backfill', 0, false); void reload() })() }
      // 回填进行中：每 5s 自动刷新进度。
      useEffect(() => {
        if (backfill?.running !== true) return undefined
        const timer = setInterval(() => { void reload() }, 5000)
        return () => clearInterval(timer)
      }, [backfill?.running, reload])
      // 数据到达后的第二次 render 探针：行数/可见性，用来区分"没渲染"与"渲染了但不可见"。
      useEffect(() => {
        if (overview == null) return undefined
        try {
          const tabEl = document.querySelector('.shs-tab')
          beacon('dom-probe', [
            `rows=${document.querySelectorAll('.shs-row').length}`,
            `tabs=${document.querySelectorAll('.shs-tab').length}`,
            `tabMounted=${!!tabEl}`,
            `visible=${tabEl ? tabEl.offsetParent !== null : 'n/a'}`,
            `h=${document.querySelector('.shs-root')?.clientHeight ?? -1}`,
          ].join(' '))
        } catch {}
      }, [overview])
      // React 渲染异常会被宿主错误边界吞成空白，这里自己兜一层并信标上报，避免再出现"静默空面板"。
      try {
        return h('div', { className: 'shs-root' },
        h('style', null, CSS),
        h('div', { className: 'shs-header' },
          h('span', { className: 'shs-title' }, t('title')),
          overview != null ? h('span', { className: 'shs-meta' }, `${entries.length} ${t('entries')} · ${t('last_generated')} ${entries[0]?.generatedAtLocal ?? t('never')}`) : null,
          h('div', { className: 'shs-header-actions' },
            backfill?.running === true
              ? h('span', { className: 'shs-meta' }, t('backfilling').replace('{done}', backfill.done).replace('{queued}', backfill.queued) + remainLabel)
              : h('button', { className: 'shs-btn', disabled: loading, onClick: startBackfill, title: t('backfill_hint') }, t('backfill') + remainLabel),
            h('button', { className: 'shs-btn', disabled: loading, onClick: () => { setLoading(true); void reload() } }, t('refresh')),
          ),
        ),
        h('div', { className: 'shs-tabs' }, tabs.map(([id, label]) =>
          h('button', { key: id, className: 'shs-tab', 'data-active': tab === id, onClick: () => setTab(id) }, label))),
        h('div', { className: 'shs-body-scroll' },
          error !== '' ? h('div', { className: 'shs-error' }, `${t('load_failed')}: ${error}`) : null,
          loading && overview == null ? h('div', { className: 'shs-hint' }, t('loading')) : null,
          overview != null && tab === 'summaries' ? h(SummariesTab, { entries, activeSessions: overview.activeSessions, t, reload }) : null,
          overview != null && tab === 'graph' ? h(GraphTab, { entries, t }) : null,
          tab === 'diagnostics' ? h(DiagnosticsTab, { t }) : null,
          overview != null && tab === 'settings' ? h(SettingsTab, { t, overview, reload }) : null,
        ),
        overview != null ? h('div', { className: 'shs-footer' },
          h('span', {}, `${t('version')} ${overview.version ?? '?'}`),
          h('span', { title: overview.baseDir }, overview.baseDir),
        ) : null,
        )
      } catch (renderError) {
        beacon('render-threw', `${String(renderError?.message ?? renderError)} tab=${tab} ov=${overview == null ? 'null' : 'set'} entries=${entries.length}`)
        return h('div', { className: 'shs-root' },
          h('style', null, CSS),
          h('div', { className: 'shs-error' }, `render error: ${String(renderError?.message ?? renderError)}`),
        )
      }
    }

    // ---------- 客户端插件入口 ----------
    return {
      inject: ['slots', 'locale', 'remote'],
      async apply(ctx) {
        beacon('apply')
        const t = ctx.locale.bind(L10N)
        ctx.effect(() => ctx.locale.register(L10N, { zh, en }), 'session-handoff page dictionaries')
        const disposers = []
        let mountError = ''
        let unmount = null
        try {
          unmount = await ctx.remote.$mount(contribution)
          beacon('mounted')
        } catch (error) {
          mountError = String(error?.message ?? error)
          beacon('mount-failed', mountError)
        }
        // ★ 消费 fiber：Cordis 只为「自己 inject 里声明过的名字」填充 committed，
        //   兄弟 fiber provide 的点号服务 remote.sessionHandoff 对未声明者不可见。
        //   本 fiber 只负责触发挂载，故点号名必须放在这个挂载之后创建的子 fiber 上。
        if (mountError === '') {
          const nsName = `remote.${REMOTE_NS}`
          try {
            const fiber = ctx.inject(['remote', nsName], function sessionHandoffConsumer(c) {
              NS = c.remote[REMOTE_NS]   // 块体，返回 undefined，避免被当作 disposer
            })
            await fiber
            if (fiber && typeof fiber.dispose === 'function') disposers.push(() => fiber.dispose())
            beacon('ns-ready', NS === null ? 'null' : `methods=${Object.keys(NS).join(',')}`)
          } catch (error) {
            beacon('ns-fiber-failed', String(error?.message ?? error))
          }
          if (NS === null) {
            // 逃生门：ctx.reflect.get 注释原文 "Read a service from the store without the inject requirement"。
            try {
              const ns = ctx.reflect.get(nsName, true)
              NS = ns === undefined ? null : ns
              beacon('ns-reflect', NS === null ? 'miss' : `methods=${Object.keys(NS).join(',')}`)
            } catch (error) {
              beacon('ns-reflect-failed', String(error?.message ?? error))
            }
          }
        }
        try {
          disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
            name: 'main',
            key: PANEL_ID,
            locale: L10N,
            inject: () => ({ remote: ctx.remote, t: key => t(key), mountError }),
          }, ShsPage)))
          disposers.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 46,
            locale: L10N,
            label: () => t('panel'),
          }, ShsIcon)))
          beacon('registered', `mountError=${mountError || 'none'}`)
        } catch (error) {
          beacon('register-failed', String(error?.message ?? error))
        }
        return async () => {
          for (const off of disposers.reverse()) { try { off() } catch {} }
          if (unmount !== null) { try { await unmount() } catch {} }
        }
      },
    }
  },
})
