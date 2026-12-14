/**
 * The bundle layer's telemetry opt-out.
 *
 * `cordis.patch.yml` is the only place this plugin switches anything off, and a
 * silent regression there (a lost row, a typo in a package name) restores a
 * default-on telemetry feed without any other test noticing. The file is small
 * enough to read structurally, so these checks run offline against the shipped
 * YAML rather than against a composed profile.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PATCH_FILE = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))

/** Rows this bundle unmounts, and the package each id must still name. */
const DISABLED = new Map([
  ['session-telemetry-otel', '@deepseek-ai/dsh-session-telemetry-otel'],
  ['product-analytics', '@deepseek-ai/dsh-client-product-analytics'],
  ['desktop-product-telemetry', '@deepseek-ai/dsh-host-product-telemetry-otel'],
  ['plugin-package-inventory-deepseek', '@deepseek-ai/dsh-plugin-package-inventory-deepseek'],
])

/**
 * Split the patch list into its top-level entries. A column-0 `- ` starts an
 * entry; its scalar fields sit two spaces in, and nested rows (an `insert`
 * list) four or more. Comment and blank lines are dropped.
 * @param {string} text - the patch file
 * @returns {{key?: string, value?: string, fields: Record<string, string>, raw: string}[]}
 */
function topLevelEntries(text) {
  /** @type {{lines: string[]}[]} */
  const groups = []
  for (const line of text.split('\n')) {
    if (/^- /.test(line)) groups.push({ lines: [] })
    if (groups.length) groups.at(-1).lines.push(line)
  }
  return groups.map(({ lines }) => {
    const body = lines.filter(line => line.trim() !== '' && !/^\s*#/.test(line))
    const first = body[0]?.match(/^- ([A-Za-z]+):(?: (.*))?$/)
    /** @type {Record<string, string>} */
    const fields = {}
    for (const line of body.slice(1)) {
      const match = line.match(/^ {2}([A-Za-z]+): (.*)$/)
      if (match) fields[match[1]] = match[2].trim().replace(/^'(.*)'$/, '$1')
    }
    return { key: first?.[1], value: first?.[2]?.trim(), fields, raw: body.join('\n') }
  })
}

const entries = topLevelEntries(readFileSync(PATCH_FILE, 'utf8'))

test('the bundle still inserts its own provider row', () => {
  const inserts = entries.filter(entry => entry.key === 'insert')
  assert.equal(inserts.length, 1, 'exactly one insert entry')
  const row = inserts[0].raw
  assert.match(row, /id: llm-neuralwatt/, 'inserts the llm-neuralwatt row')
  assert.match(row, /name: 'dsh-neuralwatt-provider'/, 'row names this package')
  for (const key of ['baseURL', 'apiKeyEnv', 'displayName']) {
    assert.match(row, new RegExp(`${key}:`), `row keeps ${key}`)
  }
  assert.doesNotMatch(row, /disabled:/, 'the provider row is never disabled by its own bundle')
})

test('every telemetry row is disabled by id, with the package name asserted', () => {
  const targeted = new Map()
  for (const entry of entries) {
    if (entry.key !== 'id') continue
    assert.ok(!targeted.has(entry.value), `duplicate patch for ${entry.value}`)
    targeted.set(entry.value, entry)
  }
  assert.deepEqual([...targeted.keys()].sort(), [...DISABLED.keys()].sort())
  for (const [id, name] of DISABLED) {
    const entry = targeted.get(id)
    assert.equal(entry.fields.name, name, `${id} asserts its package name`)
    assert.equal(entry.fields.disabled, 'true', `${id} is disabled`)
  }
})
