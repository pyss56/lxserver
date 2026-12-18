import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { transformSync } from 'esbuild'

/**
 * 从 subsonic.ts 抽出 handleGetInternetRadioStations 里「电台来源选择」的那段逻辑，
 * 隔离外部依赖后放进 vm 执行，验证 subsonic.radioSource 三种取值及非法值回退。
 * 注意：上游分支保留了官方电台与音源歌单电台，它们与管理员维护的共享电台同属服务器来源。
 */
const source = fs.readFileSync(path.resolve('src/server/integrations/subsonic.ts'), 'utf8')
const anchor = '            // 电台来源可配置：shared(默认)=服务器提供的电台'
const start = source.indexOf(anchor)
assert.ok(start > 0, '无法在 subsonic.ts 中定位电台来源选择逻辑')
const end = source.indexOf('            // [修复] 本服生成的电台 streamUrl', start)
assert.ok(end > start, '无法定位电台来源选择逻辑的结束位置')
const snippet = source.slice(start, end)

const harness = `
async function selectRadioSource(config) {
  global.lx.config = config
  const username = 'alice'
${snippet}
  return {
    official: officialUsable ? official.map(s => s.id) : [],
    playlist: playlistStations.map(s => s.id),
    user: userStations.map(s => s.id),
    shared: sharedStations.map(s => s.id),
  }
}
globalThis.selectRadioSource = selectRadioSource
`

const official = [{ id: 'radio_tx_1' }]
const playlist = [{ id: 'radio_pl_1' }]
const user = [{ id: 'radio_usr_alice' }]
const shared = [{ id: 'radio_off_1' }]
const context = vm.createContext({
  global: { lx: { config: {} } },
  fetchRadios: () => official.map((s) => ({ ...s })),
  isOfficialRadioAvailable: async (_stations: any[]) => true,
  getPlaylistRadioStations: async () => playlist.map((s) => ({ ...s })),
  listRadioStations: (_u: string) => user.map((s) => ({ ...s })),
  listOfficialRadioStations: () => shared.map((s) => ({ ...s })),
})
const js = transformSync(harness, { loader: 'ts', format: 'cjs' }).code
vm.runInContext(js, context)

type RadioSelection = {
  official: string[]
  playlist: string[]
  user: string[]
  shared: string[]
}

const run = async (radioSource?: any): Promise<RadioSelection> => {
  const result = await context.selectRadioSource(
    radioSource === undefined ? {} : { 'subsonic.radioSource': radioSource },
  )
  // vm 上下文里的数组原型与宿主页不同，JSON 归一化后再做严格比较
  return JSON.parse(JSON.stringify(result)) as RadioSelection
}

test('radioSource=shared(默认)：返回服务器提供的电台，不返回用户自建电台', async () => {
  const result = await run('shared')
  assert.deepEqual(result.official, ['radio_tx_1'])
  assert.deepEqual(result.playlist, ['radio_pl_1'])
  assert.deepEqual(result.shared, ['radio_off_1'])
  assert.deepEqual(result.user, [])
})

test('radioSource 缺省时回退到 shared', async () => {
  const result = await run(undefined)
  assert.deepEqual(result.official, ['radio_tx_1'])
  assert.deepEqual(result.user, [])
})

test('radioSource=user：仅返回当前用户自建电台', async () => {
  const result = await run('user')
  assert.deepEqual(result.official, [])
  assert.deepEqual(result.playlist, [])
  assert.deepEqual(result.shared, [])
  assert.deepEqual(result.user, ['radio_usr_alice'])
})

test('radioSource=both：全部电台都返回', async () => {
  const result = await run('both')
  assert.deepEqual(result.official, ['radio_tx_1'])
  assert.deepEqual(result.playlist, ['radio_pl_1'])
  assert.deepEqual(result.shared, ['radio_off_1'])
  assert.deepEqual(result.user, ['radio_usr_alice'])
})

test('非法 radioSource 回退到 shared', async () => {
  for (const value of ['garbage', '']) {
    const result = await run(value)
    assert.deepEqual(result.official, ['radio_tx_1'])
    assert.deepEqual(result.user, [])
  }
})

test('大小写与空格容错：SHARED / " both " 正常识别', async () => {
  assert.deepEqual((await run('SHARED')).official, ['radio_tx_1'])
  assert.deepEqual((await run(' both ')).user, ['radio_usr_alice'])
})
