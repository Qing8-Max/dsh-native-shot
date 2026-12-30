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
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props === null || props === undefined ? {} : props, children }
    },
    useState(initial) {
      return [initial, () => {}]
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
    window: { __ModuleLoader__: { load(definition) { captured = definition } } },
    document: {
      createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
      head: { appendChild() {} },
    },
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
  return { definition: captured, mod, required }
}

function makeContext() {
  const ctx = {
    registrations: [],
    injections: [],
    dictionaries: [],
    effectLabels: [],
    effect(fn, label) {
      ctx.effectLabels.push(label)
      return fn()
    },
    locale: {
      register(ns, dicts) {
        ctx.dictionaries.push({ ns, dicts })
        return () => {}
      },
      bind(ns) {
        return (key) => {
          const entry = ctx.dictionaries.find(item => item.ns === ns)
          return entry ? (entry.dicts.zh[key] ?? key) : key
        }
      },
    },
    slots: {
      inject(name, callback) {
        ctx.injections.push(name)
        return callback()
      },
      register(opts, component) {
        ctx.registrations.push({ opts, component })
        return () => {}
      },
    },
  }
  return ctx
}

test('bundle registers the expected module id and only requires react', () => {
  const { definition, required } = loadClient()
  const manifest = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'))
  assert.equal(definition.id, manifest.name)
  assert.equal(definition.id, 'dsh-native-shot')
  assert.deepEqual(required, ['react'])
})

test('hero dock row shows the retained controls only for a blank session before the first prompt', () => {
  const { mod } = loadClient()
  const makeProps = (session, summaryBlank) => ({
    sessionId: 'session-blank',
    useSession: (select) => select(session),
    useSessions: (select) => select({ byId: { 'session-blank': { blank: summaryBlank } } }),
  })

  const blank = mod.__internals.HeroDockRow(
    makeProps({ blank: true, promptAttempted: false, running: false }, true),
  )
  assert.ok(blank, 'blank session renders the hero dock row')
  assert.equal(blank.type, 'div')
  assert.deepEqual(
    blank.children.map((child) => child.type.name),
    ['ShotButton', 'NotifySwitch', 'HotRefreshButton'],
  )

  assert.equal(
    mod.__internals.HeroDockRow(makeProps({ blank: false, promptAttempted: true, running: false }, false)),
    null,
    'active session hides the hero copy',
  )
  assert.equal(
    mod.__internals.HeroDockRow(makeProps({ blank: true, promptAttempted: true, running: false }, false)),
    null,
    'a session that already attempted its first prompt hides the hero copy',
  )
  assert.equal(
    mod.__internals.HeroDockRow(makeProps({ blank: true, promptAttempted: false, running: true }, true)),
    null,
    'a running session hides the hero copy',
  )
  const noSession = makeProps({ blank: true, promptAttempted: false, running: false }, true)
  noSession.sessionId = undefined
  assert.equal(mod.__internals.HeroDockRow(noSession), null, 'no session hides the hero copy')
})

test('apply registers screenshot, notification, hot refresh, hero, model badges and plugin settings in native-shot', () => {
  const { mod } = loadClient()
  assert.deepEqual(Array.from(mod.inject), ['slots'])
  const ctx = makeContext()
  mod.apply(ctx)

  assert.deepEqual(ctx.injections, [
    'conversation.composer.dock',
    'conversation.composer.dock',
    'conversation.composer.dock',
    'conversation.input.dock',
    'conversation.input.model.label',
    'plugins.bundle.config',
  ])
  assert.equal(ctx.registrations.length, 6)
  assert.deepEqual(
    ctx.registrations.map(({ opts, component }) => [opts.name, opts.id ?? opts.key, opts.order, component.name]),
    [
      ['conversation.composer.dock', 'dsh-native-shot', 5, 'ShotButton'],
      ['conversation.composer.dock', 'dsh-native-shot-notify', 7, 'NotifySwitch'],
      ['conversation.composer.dock', 'dsh-native-shot-refresh', 8, 'HotRefreshButton'],
      ['conversation.input.dock', 'dsh-native-shot-hero', 30, 'HeroDockRow'],
      ['conversation.input.model.label', 'dsh-native-shot-model-badges', undefined, 'ModelCapabilityLabel'],
      ['plugins.bundle.config', 'dsh-native-shot', undefined, 'BuiltinCompactionSettings'],
    ],
  )
  assert.equal(new Set(ctx.registrations.map(({ opts }) => [opts.name, opts.id ?? opts.key])).size, ctx.registrations.length)
  assert.deepEqual(ctx.effectLabels, [
    'dsh-native-shot: model capability badge styles',
    'dsh-native-shot: built-in compaction settings',
  ])
  assert.deepEqual(ctx.dictionaries, [])

  // Controls that belong to dsh-dev-modes after the scope correction.
  assert.equal(mod.__internals.QuietRunSwitch, undefined)
  assert.equal(mod.__internals.McpGateSwitches, undefined)
  assert.equal(mod.__internals.EnginePluginsButton, undefined)
})

test('model capability badges stay in the native-shot model-label slot', () => {
  const { mod } = loadClient()
  const ctx = makeContext()
  mod.apply(ctx)
  const slot = ctx.registrations.find(({ opts }) => opts.name === 'conversation.input.model.label')
  assert.ok(slot, 'registers the model label slot')
  assert.equal(slot.opts.id, 'dsh-native-shot-model-badges')
  const tree = slot.component({
    provider: { id: 'qwen-token-plan-cn' },
    model: { id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214' },
  })
  assert.equal(tree.children[0].children[0], 'DeepSeek V4.1 Flash 1214')
  const tags = tree.children[1].type(tree.children[1].props)
  assert.equal(tags.props.className, 'mcb-tags')
  assert.deepEqual(Array.from(tags.children[0], (tag) => tag.props.label), ['文本', '推理', '视觉'], 'text, reasoning and vision badges')
})
