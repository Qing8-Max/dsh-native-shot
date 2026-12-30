import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body },
  }
}

/**
 * Evaluate the bundle with a small React hook runtime. useState updates state
 * synchronously; the test calls render() again to inspect the new tree.
 */
function loadClient(fetchImpl) {
  let captured = null
  let current = null
  let cursor = 0
  const states = []
  const reloads = []
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props === null || props === undefined ? {} : props, children }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      const setState = (next) => {
        states[index] = typeof next === 'function' ? next(states[index]) : next
      }
      return [states[index], setState]
    },
    useRef(initial) {
      return { current: initial }
    },
    useCallback(fn) {
      return fn
    },
    useEffect() {},
  }
  const sandbox = {
    window: {
      __ModuleLoader__: { load(definition) { captured = definition } },
      location: { reload() { reloads.push(true) } },
    },
    document: {
      createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
      head: { appendChild() {} },
    },
    fetch: fetchImpl,
    setInterval, clearInterval, setTimeout, clearTimeout, encodeURIComponent,
    console: { log() {}, error() {} },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const mod = captured.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected module ' + name)
  })
  const render = () => {
    cursor = 0
    return current()
  }
  return {
    mod,
    reloads,
    mount(component) {
      current = component
      return render()
    },
    render,
  }
}

function childrenOf(node) {
  if (node === null || node === undefined || typeof node !== 'object') return []
  return node.children.flat(Infinity).filter((child) => child !== null && child !== undefined && typeof child !== 'boolean')
}

function findAll(node, predicate, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  for (const child of childrenOf(node)) findAll(child, predicate, found)
  return found
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return childrenOf(node).map(textOf).join('')
}

function buttonOf(tree) {
  const buttons = findAll(tree, (node) => node.type === 'button')
  assert.equal(buttons.length, 1)
  return buttons[0]
}

function alertsOf(tree) {
  return findAll(tree, (node) => node.props && node.props.role === 'alert')
}

function statusesOf(tree) {
  return findAll(tree, (node) => node.props && node.props.role === 'status')
}

test('hot refresh is a standalone composer control and the plugin settings page keeps only compaction', () => {
  const { mod, mount } = loadClient(async () => { throw new Error('no live fetch expected') })
  const control = mount(mod.__internals.HotRefreshButton)
  assert.equal(control.type, 'div')
  assert.equal(control.props['data-dsh-native-shot-refresh'], '')
  assert.equal(control.props['aria-busy'], false)

  const settings = mount(mod.__internals.BuiltinCompactionSettings)
  assert.equal(settings.type, 'section')
  assert.equal(settings.props['data-dsh-native-shot-compaction-settings'], '')
  assert.equal(settings.props['aria-label'], '内置模式压缩设置')
  assert.equal(findAll(settings, (node) => node.props && node.props['data-dsh-native-shot-refresh'] !== undefined).length, 0)
  assert.equal(findAll(settings, (node) => node.type === mod.__internals.HotRefreshButton).length, 0)
})

test('hot refresh disables while busy, posts to the host once, and reloads the page only after a complete reload', async () => {
  const requests = []
  const { mod, mount, render, reloads } = loadClient(async (url, options) => {
    requests.push({ url, options })
    return response(200, { ok: true, refreshed: true, restartRequired: false, warningCount: 0 })
  })
  let tree = mount(mod.__internals.HotRefreshButton)
  const initial = buttonOf(tree)
  assert.equal(textOf(initial), '', 'the control shows only the refresh icon, without visible label text')
  assert.equal(initial.children.filter((child) => child && child.type === 'svg').length, 1)
  assert.equal(initial.props.disabled, false)
  assert.equal(initial.props['aria-label'], '热刷新软件')
  assert.equal(tree.props['aria-busy'], false)
  assert.match(initial.props.title, /无需重启 DSH 进程，也不会清除会话/)
  assert.equal(alertsOf(tree).length, 0)

  const pending = initial.props.onClick()
  tree = render()
  const busy = buttonOf(tree)
  assert.equal(busy.props.disabled, true)
  assert.equal(textOf(busy), '', 'busy state changes only the icon/status text, not an inline button label')
  assert.equal(tree.props['aria-busy'], true)
  assert.match(textOf(statusesOf(tree)[0]), /正在重载插件与配置/)
  assert.equal(reloads.length, 0, 'the page is not reloaded before the host responds')

  await pending
  tree = render()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/dsh-native-shot/refresh')
  assert.equal(requests[0].options.method, 'POST')
  assert.equal(requests[0].options.headers['content-type'], 'application/json')
  assert.equal(requests[0].options.body, '{}')
  assert.equal(reloads.length, 1)
  assert.match(textOf(statusesOf(tree)[0]), /热重载完成，正在刷新界面/)
  assert.equal(alertsOf(tree).length, 0)
})

test('changes that still require a restart show the reason and module count without reloading the page', async () => {
  const { mod, mount, render, reloads } = loadClient(async () => response(200, {
    ok: false,
    refreshed: false,
    restartRequired: true,
    reason: 'host-module',
    pendingCount: 2,
    pendingReasons: ['host-module'],
    warningCount: 0,
  }))
  let tree = mount(mod.__internals.HotRefreshButton)
  await buttonOf(tree).props.onClick()
  tree = render()
  assert.equal(reloads.length, 0)
  assert.equal(buttonOf(tree).props.disabled, false)
  assert.equal(textOf(buttonOf(tree)), '')
  assert.equal(tree.props['aria-busy'], false)
  const alerts = alertsOf(tree)
  assert.equal(alerts.length, 1)
  assert.match(textOf(alerts[0]), /DSH 主程序/)
  assert.match(textOf(alerts[0]), /2 个模块/)
  assert.match(textOf(alerts[0]), /不会自动刷新/)
})

test('unknown restart reasons use an explicit fallback instead of silently reloading', async () => {
  const { mod, mount, render, reloads } = loadClient(async () => response(200, {
    ok: false,
    refreshed: false,
    restartRequired: true,
    reason: 'future-host-reason',
    pendingCount: 0,
  }))
  let tree = mount(mod.__internals.HotRefreshButton)
  await buttonOf(tree).props.onClick()
  tree = render()
  assert.equal(reloads.length, 0)
  const alerts = alertsOf(tree)
  assert.equal(alerts.length, 1)
  assert.match(textOf(alerts[0]), /存在必须重启才能加载的改动/)
  assert.doesNotMatch(textOf(alerts[0]), /个模块/)
})

test('an unavailable HMR host shows the failure, re-enables the button, and a retry can refresh the page', async () => {
  const replies = [
    () => response(409, {
      ok: false,
      code: 'hot-reload-unavailable',
      error: '当前 DSH 未启用热重载（hmr），无法免重启刷新；请完整重启 DSH。',
    }),
    () => response(200, { ok: true, refreshed: true, restartRequired: false, warningCount: 0 }),
  ]
  let calls = 0
  const { mod, mount, render, reloads } = loadClient(async () => replies[calls++]())
  let tree = mount(mod.__internals.HotRefreshButton)
  await buttonOf(tree).props.onClick()
  tree = render()
  assert.equal(calls, 1)
  assert.equal(reloads.length, 0)
  assert.equal(buttonOf(tree).props.disabled, false)
  assert.equal(tree.props['aria-busy'], false)
  let alerts = alertsOf(tree)
  assert.equal(alerts.length, 1)
  assert.match(textOf(alerts[0]), /刷新失败：HTTP 409/)
  assert.match(textOf(alerts[0]), /未启用热重载/)
  assert.match(textOf(alerts[0]), /完整重启 DSH 后重试/)

  await buttonOf(tree).props.onClick()
  tree = render()
  assert.equal(calls, 2)
  assert.equal(reloads.length, 1)
  assert.equal(alertsOf(tree).length, 0)
  assert.match(textOf(statusesOf(tree)[0]), /热重载完成/)
})

test('a response that is neither success nor an explicit restart outcome is shown as an error', async () => {
  const { mod, mount, render, reloads } = loadClient(async () => response(200, { ok: false }))
  let tree = mount(mod.__internals.HotRefreshButton)
  await buttonOf(tree).props.onClick()
  tree = render()
  assert.equal(reloads.length, 0)
  assert.equal(buttonOf(tree).props.disabled, false)
  const alerts = alertsOf(tree)
  assert.equal(alerts.length, 1)
  assert.match(textOf(alerts[0]), /刷新失败：宿主未返回有效的热刷新结果/)
})
