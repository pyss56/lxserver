import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { transformSync } from 'esbuild'

/**
 * 从 subsonic.ts 抽取 transcodeStream / handleStream 与相关辅助方法，隔离依赖后放进 vm 执行：
 *  - A：ffmpeg 早期失败（spawn error / 非 0 退出 / 无首块超时）不得返回 200 空 body，
 *       应可观测（stderr + 退出码日志）、释放信号量、可回源降级、否则 502；成功路径仍 200 正常流式返回。
 *  - C：开启「缓存转码产物」(subsonic.transcode.cacheOutput) 时边转码边写临时文件，完成后登记缓存并触发上传；
 *       主开关 subsonic.cacheOnPlay 关闭时视为不生效。
 *  - D：/rest/stream 选源优先级：无需转码可直接播放（本地缓存 → OpenList → 音乐平台）绝对优先于来源偏好；
 *       OpenList 命中但格式/码率不匹配时回落音乐平台；仅当均无直接可播音源才进入转码层（缓存→OpenList→平台逐级回退）。
 *  - E：新开关默认值 / 联动约束（配置、保存白名单、/api/config、前端校验）。
 */
const source = fs.readFileSync(path.resolve('src/server/integrations/subsonic.ts'), 'utf8')
const sliceBetween = (startAnchor: string, endAnchor: string) => {
  const start = source.indexOf(startAnchor)
  assert.ok(start > 0, `无法定位起点: ${startAnchor}`)
  const end = source.indexOf(endAnchor, start)
  assert.ok(end > start, `无法定位终点: ${endAnchor}`)
  return source.slice(start, end)
}
const transcodeTs = sliceBetween('    private async transcodeStream(', '    /** 「缓存转码产物并上传 OpenList」是否生效')
const cacheOutputEnabledTs = sliceBetween('    /** 「缓存转码产物并上传 OpenList」是否生效', '    /** 解析歌曲元数据')
const fallbackTs = sliceBetween('    /** 转码失败(响应头未发出)时把「回源直链」作为降级', '    /**\n     * 查找本地缓存作为转码输入')
const cacheTs = sliceBetween('    /**\n     * 播放/下载时触发服务器落盘缓存', '    /**\n     * 封面代理')

type Behavior = 'success' | 'spawn-error' | 'exit-stderr' | 'exit-zero-empty' | 'hang'

const makeFakeSpawn = (behavior: Behavior, capture: { proc?: any; killed?: boolean }) => () => {
  const proc: any = new EventEmitter()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.killed = false
  proc.kill = () => { proc.killed = true; capture.killed = true; return true }
  capture.proc = proc
  setImmediate(() => {
    if (behavior === 'spawn-error') {
      proc.emit('error', Object.assign(new Error('spawn fake-ffmpeg ENOENT'), { code: 'ENOENT' }))
    } else if (behavior === 'exit-stderr') {
      proc.stderr.write('[tcp @ 0x1] Failed to resolve hostname qd-tjwq-person.tjtele.com: System error\n')
      proc.stderr.write('[in#0 @ 0x2] Error opening input: Input/output error\n')
      proc.stderr.end()
      proc.stdout.end()
      proc.emit('close', 1, null)
    } else if (behavior === 'exit-zero-empty') {
      proc.emit('close', 0, null)
    } else if (behavior === 'success') {
      proc.stdout.write(Buffer.from('ID3FAKEAUDIO'))
      proc.stdout.end()
      setTimeout(() => proc.emit('close', 0, null), 10)
    }
    // hang: 不产数据、不退出 → 触发首块超时
  })
  return proc
}

const buildA = (behavior: Behavior, configOverride: Record<string, any> = {}) => {
  const logs: Record<string, string[]> = { info: [], warn: [], error: [], debug: [] }
  const capture: { proc?: any; killed?: boolean } = {}
  const cacheSaved: any[] = []
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-tc-test-'))
  const sem = {
    acquires: 0,
    releases: 0,
    acquire: async () => { sem.acquires++ },
    release: () => { sem.releases++ },
  }
  const harness = `
class Harness {
  sendError(res, code, message, format, httpStatus = 200) {
    res.statusCode = httpStatus
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ 'subsonic-response': { status: 'failed', error: { code, message } } }))
  }
${transcodeTs}
${cacheOutputEnabledTs}
${fallbackTs}
}
globalThis.Harness = Harness
`
  const config: Record<string, any> = {
    'subsonic.transcode.format': 'mp3',
    'subsonic.transcode.maxConcurrent': 2,
    'subsonic.enableDebug': false,
    ...configOverride,
  }
  const context = vm.createContext({
    global: { lx: { config } },
    console,
    setTimeout,
    clearTimeout,
    setImmediate,
    Buffer,
    URL,
    fs,
    path,
    crypto,
    probeFfmpeg: async () => true,
    getFfmpegPath: () => 'fake-ffmpeg',
    spawn: makeFakeSpawn(behavior, capture),
    getTranscodeSemaphore: () => sem,
    getCacheDir: () => tmpDir,
    saveTranscodedCacheFile: (musicInfo: any, quality: string, username: string, tempPath: string, format: string) => {
      const content = fs.existsSync(tempPath) ? fs.readFileSync(tempPath, 'utf8') : null
      cacheSaved.push({ musicInfo, quality, username, tempPath, format, content })
      return { filename: 'cached.mp3', fullPath: path.join(tmpDir, 'cached.mp3'), size: content ? content.length : 0 }
    },
    safeRedirect: (res: any, url: string) => { res.writeHead(302, { Location: url }); res.end() },
    subsonicLog: {
      info: (m: any) => logs.info.push(String(m)),
      warn: (m: any) => logs.warn.push(String(m)),
      error: (m: any) => logs.error.push(String(m)),
      debug: (m: any) => logs.debug.push(String(m)),
    },
    TRANSCODE_FIRST_CHUNK_TIMEOUT_MS: 200,
    TRANSCODE_STDERR_TAIL_MAX: 2048,
  })
  vm.runInContext(transformSync(harness, { loader: 'ts', format: 'cjs', target: 'node20' }).code, context)
  const instance = new (context as any).Harness()
  return { instance, logs, capture, sem, cacheSaved, tmpDir }
}

const requestStream = (
  instance: any,
  fallback?: () => Promise<string | null>,
  cacheOutput?: { musicInfo: any; quality: string; username: string },
): Promise<{ status: number; body: string; headers: any }> => new Promise((resolve, reject) => {
  const server = http.createServer((req, res) => {
    const fb = fallback ? (instance as any).makeTranscodeRedirectFallback(res, fallback) : undefined
    ;(instance as any).transcodeStream(req, res, 'https://cdn.example.invalid/a.flac', 128, 'json', 0, 'mp3', fb, cacheOutput)
      .catch((err: any) => { try { res.destroy(err) } catch { /* ignore */ } })
  })
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address() as any
    const req = http.get({ host: '127.0.0.1', port: addr.port, path: '/rest/stream' }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        server.close()
        resolve({
          status: res.statusCode || 0,
          body: Buffer.concat(chunks).toString('utf8'),
          headers: res.headers,
        })
      })
    })
    req.on('error', (err) => { server.close(); reject(err) })
  })
})

test('A: ffmpeg 非 0 退出(如 DNS 解析失败) → 502，不再 200 空 body，且记录 stderr/退出码，信号量释放', async () => {
  const { instance, logs, sem } = buildA('exit-stderr')
  const res = await requestStream(instance)
  assert.equal(res.status, 502, '响应头未发出时应返回 502')
  assert.match(res.body, /Transcode failed/)
  assert.equal(sem.releases, sem.acquires, '信号量应被释放')
  const errLog = logs.error.join('\n')
  assert.match(errLog, /transcode failed/i)
  assert.match(errLog, /exit=1/)
  assert.match(errLog, /Failed to resolve hostname qd-tjwq-person\.tjtele\.com: System error/)
})

test('A: spawn 失败 → 502，日志可观测，信号量释放', async () => {
  const { instance, logs, sem } = buildA('spawn-error')
  const res = await requestStream(instance)
  assert.equal(res.status, 502)
  assert.equal(sem.releases, sem.acquires)
  assert.match(logs.error.join('\n'), /transcode failed.*spawn error.*ENOENT/i)
})

test('A: ffmpeg 首块前就 0 退出 → 502（不得 200 空）', async () => {
  const { instance } = buildA('exit-zero-empty')
  const res = await requestStream(instance)
  assert.equal(res.status, 502)
})

test('A: ffmpeg 迟迟无首块 → 超时失败 502，子进程被清理', async () => {
  const { instance, logs, sem, capture } = buildA('hang')
  const res = await requestStream(instance)
  assert.equal(res.status, 502)
  assert.match(logs.error.join('\n'), /no first chunk in time/i)
  assert.equal(sem.releases, sem.acquires)
  assert.equal(capture.killed, true, '超时后应 kill ffmpeg 进程')
})

test('A: 失败且存在回源降级 → 302 到回源直链，不返回 502', async () => {
  const { instance, logs } = buildA('exit-stderr')
  let fallbackCalls = 0
  const res = await requestStream(instance, async () => { fallbackCalls++; return 'https://platform.example/fallback.mp3' })
  assert.equal(fallbackCalls, 1)
  assert.equal(res.status, 302)
  assert.equal(res.headers.location, 'https://platform.example/fallback.mp3')
  assert.match(logs.warn.join('\n'), /fallback redirect/i)
})

test('A: 回源降级无可用音源 → 502', async () => {
  const { instance } = buildA('exit-stderr')
  const res = await requestStream(instance, async () => null)
  assert.equal(res.status, 502)
})

test('A: 成功路径（首块到达后才写 200）保持正常流式输出', async () => {
  const { instance, logs } = buildA('success')
  const res = await requestStream(instance)
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'audio/mpeg')
  assert.equal(res.body, 'ID3FAKEAUDIO')
  assert.equal(logs.error.length, 0, '成功路径不应有错误日志')
})

// ─────────────────────────────────────────────
// C：转码产物缓存（subsonic.transcode.cacheOutput）与主开关联动
// ─────────────────────────────────────────────
test('C: 三开关全开 → 转码产物落盘缓存（边转边写临时文件，内容完整）并触发登记/上传', async () => {
  const { instance, cacheSaved, logs } = buildA('success', {
    'subsonic.transcode.enabled': true,
    'subsonic.cacheOnPlay': true,
    'subsonic.transcode.cacheOutput': true,
  })
  const ctx = { musicInfo: { id: 'tx_1', name: 'Song', singer: 'S', source: 'tx', songmid: '1' }, quality: '128k', username: 'alice' }
  const res = await requestStream(instance, undefined, ctx)
  assert.equal(res.status, 200)
  assert.equal(res.body, 'ID3FAKEAUDIO')
  await new Promise(r => setTimeout(r, 100))
  assert.equal(cacheSaved.length, 1, '应把转码产物登记为缓存文件')
  assert.equal(cacheSaved[0].quality, '128k')
  assert.equal(cacheSaved[0].username, 'alice')
  assert.equal(cacheSaved[0].format, 'mp3')
  assert.equal(cacheSaved[0].content, 'ID3FAKEAUDIO', '缓存内容应与转码输出一致')
  assert.ok(fs.existsSync(cacheSaved[0].tempPath), '登记时临时文件应已完整写入')
  assert.match(logs.info.join('\n'), /transcode output cached/)
})

test('C: 主开关 cacheOnPlay 关闭时「缓存转码产物」视为不生效（不写临时文件、不登记）', async () => {
  const { instance, cacheSaved } = buildA('success', {
    'subsonic.transcode.enabled': true,
    'subsonic.cacheOnPlay': false,
    'subsonic.transcode.cacheOutput': true,
  })
  const ctx = { musicInfo: { id: 'tx_1', name: 'Song', singer: 'S', source: 'tx', songmid: '1' }, quality: '128k', username: 'alice' }
  const res = await requestStream(instance, undefined, ctx)
  assert.equal(res.status, 200)
  await new Promise(r => setTimeout(r, 100))
  assert.equal(cacheSaved.length, 0, '主开关关闭时不应缓存转码产物')
})

test('C: ffmpeg 失败时清理临时文件，不登记缓存', async () => {
  const { instance, cacheSaved, tmpDir } = buildA('exit-stderr', {
    'subsonic.transcode.enabled': true,
    'subsonic.cacheOnPlay': true,
    'subsonic.transcode.cacheOutput': true,
  })
  const ctx = { musicInfo: { id: 'tx_1', name: 'Song', singer: 'S', source: 'tx', songmid: '1' }, quality: '128k', username: 'alice' }
  const res = await requestStream(instance, undefined, ctx)
  assert.equal(res.status, 502)
  await new Promise(r => setTimeout(r, 50))
  assert.equal(cacheSaved.length, 0)
  assert.equal(fs.readdirSync(tmpDir).filter(f => f.startsWith('.lx-tc-')).length, 0, '失败时临时文件应被清理')
})

// ─────────────────────────────────────────────
// D：/rest/stream 选源优先级（无需转码直接播放优先）
// ─────────────────────────────────────────────
const methodNames = [
  'handleStream', 'isQualityOverCap', 'getRequestedAudioFormat', 'shouldTranscodeFormat', 'getSourceContainer',
  'getCacheProbeOrder', 'isTranscodeCacheOutputEnabled', 'resolveSongMetaOrDefault', 'makeTranscodeRedirectFallback',
  'findLocalCacheInput', 'findOpenlistHit', 'deliverOpenlistStream', 'backfillIntervalFromUrl',
  'resolveTranscodeFallbackUrl', 'resolveHighestQuality', 'transcodeChain', 'scheduleDeliveryCache',
]

type StreamSetup = {
  cache?: (q: string) => any
  openlist?: (q: string, folder: string) => any
  platform?: () => Promise<any>
}

const buildStream = (config: Record<string, any>, setup: StreamSetup) => {
  const methods = methodNames.map(name => {
    const start = source.search(new RegExp('    private (?:async )?' + name + '\\('))
    assert.ok(start >= 0, name + ' exists in the production handler')
    const rest = source.slice(start)
    const end = rest.slice(1).search(/\n    (?:private|public|protected) /)
    assert.ok(end >= 0, name + ' boundary found')
    return rest.slice(0, end + 1)
  }).join('\n')
  const calls: string[] = []
  const downloads: any[] = []
  const harness = `
class Harness {
  constructor() { this.subsonicActiveTasks = new Map() }
  sendError(res, code, message, format, httpStatus = 200) {
    res.statusCode = httpStatus
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ 'subsonic-response': { status: 'failed', error: { code, message } } }))
  }
  resolveStreamUrl(...args) { return platformResolve(...args) }
${methods}
}
globalThis.Harness = Harness
`
  const context = vm.createContext({
    global: { lx: { config } },
    console, URL, URLSearchParams, AbortController, AbortSignal,
    Buffer, setTimeout, clearTimeout, Readable: require('node:stream').Readable,
    pipeline: require('node:stream/promises').pipeline,
    fetch, crypto, fs, path,
    checkCache: (song: any) => setup.cache ? setup.cache(song.quality) : { exists: false },
    getFileName: (mi: any, q: string) => `song-${q}`,
    getSubPath: () => '',
    resolveOpenlistCacheEntry: async (_u: string, folder: string, _base: string, song: any) => setup.openlist ? setup.openlist(song.quality, folder) : null,
    probeAudioUrl: async () => 'ok',
    safeRedirect: (res: any, url: string) => { res.writeHead(302, { Location: url }); res.end() },
    serveCacheFile: (req: any, res: any) => { res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); res.end('CACHE') },
    serveCustomFile: (req: any, res: any) => { res.writeHead(200); res.end('CUSTOM') },
    downloadAndCache: (...args: any[]) => { downloads.push(args); return Promise.resolve() },
    platformResolve: (...args: any[]) => {
      const url = typeof args[1] === 'string' ? args[1] : ''
      calls.push('platformResolve')
      return setup.platform ? setup.platform() : Promise.reject(new Error('no platform'))
    },
    subsonicLog: {
      info: (m: any) => calls.push('log:' + String(m)),
      warn: (m: any) => calls.push('warn:' + String(m)),
      error: (m: any) => calls.push('error:' + String(m)),
      debug: (m: any) => calls.push('debug:' + String(m)),
    },
    isOpenlistCacheFirstEnabled: () => true,
    onExplicitDownload: () => {},
    probeFfmpeg: async () => true,
    getFfmpegPath: () => 'fake-ffmpeg',
    getTranscodeSemaphore: () => ({ acquire: async () => {}, release: () => {} }),
    spawn: () => { throw new Error('ffmpeg should not be spawned when transcodeStream is stubbed') },
    getCacheDir: () => os.tmpdir(),
    saveTranscodedCacheFile: () => null,
    TRANSCODE_FIRST_CHUNK_TIMEOUT_MS: 200,
    TRANSCODE_STDERR_TAIL_MAX: 2048,
    getRadioStation: () => null,
  })
  vm.runInContext(transformSync(harness, { loader: 'ts', format: 'cjs', target: 'node20' }).code, context)
  const h = new (context as any).Harness()
  h.resolveSongMeta = async () => ({ music: { id: 'tx_1', source: 'tx', songmid: '1', name: 'Song', singer: 'S', interval: 180 } })
  h.logSourceError = () => {}
  h.cacheOnlineSong = () => {}
  h.transcodeCalls = [] as any[]
  h.transcodeStream = async (_req: any, res: any, url: string, bitrate: number, _fmt: string, offset: number, target: string, fallback?: () => Promise<boolean>) => {
    h.transcodeCalls.push({ url, bitrate, offset, target })
    if (h.failTranscode) {
      const handled = fallback ? await fallback() : false
      if (handled) return true
      res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('TRANSCODE_FAILED')
      return true
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); res.end('TRANSCODED'); return true
  }
  h.failTranscode = false
  return { h, calls, downloads }
}

const callStream = (h: any, query: string): Promise<{ status: number; headers: any; body: string }> => new Promise((resolve, reject) => {
  const server = http.createServer((req, res) => {
    void h.handleStream(req, res, 'alice', new URL(req.url, 'http://local').searchParams, 'json')
  })
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address() as any
    const req = http.get({ host: '127.0.0.1', port: addr.port, path: '/rest/stream?' + query }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => { server.close(); resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }) })
    })
    req.on('error', (err) => { server.close(); reject(err) })
  })
})

test('D1: OpenList 命中但格式不匹配 → 继续走音乐平台直接播放（不拿 OpenList 文件直接转码）', async () => {
  const { h, calls } = buildStream({
    'subsonic.playCacheFirst': true,
    'subsonic.playCacheFirstUseOpenlist': true,
    'subsonic.openlistDelivery': 'direct',
    'subsonic.transcode.enabled': true,
  }, {
    openlist: () => ({ url: 'https://openlist.example/song.flac', filename: 'song.flac', quality: 'flac' }),
    platform: async () => ({ url: 'https://platform.example/song.mp3', quality: '128k' }),
  })
  const res = await callStream(h, 'id=tx_1&maxBitRate=128&format=mp3')
  assert.equal(res.status, 302)
  assert.equal(res.headers.location, 'https://platform.example/song.mp3')
  assert.ok(calls.includes('platformResolve'), '应查询音乐平台')
  assert.equal(h.transcodeCalls.length, 0, '平台有匹配音源时不得转码')
})

test('D2: 平台无匹配 → 转码层：OpenList 输入失败后逐级回退到平台输入', async () => {
  const { h, calls } = buildStream({
    'subsonic.playCacheFirst': true,
    'subsonic.playCacheFirstUseOpenlist': true,
    'subsonic.openlistDelivery': 'direct',
    'subsonic.transcode.enabled': true,
  }, {
    openlist: () => ({ url: 'https://openlist.example/song.flac', filename: 'song.flac', quality: 'flac' }),
    platform: async () => ({ url: 'https://platform.example/song320.mp3', quality: '320k' }),
  })
  h.failTranscode = true
  const res = await callStream(h, 'id=tx_1&maxBitRate=128&format=mp3')
  assert.equal(res.status, 502, '全部回退失败时 502，绝不 200 空 body')
  assert.deepEqual(h.transcodeCalls.map(c => c.url), ['https://openlist.example/song.flac', 'https://platform.example/song320.mp3'])
  assert.equal(h.transcodeCalls[0].bitrate, 128)
})

test('D3: 转码层第一级成功时不再尝试下级（200 正常转码流）', async () => {
  const { h } = buildStream({
    'subsonic.playCacheFirst': true,
    'subsonic.playCacheFirstUseOpenlist': true,
    'subsonic.transcode.enabled': true,
  }, {
    openlist: () => ({ url: 'https://openlist.example/song.flac', filename: 'song.flac', quality: 'flac' }),
    platform: async () => ({ url: 'https://platform.example/song320.mp3', quality: '320k' }),
  })
  const res = await callStream(h, 'id=tx_1&maxBitRate=128&format=mp3')
  assert.equal(res.status, 200)
  assert.equal(res.body, 'TRANSCODED')
  assert.deepEqual(h.transcodeCalls.map(c => c.url), ['https://openlist.example/song.flac'])
})

test('D4: 本地缓存匹配格式/码率 → 顺位 1 直接播放（不查 OpenList/平台/转码）', async () => {
  const { h, calls } = buildStream({
    'subsonic.playCacheFirst': true,
    'subsonic.playCacheFirstUseOpenlist': true,
    'subsonic.transcode.enabled': true,
  }, {
    cache: (q: string) => q === '128k' ? { exists: true, filename: 'song.mp3', path: '/tmp/song.mp3', folder: 'cache', quality: '128k' } : { exists: false },
    openlist: () => ({ url: 'https://openlist.example/song.flac', filename: 'song.flac', quality: 'flac' }),
    platform: async () => ({ url: 'https://platform.example/song.mp3', quality: '128k' }),
  })
  const res = await callStream(h, 'id=tx_1&maxBitRate=128&format=mp3')
  assert.equal(res.status, 200)
  assert.equal(res.body, 'CACHE')
  assert.equal(calls.filter(c => c === 'platformResolve').length, 0)
  assert.equal(h.transcodeCalls.length, 0)
})

test('D5: timeOffset>0 → 跳过直接播放层，进入转码层（-ss 偏移照旧）', async () => {
  const { h } = buildStream({
    'subsonic.playCacheFirst': true,
    'subsonic.playCacheFirstUseOpenlist': true,
    'subsonic.transcode.enabled': true,
  }, {
    openlist: () => ({ url: 'https://openlist.example/song.flac', filename: 'song.flac', quality: 'flac' }),
    platform: async () => ({ url: 'https://platform.example/song320.mp3', quality: '320k' }),
  })
  const res = await callStream(h, 'id=tx_1&maxBitRate=128&format=mp3&timeOffset=10')
  assert.equal(res.status, 200)
  assert.equal(h.transcodeCalls[0].offset, 10)
})

// ─────────────────────────────────────────────
// E：新开关默认值 / 联动约束
// ─────────────────────────────────────────────
test('E: isTranscodeCacheOutputEnabled 仅在 转码 + cacheOnPlay + cacheOutput 三者全开时生效', () => {
  const cases: Array<[Record<string, any>, boolean]> = [
    [{ 'subsonic.transcode.enabled': true, 'subsonic.cacheOnPlay': true, 'subsonic.transcode.cacheOutput': true }, true],
    [{ 'subsonic.transcode.enabled': true, 'subsonic.cacheOnPlay': false, 'subsonic.transcode.cacheOutput': true }, false],
    [{ 'subsonic.transcode.enabled': true, 'subsonic.cacheOnPlay': true, 'subsonic.transcode.cacheOutput': false }, false],
    [{ 'subsonic.transcode.enabled': false, 'subsonic.cacheOnPlay': true, 'subsonic.transcode.cacheOutput': true }, false],
    [{}, false],
  ]
  for (const [cfg, expected] of cases) {
    const { instance } = buildA('success', cfg)
    assert.equal(instance.isTranscodeCacheOutputEnabled(), expected, JSON.stringify(cfg))
  }
})

test('E: 开关默认关闭、已移除 preferPlatform；配置/保存白名单/api 暴露/前端均含联动约束', () => {
  const configJs = fs.readFileSync(path.resolve('config.js'), 'utf8')
  const defaultConfigTs = fs.readFileSync(path.resolve('src/defaultConfig.ts'), 'utf8')
  const serverTs = fs.readFileSync(path.resolve('src/server/server.ts'), 'utf8')
  const typesTs = fs.readFileSync(path.resolve('src/types/config.d.ts'), 'utf8')
  const appJs = fs.readFileSync(path.resolve('public/app.js'), 'utf8')
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8')

  assert.match(configJs, /"subsonic\.transcode\.cacheOutput": false/)
  assert.match(defaultConfigTs, /'subsonic\.transcode\.cacheOutput': false/)
  assert.match(typesTs, /'subsonic\.transcode\.cacheOutput'\?: boolean/)
  assert.ok(!configJs.includes('preferPlatform'), 'preferPlatform 开关应已移除')
  assert.ok(!defaultConfigTs.includes('preferPlatform'))
  assert.ok(!typesTs.includes('preferPlatform'))
  assert.ok(!serverTs.includes('preferPlatform'))
  assert.ok(!source.includes('preferPlatform'))

  // /api/config 暴露：受 subsonic.cacheOnPlay 主开关约束
  assert.ok(serverTs.includes(`'subsonic.transcode.cacheOutput': global.lx.config['subsonic.cacheOnPlay'] === true && global.lx.config['subsonic.transcode.cacheOutput'] === true`))
  // 保存白名单：联动约束 + 主开关关闭时归零
  assert.ok(serverTs.includes(`newConfig['subsonic.transcode.cacheOutput'] === true\n                  && global.lx.config['subsonic.cacheOnPlay'] === true`))
  assert.ok(serverTs.includes(`if (global.lx.config['subsonic.cacheOnPlay'] !== true && global.lx.config['subsonic.transcode.cacheOutput'] === true)`))
  // 前端：读取/保存/校验/UI 联动
  assert.ok(indexHtml.includes('name="subsonic.transcode.cacheOutput"'))
  assert.ok(appJs.includes(`'subsonic.transcode.cacheOutput': formData.get('subsonic.cacheOnPlay') === 'on' && formData.get('subsonic.transcode.cacheOutput') === 'on'`))
  assert.ok(appJs.includes(`config['subsonic.transcode.cacheOutput'] && !config['subsonic.cacheOnPlay']`))
})