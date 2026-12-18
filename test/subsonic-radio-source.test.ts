import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { transformSync } from 'esbuild'

/**
 * 从 subsonic.ts 抽出 handleGetInternetRadioStations 里「电台来源选择」的那段逻辑，
 * 隔离外部依赖后放进 vm 执行，验证 subsonic.radioSource 三种取值及非法值回退。
 * 电台只剩两类：管理员维护的共享电台、用户自建电台。
 */
const source = fs.readFileSync(path.resolve('src/server/integrations/subsonic.ts'), 'utf8')
const anchor = '            // 电台来源可配置：shared(默认)=仅服务器共享电台'
const start = source.indexOf(anchor)
assert.ok(start > 0, '无法在 subsonic.ts 中定位电台来源选择逻辑')
const end = source.indexOf('            // 兼容旧用户数据中的相对 streamUrl', start)
assert.ok(end > start, '无法定位电台来源选择逻辑的结束位置')
const snippet = source.slice(start, end)

const harness = `
function selectRadioSource(config) {
  global.lx.config = config
  const username = 'alice'
${snippet}
  return {
    user: userStations.map(s => s.id),
    shared: sharedStations.map(s => s.id),
  }
}
globalThis.selectRadioSource = selectRadioSource
`

const user = [{ id: 'radio_usr_alice' }]
const shared = [{ id: 'radio_off_1' }, { id: 'radio_off_2' }]
const context = vm.createContext({
  global: { lx: { config: {} } },
  listRadioStations: (_u: string) => user.map((s) => ({ ...s })),
  listOfficialRadioStations: () => shared.map((s) => ({ ...s })),
})
const js = transformSync(harness, { loader: 'ts', format: 'cjs' }).code
vm.runInContext(js, context)

type RadioSelection = {
  user: string[]
  shared: string[]
}

const run = (radioSource?: any): RadioSelection => {
  const result = context.selectRadioSource(
    radioSource === undefined ? {} : { 'subsonic.radioSource': radioSource },
  )
  // vm 上下文里的数组原型与宿主页不同，JSON 归一化后再做严格比较
  return JSON.parse(JSON.stringify(result)) as RadioSelection
}

test('radioSource=shared(默认)：仅返回服务器共享电台', () => {
  const result = run('shared')
  assert.deepEqual(result.shared, ['radio_off_1', 'radio_off_2'])
  assert.deepEqual(result.user, [])
})

test('radioSource 缺省时回退到 shared', () => {
  const result = run(undefined)
  assert.deepEqual(result.shared, ['radio_off_1', 'radio_off_2'])
  assert.deepEqual(result.user, [])
})

test('radioSource=user：仅返回当前用户自建电台', () => {
  const result = run('user')
  assert.deepEqual(result.shared, [])
  assert.deepEqual(result.user, ['radio_usr_alice'])
})

test('radioSource=both：共享与自建都返回', () => {
  const result = run('both')
  assert.deepEqual(result.shared, ['radio_off_1', 'radio_off_2'])
  assert.deepEqual(result.user, ['radio_usr_alice'])
})

test('非法 radioSource 回退到 shared', () => {
  for (const value of ['garbage', '']) {
    const result = run(value)
    assert.deepEqual(result.shared, ['radio_off_1', 'radio_off_2'])
    assert.deepEqual(result.user, [])
  }
})

test('大小写与空格容错：SHARED / " both " 正常识别', () => {
  assert.deepEqual(run('SHARED').shared, ['radio_off_1', 'radio_off_2'])
  assert.deepEqual(run(' both ').user, ['radio_usr_alice'])
})
