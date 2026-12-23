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

test('bundle registers the expected module id and only requires react', () => {
  const { definition, required } = loadClient()
  const manifest = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'))
  assert.equal(definition.id, manifest.name)
  assert.equal(definition.id, 'dsh-native-shot')
  assert.ok(required.length >= 1 && required.every((name) => name === 'react'), 'only react may be required')
})

test('hero dock row shows the controls only for a blank session before the first prompt', () => {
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
  assert.equal(blank.children.length, 6)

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
