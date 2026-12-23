import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

/** Evaluate the browser bundle against a tiny React shape and capture its registration. */
function loadClient() {
  let captured = null
  let preloaded
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props === null || props === undefined ? {} : props, children }
    },
    useState(initial) {
      return [preloaded !== undefined ? preloaded : initial, () => {}]
    },
    useEffect() {},
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(definition) { captured = definition } } },
    fetch: async () => { throw new Error('unexpected live fetch in component unit test') },
    setInterval, clearInterval, setTimeout, clearTimeout, encodeURIComponent,
    console: { log() {}, error() {} },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const required = []
  const mod = captured.factory((name) => {
    required.push(name)
    if (name === 'react') return React
    throw new Error('unexpected module ' + name)
  })
  return {
    definition: captured,
    mod,
    required,
    setPreloaded(value) { preloaded = value },
  }
}

/** Render our plain element tree to a single string for text assertions. */
function textOf(node, depth = 0) {
  if (depth > 100 || node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(child => textOf(child, depth + 1)).join('')
  if (typeof node === 'object') {
    if (node.type === 'style') return ''
    if (typeof node.type === 'function') return textOf(node.type(node.props || {}), depth + 1)
    return (node.children || []).map(child => textOf(child, depth + 1)).join('')
  }
  return ''
}

/** 1.17.3-1.17.5: the dock itself must carry the 12px stylesheet and inline declarations
 * on the actual text span (not rely on RollupView mounting STYLE). */
function assertDockInline(node, expectedText) {
  assert.equal(node.type, 'span')
  assert.equal(node.props.className, 'sur-dock')
  assert.equal(node.props['data-composer-stat'], 'subagent-usage-rollup-dock')
  const styleNode = (node.children || []).find(child => child && child.type === 'style')
  assert.ok(styleNode, 'RollupDock must mount its own <style> child')
  const css = styleNode.children[0]
  assert.ok(css.includes('.sur-dock{') && css.includes('.sur-dock .sur-dockText{') && css.includes('font-size:12px'), 'dock style child must contain the 12px rules')
  const visualChildren = (node.children || []).filter(child => child && child.type !== 'style')
  assert.equal(visualChildren.length, 1, 'dock has exactly one visible text child (plus embedded style)')
  const textNode = visualChildren[0]
  assert.equal(textNode.type, 'span')
  assert.equal(textNode.props.className, 'sur-dockText')
  assert.deepEqual(textNode.children, [expectedText])
  for (const style of [node.props.style, textNode.props.style]) {
    assert.ok(style && typeof style === 'object', 'inline dock style object required')
    assert.equal(style.fontSize, '12px', '12px must be inline on the dock and on the real text span')
    assert.equal(style.lineHeight, '16px', '16px line-height keeps 12px text unclipped and compact')
    assert.equal(style.fontWeight, 400, 'dock text must stay regular weight')
    assert.equal(style.fontStyle, 'normal')
    assert.equal(style.fontFamily, 'inherit')
    assert.equal(style.background, 'transparent')
  }
  assert.equal(textNode.props.style.color, 'inherit')
  assert.equal(node.props.style.color, 'var(--dsw-alias-label-tertiary)')
  assert.equal(node.props.style.padding, '1px 8px')
  assert.equal(node.props.style.border, 'none')
  assert.equal(textNode.props.style.padding, 0)
  assert.equal(textNode.props.style.margin, 0)
  assert.equal(textNode.props.style.whiteSpace, 'nowrap')
  return textNode
}

function findNode(node, predicate, depth = 0) {
  if (depth > 100 || node === null || node === undefined || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findNode(child, predicate, depth + 1)
      if (hit) return hit
    }
    return null
  }
  if (predicate(node)) return node
  if (typeof node.type === 'function') return findNode(node.type(node.props || {}), predicate, depth + 1)
  for (const child of node.children || []) {
    const hit = findNode(child, predicate, depth + 1)
    if (hit) return hit
  }
  return null
}

const usage = (input, cacheRead, cacheWrite, output) => ({
  inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output,
  totalTokens: input + cacheRead + cacheWrite + output,
})

function sampleData() {
  return {
    ok: true, schemaVersion: 1, generatedAt: 1, rootId: 'root', currentId: 'b-delegate',
    rootTruncated: false, incomplete: true,
    nodes: [
      { id: 'root', parentId: null, depth: 0, role: 'main', usage: usage(1000, 200, 50, 300), activity: 'inactive', hasChildren: true },
      { id: 'a', parentId: 'root', depth: 1, role: 'subagent', name: 'agent-a', label: 'delegate A', mode: 'continuable', usage: usage(500, 100, 0, 40), activity: 'inactive', hasChildren: true },
      { id: 'bad', parentId: 'a', depth: 2, role: 'subagent', label: 'broken branch', mode: 'continuable', usage: null, activity: 'unknown', hasChildren: false, error: 'SESSION_QUERY_CORRUPT_SESSION' },
      { id: 'b-delegate', parentId: 'root', depth: 1, role: 'subagent', label: 'delegate B', mode: 'one-shot', usage: usage(200, 20, 0, 10), activity: 'inactive', hasChildren: false },
      { id: 'ext-1', parentId: 'root', depth: 1, role: 'subagent', name: 'remote', mode: 'external', usage: null, activity: 'external', hasChildren: false, external: true },
    ],
    totals: { main: usage(1000, 200, 50, 300), subagents: usage(700, 120, 0, 50), all: usage(1700, 320, 50, 350) },
    counts: { main: 1, subagents: 2, external: 1, unreadable: 1 },
    diagnostics: [
      { id: 'bad', parentId: 'a', depth: 2, reason: 'unreadable-session', code: 'SESSION_QUERY_CORRUPT_SESSION' },
    ],
  }
}

function mainOnlyData() {
  const u = usage(1000, 200, 50, 300)
  return {
    ok: true, schemaVersion: 1, generatedAt: 1, rootId: 'root', currentId: 'root',
    rootTruncated: false, incomplete: false,
    nodes: [{ id: 'root', parentId: null, depth: 0, role: 'main', usage: u, activity: 'inactive', hasChildren: false }],
    totals: { main: u, subagents: usage(0, 0, 0, 0), all: u },
    counts: { main: 1, subagents: 0, external: 0, unreadable: 0 },
    diagnostics: [],
  }
}

test('bundle registers the expected module id and only requires react', () => {
  const { definition, required } = loadClient()
  const manifest = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'))
  assert.equal(definition.id, manifest.name)
  assert.equal(definition.id, 'dsh-native-shot')
  assert.ok(required.length >= 1 && required.every((name) => name === 'react'), 'only react may be required')
  assert.deepEqual(required, ['react', 'react'])
})

test('apply registers the rollup view/dock with locale dictionaries alongside the dock controls', () => {
  const { mod } = loadClient()
  assert.deepEqual(Array.from(mod.inject), ['slots', 'locale'])
  const dictionaries = []
  const registrations = []
  const injections = []
  const effectLabels = []
  const disposed = []
  const ctx = {
    effect(fn, label) {
      effectLabels.push(label)
      const cleanup = fn()
      if (typeof cleanup === 'function') disposed.push(cleanup)
      return cleanup
    },
    locale: {
      register(ns, dicts) { dictionaries.push({ ns, dicts }); return () => {} },
      bind(ns) {
        return (key) => {
          const entry = dictionaries.find(item => item.ns === ns)
          return entry ? (entry.dicts.zh[key] ?? key) : key
        }
      },
    },
    slots: {
      inject(name, callback) { injections.push(name); const cleanup = callback(); return cleanup },
      register(opts, component) { registrations.push({ opts, component }); return () => {} },
    },
  }
  mod.apply(ctx)

  assert.deepEqual(dictionaries.map(item => item.ns), ['subagent-usage-rollup'])
  const { zh, en } = dictionaries[0].dicts
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'zh and en dictionaries must have identical keys')
  assert.equal(zh['tab.label'], 'Token 汇总')
  assert.equal(en['tab.label'], 'Token rollup')
  for (const key of Object.keys(zh)) {
    assert.equal(typeof zh[key], 'string', 'zh.' + key)
    assert.equal(typeof en[key], 'string', 'en.' + key)
    assert.ok(zh[key].length > 0 && en[key].length > 0, 'nonempty ' + key)
  }

  // Dock controls stay first; the rollup registers after them.
  assert.deepEqual(injections, [
    'conversation.composer.dock', 'conversation.composer.dock', 'conversation.composer.dock',
    'conversation.composer.dock', 'conversation.composer.dock',
    'conversation.input.dock',
    'conversation.view', 'conversation.composer.dock',
  ])
  assert.equal(registrations.length, 8)
  const quiet = registrations.find(item => item.opts.id === 'dsh-native-shot-quiet')
  const shot = registrations.find(item => item.opts.id === 'dsh-native-shot')
  const gate = registrations.find(item => item.opts.id === 'dsh-native-shot-mcp-gate')
  const notify = registrations.find(item => item.opts.id === 'dsh-native-shot-notify')
  const engines = registrations.find(item => item.opts.id === 'dsh-native-shot-engines')
  const hero = registrations.find(item => item.opts.id === 'dsh-native-shot-hero')
  assert.equal(quiet.opts.name, 'conversation.composer.dock')
  assert.equal(quiet.opts.order, 4)
  assert.equal(quiet.component.name, 'QuietRunSwitch')
  assert.equal(shot.opts.name, 'conversation.composer.dock')
  assert.equal(shot.opts.order, 5)
  assert.equal(shot.component.name, 'ShotButton')
  assert.equal(gate.opts.name, 'conversation.composer.dock')
  assert.equal(gate.opts.order, 6)
  assert.equal(gate.component.name, 'McpGateSwitches')
  assert.equal(notify.opts.name, 'conversation.composer.dock')
  assert.equal(notify.opts.order, 7)
  assert.equal(notify.component.name, 'NotifySwitch')
  assert.equal(engines.opts.name, 'conversation.composer.dock')
  assert.equal(engines.opts.order, 8)
  assert.equal(engines.component.name, 'EnginePluginsButton')
  assert.equal(hero.opts.name, 'conversation.input.dock')
  assert.equal(hero.opts.order, 30)
  assert.equal(hero.component.name, 'HeroDockRow')
  const view = registrations.find(item => item.opts.name === 'conversation.view')
  const dock = registrations.find(item => item.opts.id === 'subagent-usage-rollup-dock')
  assert.ok(view, 'view registration exists')
  assert.ok(dock, 'dock registration exists')
  assert.equal(view.opts.id, 'subagent-usage-rollup')
  assert.equal(view.opts.order, 35)
  assert.equal(view.opts.locale, 'subagent-usage-rollup')
  assert.equal(view.opts.label(), 'Token 汇总')
  assert.equal(typeof view.component, 'function')
  assert.equal(dock.opts.id, 'subagent-usage-rollup-dock')
  assert.equal(dock.opts.name, 'conversation.composer.dock')
  assert.equal(dock.opts.order, 20)
  assert.equal(typeof dock.component, 'function')
  assert.equal(dock.component.name, 'RollupDock')
  assert.equal(effectLabels.length, 3)
  assert.ok(effectLabels.includes('subagent-usage-rollup: dictionaries'))
  assert.ok(effectLabels.includes('subagent-usage-rollup: view'))
  assert.ok(effectLabels.includes('subagent-usage-rollup: dock'))
  assert.equal(dictionaries.length, 1)
})

test('pure formatters show exact raw integers and compact subagent token counts', () => {
  const { mod } = loadClient()
  const i = mod.__internals
  assert.equal(i.formatInt(0), '0')
  assert.equal(i.formatInt(999), '999')
  assert.equal(i.formatInt(1000), '1,000')
  assert.equal(i.formatInt(2420), '2,420')
  assert.equal(i.formatInt(1234567890), '1,234,567,890')
  assert.equal(i.formatInt(undefined), '—')

  // <1000 raw; uppercase K/M/B magnitude suffix; a single space before "tok";
  // at most one decimal, no trailing .0.
  assert.equal(i.formatSubagentTokens(0), '0 tok')
  assert.equal(i.formatSubagentTokens(12), '12 tok')
  assert.equal(i.formatSubagentTokens(870), '870 tok')
  assert.equal(i.formatSubagentTokens(999), '999 tok')
  assert.equal(i.formatSubagentTokens(1000), '1K tok')
  assert.equal(i.formatSubagentTokens(1500), '1.5K tok')
  assert.equal(i.formatSubagentTokens(1200), '1.2K tok')
  assert.equal(i.formatSubagentTokens(999400), '999.4K tok')
  assert.equal(i.formatSubagentTokens(999950), '1M tok')
  assert.equal(i.formatSubagentTokens(1000000), '1M tok')
  assert.equal(i.formatSubagentTokens(1500000), '1.5M tok')
  assert.equal(i.formatSubagentTokens(127000000), '127M tok')
  assert.equal(i.formatSubagentTokens(139000000), '139M tok')
  assert.equal(i.formatSubagentTokens(1200000000), '1.2B tok')
  assert.equal(i.formatSubagentTokens(999950000), '1B tok')
  assert.equal(i.formatSubagentTokens(undefined), '0 tok')

  const zhT = k => i.zh[k] ?? k
  const enT = k => i.en[k] ?? k
  assert.equal(i.dockSummary(sampleData(), zhT).text, '子代理 870 tok')
  assert.equal(i.dockSummary(sampleData(), enT).text, 'subagents 870 tok')
  assert.equal(i.dockSummary(mainOnlyData(), zhT).text, '子代理 0 tok')

  // The example 139M tok means the subagent subtotal's raw totalTokens (139,000,000).
  const example = sampleData()
  example.totals = { ...example.totals, subagents: usage(139000000, 0, 0, 0) }
  assert.equal(i.dockSummary(example, zhT).text, '子代理 139M tok')
  assert.equal(i.dockSummary(example, enT).text, 'subagents 139M tok')

  // The visible dock line never includes grand total, main session, split explanation or those figures.
  for (const text of [i.dockSummary(sampleData(), zhT).text, i.dockSummary(sampleData(), enT).text]) {
    for (const banned of ['含子代理总 Token', '主会话', 'Total incl', 'Main session', '2,420', '1,550', '1.6K', '2.4K', '·', '（', '）', '(', ')']) {
      assert.equal(text.includes(banned), false, 'dock summary must not include ' + banned)
    }
  }

  // Hover tooltip, when present, is subagent-only and has the exact subagent breakdown.
  const tip = i.dockTooltip(sampleData(), zhT)
  assert.ok(tip.includes('子代理合计 (2): 输入（未缓存） 700 · 缓存读取 120 · 缓存写入 0 · 输出 50 · 合计 870'))
  assert.equal(tip.includes('主会话'), false)
  assert.equal(tip.includes('2,420'), false)
  assert.equal(tip.includes('1,550'), false)
  const staleTip = i.dockTooltip(sampleData(), zhT, true, 'NETWORK')
  assert.ok(staleTip.includes('刷新失败，显示上次数据 (NETWORK)'))
  assert.ok(staleTip.includes('合计 870'))
})

test('dock style matches the adjacent StatsPills auxiliary text, not a card or large bold text', () => {
  const { mod } = loadClient()
  const style = mod.__internals.STYLE
  const match = /\.sur-dock\{([^}]*)\}/.exec(style)
  assert.ok(match, '.sur-dock rule exists')
  const rule = match[1]
  // Same declarations as @deepseek-ai/dsh-client-ui-chat StatsPills.module.css .anchor + .pill.
  assert.ok(rule.includes('font:inherit'))
  // 1.17.5: 12px dock font-size (up from 10px) with matching 16px line-height
  // and compact 1px 8px padding; inline styles on the dock and
  // the actual text node remain the primary guarantee against host overrides.
  assert.ok(rule.includes('font-size:12px'))
  assert.equal(rule.includes('font-size:calc('), false, 'dock font-size must be the fixed 12px, not a calc() size')
  assert.equal(rule.includes('font-size:8px'), false, 'old too-small 8px dock font-size must be gone')
  assert.equal(rule.includes('font-size:10px'), false, 'old 10px dock font-size must be gone')
  assert.equal(rule.includes(' - 2px)'), false, 'old ~11px calc size must be gone')
  assert.equal(rule.includes(' - 1px)'), false, 'old ~12px calc size must be gone')
  assert.ok(rule.includes('font-size:12px;line-height:16px;font-weight:400'))
  assert.equal(rule.includes('line-height:calc(20px'), false, '20px line-height at 12px font made the visual box too tall')
  assert.ok(rule.includes('color:var(--dsw-alias-label-tertiary)'))
  assert.ok(rule.includes('font-variant-numeric:tabular-nums'))
  assert.ok(rule.includes('display:inline-flex'))
  assert.ok(rule.includes('align-items:center'))
  assert.ok(rule.includes('gap:6px'))
  assert.ok(rule.includes('box-sizing:border-box'))
  assert.ok(rule.includes('padding:1px 8px'))
  assert.ok(rule.includes('border:none'))
  assert.ok(rule.includes('border-radius:var(--dsw-radius-sm)'))
  assert.ok(rule.includes('background:transparent'))
  assert.ok(rule.includes('color:var(--dsw-alias-label-tertiary)'))
  assert.ok(rule.includes('white-space:nowrap'))
  assert.equal(rule.includes('font-weight:400'), true)
  assert.equal(/font-weight:\s*(?:bold|[6-9]00)/.test(rule), false)
  // No oversized/bold/card treatment and no warning-colored or dot decoration on the dock.
  assert.equal(/font-size:1[4-9]px|font-size:[2-9]\dpx|box-shadow/.test(rule), false)
  assert.equal(style.includes('sur-dockDot'), false)
  assert.equal(/\.sur-dock\[data-tone/.test(style), false)
  assert.equal(style.includes('.sur-dockText{min-width:0'), false, 'text rule must be scoped under .sur-dock for higher specificity')
  const textRuleMatch = /\.sur-dock \.sur-dockText\{([^}]*)\}/.exec(style)
  assert.ok(textRuleMatch, '.sur-dock .sur-dockText rule exists')
  const textRule = textRuleMatch[1]
  for (const decl of ['display:inline-block', 'min-width:0', 'overflow:hidden', 'text-overflow:ellipsis', 'white-space:nowrap', 'padding:0', 'margin:0', 'border:none', 'background:transparent', 'color:inherit', 'font-family:inherit', 'font-style:normal', 'font-weight:400', 'font-size:12px', 'line-height:16px']) {
    assert.ok(textRule.includes(decl), '.sur-dock .sur-dockText must include ' + decl)
  }
  for (const marker of ['const DOCK_ROOT_STYLE = {', 'const DOCK_TEXT_STYLE = {', 'style: DOCK_ROOT_STYLE', 'style: DOCK_TEXT_STYLE']) {
    assert.ok(source.includes(marker), 'client source must keep inline dock style: ' + marker)
  }
})

test('RollupView renders main session, every subagent, subtotals, totals and caveats', () => {
  const { mod, setPreloaded } = loadClient()
  setPreloaded({ status: 'ok', data: sampleData(), error: null })
  const tree = mod.__internals.RollupView({ sessionId: 'b-delegate', t: k => mod.__internals.zh[k] ?? k })
  const text = textOf(tree)
  // Headline cards and table figures (exact raw tokens).
  for (const expected of ['2,420', '1,550', '870', '1,700', '320', '50', '350', '700', '120', '640', '500', '100', '40', '230', '200', '20', '10']) {
    assert.ok(text.includes(expected), 'rendered text includes ' + expected)
  }
  assert.ok(text.includes('主会话自身'))
  assert.ok(text.includes('agent-a'))
  assert.ok(text.includes('delegate B'))
  assert.ok(text.includes('broken branch'))
  assert.ok(text.includes('remote'))
  assert.ok(text.includes('当前会话'), 'the requested session is marked')
  assert.ok(text.includes('子代理合计'))
  assert.ok(text.includes('总计（含主会话）'))
  assert.ok(text.includes('有 1 个分支无法读取，合计可能偏低'))
  assert.ok(text.includes('另有 1 个外部执行子代理不拥有本机 Session'))
  assert.ok(text.includes('fork 子代理继承的父历史已排除'))
  assert.ok(text.includes('不估算金额'))
  assert.ok(text.includes('每 2 秒刷新'))
  // Table semantic structure: 1 header row + main + 4 subagent/external rows + subtotal + grand = 8.
  const rows = []
  const collectRows = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collectRows); return }
    if (typeof node.type === 'function') { collectRows(node.type(node.props || {})); return }
    if (node.type === 'tr') rows.push(node)
    ;(node.children || []).forEach(collectRows)
  }
  collectRows(tree)
  assert.equal(rows.length, 8)
  const firstRow = rows[0]
  assert.ok(firstRow.children.every(cell => cell && cell.type === 'th'))
})

test('main-only session hides subagent subtotal row and shows the explanatory note', () => {
  const { mod, setPreloaded } = loadClient()
  setPreloaded({ status: 'ok', data: mainOnlyData(), error: null })
  const tree = mod.__internals.RollupView({ sessionId: 'root', t: k => mod.__internals.zh[k] ?? k })
  const text = textOf(tree)
  assert.ok(text.includes('当前会话暂无可计入的本机子代理'))
  assert.ok(text.includes('1,550'))
  // Header + main row + grand total row only: no subagent subtotal row.
  const rows = []
  const collectRows = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collectRows); return }
    if (typeof node.type === 'function') { collectRows(node.type(node.props || {})); return }
    if (node.type === 'tr') rows.push(node)
    ;(node.children || []).forEach(collectRows)
  }
  collectRows(tree)
  assert.equal(rows.length, 3)
  assert.equal(textOf(rows[1]).includes('主会话自身'), true)
  assert.equal(textOf(rows[2]).includes('总计（含主会话）'), true)
})

test('RollupDock renders only the subagent subtotal; detail tab stays intact', () => {
  const { mod, setPreloaded } = loadClient()
  const zhT = k => mod.__internals.zh[k] ?? k
  const enT = k => mod.__internals.en[k] ?? k

  setPreloaded({ status: 'ok', data: sampleData(), error: null })
  const dock = mod.__internals.RollupDock({ sessionId: 'b-delegate', t: zhT })
  assert.equal(textOf(dock), '子代理 870 tok')
  // 1.17.3-1.17.5: dock mounts its own 12px style + inline 12px on the actual text span
  // (previously STYLE was only mounted inside RollupView, so the dock fell back
  // to inherited host font size until the detail tab had been opened).
  assertDockInline(dock, '子代理 870 tok')
  assert.equal(/[（）()]/.test(textOf(dock)), false, 'dock summary must have no surrounding parentheses')
  assert.equal(typeof dock.props.title, 'string')
  assert.ok(dock.props.title.includes('子代理合计 (2): 输入（未缓存） 700'))
  assert.equal(dock.props.title.includes('主会话'), false)
  assert.equal(dock.props.title.includes('2,420'), false)
  assert.equal(dock.props.title.includes('1,550'), false)

  const enDock = mod.__internals.RollupDock({ sessionId: 'b-delegate', t: enT })
  assert.equal(textOf(enDock), 'subagents 870 tok')
  assert.equal(/[（）()]/.test(textOf(enDock)), false)
  assertDockInline(enDock, 'subagents 870 tok')

  const example = sampleData()
  example.totals = { ...example.totals, subagents: usage(139000000, 0, 0, 0) }
  setPreloaded({ status: 'ok', data: example, error: null })
  const exampleDock = mod.__internals.RollupDock({ sessionId: 'b-delegate', t: zhT })
  assert.equal(textOf(exampleDock), '子代理 139M tok')
  assertDockInline(exampleDock, '子代理 139M tok')

  // No subagents: keep a natural, quiet zero reading instead of hiding or switching wording.
  setPreloaded({ status: 'ok', data: mainOnlyData(), error: null })
  const zero = mod.__internals.RollupDock({ sessionId: 'root', t: zhT })
  assert.equal(textOf(zero), '子代理 0 tok')
  assertDockInline(zero, '子代理 0 tok')
  assert.equal(zero.props.title.includes('主会话'), false)
  assert.ok(zero.props.title.includes('子代理合计 (0): 输入（未缓存） 0 · 缓存读取 0 · 缓存写入 0 · 输出 0 · 合计 0'))

  // Stale data keeps the exact visible reading; the warning lives only in the hover title.
  setPreloaded({ status: 'stale', data: sampleData(), error: 'NETWORK' })
  const stale = mod.__internals.RollupDock({ sessionId: 'b-delegate', t: zhT })
  assert.equal(textOf(stale), '子代理 870 tok')
  assertDockInline(stale, '子代理 870 tok')
  assert.equal(/[（）()]/.test(textOf(stale)), false)
  assert.ok(stale.props.title.includes('刷新失败，显示上次数据 (NETWORK)'))

  // Loading/unavailable use the same parentheses format and add no other visible words.
  setPreloaded({ status: 'error', data: null, error: 'HTTP 401' })
  const broken = mod.__internals.RollupDock({ sessionId: 'b-delegate', t: zhT })
  assert.equal(textOf(broken), '子代理 暂不可用')
  assertDockInline(broken, '子代理 暂不可用')
  assert.equal(/[（）()]/.test(textOf(broken)), false, 'error text must have no parentheses')
  assert.equal(broken.props.title, 'HTTP 401')

  setPreloaded({ status: 'loading', data: null, error: null })
  const loading = mod.__internals.RollupDock({ sessionId: 'b-delegate', t: zhT })
  assert.equal(textOf(loading), '子代理 读取中…')
  assertDockInline(loading, '子代理 读取中…')
  assert.equal(/[（）()]/.test(textOf(loading)), false, 'loading text must have no parentheses')

  // Detail page still shows all figures and its error state.
  setPreloaded({ status: 'error', data: null, error: 'NO_SESSION' })
  const noSession = mod.__internals.RollupView({ sessionId: '', t: zhT })
  assert.ok(textOf(noSession).includes('错误码：NO_SESSION'))
})
