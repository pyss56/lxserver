import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { syncLog } from '@/utils/log4js'
import { ScheduledTask, TaskExecutionResult } from './types'
import { downloadScript } from '../sources/customSourceHandlers'
import { extractMetadata, loadUserApi, initUserApis, clearApiStatus } from '../sources/userApi'

export const TASK_ID = 'custom_source_autoupdate'
export const TASK_NAME = '自定义音源自动更新'

/**
 * 解析版本字符串为可比较的数字元组
 * 如 "v8.2" → [8, 2], "1.10.3" → [1, 10, 3]
 * 解析失败则返回 null
 */
function parseVersion(v: string | undefined | null): number[] | null {
  if (!v) return null
  const cleaned = String(v).replace(/^[vV]/, '').trim()
  if (!cleaned) return null
  const parts = cleaned.split(/[.\-_+]/).map(p => {
    const m = p.match(/^\d+/)
    return m ? parseInt(m[0], 10) : 0
  })
  if (parts.length === 0 || parts.every(n => isNaN(n))) return null
  return parts
}

function compareVersions(a: string | undefined, b: string | undefined): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return 0 // 无法解析时视为相同，交给 hash 对比兜底
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const na = pa[i] ?? 0
    const nb = pb[i] ?? 0
    if (na > nb) return 1
    if (na < nb) return -1
  }
  return 0
}

function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf-8').digest('hex')
}

/**
 * 从当前用户列表 + _open 目录遍历所有可能的音源归属目录
 */
function collectOwnerDirs(): { owner: string; dirName: string }[] {
  const dirs: { owner: string; dirName: string }[] = []
  const seen = new Set<string>()

  // open 源（始终包含）
  dirs.push({ owner: 'open', dirName: '_open' })
  seen.add('_open')

  // 从全局用户配置收集
  if (Array.isArray(global.lx?.config?.users)) {
    for (const u of global.lx.config.users) {
      if (u && u.name && !seen.has(u.name)) {
        dirs.push({ owner: u.name, dirName: u.name })
        seen.add(u.name)
      }
    }
  }

  return dirs
}

interface UpdateResult {
  name: string
  owner: string
  id: string
  status: 'updated' | 'skipped' | 'failed' | 'disabled'
  reason?: string
  oldVersion?: string
  newVersion?: string
}

/**
 * 对单个自定义源执行安全的自动更新流程
 * 复用与 HTTP handleUpdate 完全一致的校验链路（下载 → 元数据解析 → 脚本加载校验 → 安全替换）
 */
async function autoUpdateOneSource(
  owner: string,
  dirPath: string,
  source: any
): Promise<UpdateResult> {
  const sourceId = source.id
  const sourceUrl = source.sourceUrl
  const sourceName = source.name || sourceId

  const scriptPath = path.join(dirPath, sourceId)
  const metaPath = path.join(dirPath, 'sources.json')

  // 基础守卫
  if (!sourceUrl || typeof sourceUrl !== 'string' || !sourceUrl.trim()) {
    return { name: sourceName, owner, id: sourceId, status: 'skipped', reason: '无 sourceUrl' }
  }
  if (!fs.existsSync(scriptPath)) {
    return { name: sourceName, owner, id: sourceId, status: 'skipped', reason: '脚本文件缺失' }
  }

  // 如果源本身是禁用的，也执行更新（更新完后保持禁用状态），确保下次启用时就是最新版
  // 但允许通过配置跳过禁用源
  const skipDisabled = global.lx?.config?.['customSourceAutoUpdate.skipDisabled'] === true
  if (!source.enabled && skipDisabled) {
    return { name: sourceName, owner, id: sourceId, status: 'disabled' }
  }

  // 第一步：下载远程脚本
  let remoteContent: string
  try {
    remoteContent = await downloadScript(sourceUrl.trim())
    if (!remoteContent || remoteContent.trim().length === 0) {
      throw new Error('下载内容为空')
    }
  } catch (err: any) {
    return { name: sourceName, owner, id: sourceId, status: 'failed', reason: `下载失败: ${err.message}` }
  }

  // 快速对比：hash 相同 → 跳过
  let localContent: string
  try {
    localContent = fs.readFileSync(scriptPath, 'utf-8')
  } catch {
    localContent = ''
  }
  if (sha256(localContent) === sha256(remoteContent)) {
    return { name: sourceName, owner, id: sourceId, status: 'skipped', reason: 'hash 相同' }
  }

  // 第二步：解析元数据
  let remoteMeta: any
  try {
    remoteMeta = extractMetadata(remoteContent)
  } catch (err: any) {
    return { name: sourceName, owner, id: sourceId, status: 'failed', reason: `元数据解析失败: ${err.message}` }
  }

  // 版本号对比（hash 不同但版本号相同视为有更新，仍然执行替换）
  const versionCmp = compareVersions(source.version, remoteMeta.version)
  const oldVersion = source.version
  const newVersion = remoteMeta.version || source.version

  // 第三步：安全校验 —— 与 handleUpdate 完全一致
  let validationResult: any
  try {
    validationResult = await loadUserApi({
      id: 'temp_autoupdate_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
      script: remoteContent,
      enabled: false,
      allowUnsafeVM: !!source.allowUnsafeVM,
      ...remoteMeta,
      owner: 'temp'
    } as any)
  } catch (err: any) {
    return { name: sourceName, owner, id: sourceId, status: 'failed', reason: `脚本校验异常: ${err.message}` }
  }

  // 安全校验：新脚本是否需要不安全 VM 模式
  if (validationResult.requireUnsafe && !source.allowUnsafeVM) {
    if (!global.lx.config['system.allowUnsafeVM']) {
      return { name: sourceName, owner, id: sourceId, status: 'failed', reason: '新脚本需要 VM 模式但系统已禁用' }
    }
    // 系统允许 VM 但源本身未开启：保守起见不自动升级（避免静默引入安全风险）
    return { name: sourceName, owner, id: sourceId, status: 'failed', reason: '新脚本需要 VM 模式但该源未授权 unsafe 模式' }
  }

  if (!validationResult.success) {
    return {
      name: sourceName, owner, id: sourceId, status: 'failed',
      reason: `加载校验失败: ${validationResult.error || '未知错误'}`
    }
  }

  const apiSources = validationResult.apiInstance?.info?.sources || {}
  const supportedSources = Object.keys(apiSources)
  if (supportedSources.length === 0) {
    return { name: sourceName, owner, id: sourceId, status: 'failed', reason: '新脚本未注册任何音源' }
  }

  // 第四步：全部校验通过，执行替换
  try {
    fs.writeFileSync(scriptPath, remoteContent, 'utf-8')
  } catch (err: any) {
    return { name: sourceName, owner, id: sourceId, status: 'failed', reason: `写入文件失败: ${err.message}` }
  }

  // 更新 sources.json 元数据
  try {
    if (fs.existsSync(metaPath)) {
      const sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      const found = sources.find((s: any) => s.id === sourceId)
      if (found) {
        found.name = remoteMeta.name || found.name
        found.version = remoteMeta.version || found.version
        found.author = remoteMeta.author || found.author
        found.description = remoteMeta.description || found.description
        found.homepage = remoteMeta.homepage || found.homepage
        found.size = Buffer.byteLength(remoteContent, 'utf-8')
        found.supportedSources = supportedSources
        found.uploadTime = new Date().toISOString()
        found.sourceUrl = sourceUrl
        fs.writeFileSync(metaPath, JSON.stringify(sources, null, 2))
      }
    }
  } catch (err: any) {
    syncLog.warn(`[自定义源自动更新] 更新 ${sourceName} 的 sources.json 失败: ${err.message}`)
  }

  // 清除旧运行时状态并重新加载
  clearApiStatus(owner, sourceId)

  return {
    name: sourceName, owner, id: sourceId,
    status: 'updated',
    oldVersion, newVersion,
    reason: versionCmp < 0 ? `版本: ${oldVersion} → ${newVersion}` : '内容已变化'
  }
}

/**
 * 遍历所有用户的 sources.json 执行自动更新
 */
export async function autoUpdateAllCustomSources(): Promise<{
  total: number
  updated: UpdateResult[]
  failed: UpdateResult[]
  skipped: UpdateResult[]
  details: UpdateResult[]
}> {
  const dataPath = process.env.DATA_PATH || path.join(process.cwd(), 'data')
  const sourceRoot = path.join(dataPath, 'users', 'source')

  const owners = collectOwnerDirs()
  const allResults: UpdateResult[] = []

  for (const { owner, dirName } of owners) {
    const dirPath = path.join(sourceRoot, dirName)
    const metaPath = path.join(dirPath, 'sources.json')

    if (!fs.existsSync(metaPath)) continue

    let sources: any[]
    try {
      sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
    } catch (err: any) {
      syncLog.warn(`[自定义源自动更新] 读取 ${owner} 的 sources.json 失败: ${err.message}`)
      continue
    }

    for (const source of sources) {
      const result = await autoUpdateOneSource(owner, dirPath, source)
      allResults.push(result)

      switch (result.status) {
        case 'updated':
          syncLog.info(`[自定义源自动更新] ✓ [${owner}] ${result.name} ${result.reason || ''}`)
          break
        case 'failed':
          syncLog.warn(`[自定义源自动更新] ✗ [${owner}] ${result.name}: ${result.reason}`)
          break
        case 'skipped':
          // DEBUG 级别输出，避免刷屏
          if (global.lx?.config?.['debug.enabled']) {
            syncLog.info(`[自定义源自动更新] - [${owner}] ${result.name}: ${result.reason}`)
          }
          break
      }
    }
  }

  // 执行完所有更新后，批量重载所有变更过的 owner
  const updatedOwners = new Set<string>()
  for (const r of allResults) {
    if (r.status === 'updated') updatedOwners.add(r.owner)
  }
  for (const owner of updatedOwners) {
    try {
      await initUserApis(owner)
    } catch (err: any) {
      syncLog.warn(`[自定义源自动更新] 重载 ${owner} 失败: ${err.message}`)
    }
  }

  const updated = allResults.filter(r => r.status === 'updated')
  const failed = allResults.filter(r => r.status === 'failed')
  const skipped = allResults.filter(r => r.status === 'skipped' || r.status === 'disabled')

  return {
    total: allResults.length,
    updated, failed, skipped,
    details: allResults
  }
}

/**
 * 从全局配置读取任务的 intervalMs 和 enabled
 * 支持三个配置项（都有默认值）：
 *   customSourceAutoUpdate.enable       默认 true
 *   customSourceAutoUpdate.interval     默认 1d
 *   customSourceAutoUpdate.skipDisabled 默认 false
 */
function loadTaskConfig(): { intervalMs: number; enabled: boolean } {
  let intervalMs = 24 * 60 * 60 * 1000 // 默认 24 小时
  let enabled = true

  const rawInterval = global.lx?.config?.['customSourceAutoUpdate.interval']
  if (typeof rawInterval === 'number' && rawInterval > 0) {
    intervalMs = rawInterval
  } else if (typeof rawInterval === 'string' && rawInterval.trim()) {
    // 轻量解析 '1d'、'6h'、'30m' 等格式
    const match = rawInterval.toLowerCase().trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/)
    if (match) {
      const count = parseFloat(match[1])
      const unit = match[2]
      const multipliers: Record<string, number> = {
        ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000
      }
      intervalMs = Math.max(30_000, count * multipliers[unit])
    }
  }

  const enabledCfg = global.lx?.config?.['customSourceAutoUpdate.enable']
  if (typeof enabledCfg === 'boolean') enabled = enabledCfg

  return { intervalMs, enabled }
}

/**
 * 创建 ScheduledTask 实例（供 scheduler 注册）
 */
export const createCustomSourceUpdateTask = (): ScheduledTask => {
  const config = loadTaskConfig()

  return {
    id: TASK_ID,
    name: TASK_NAME,
    intervalMs: config.intervalMs,
    enabled: config.enabled,
    isRunning: false,
    run: async (): Promise<TaskExecutionResult> => {
      const res = await autoUpdateAllCustomSources()
      return {
        taskId: TASK_ID,
        timestamp: Date.now(),
        success: res.failed.length === 0 || res.updated.length > 0,
        message: `扫描 ${res.total} 个自定义源，自动更新 ${res.updated.length} 个，失败 ${res.failed.length} 个，跳过 ${res.skipped.length} 个`,
        details: {
          updated: res.updated.map(r => ({ name: r.name, owner: r.owner, reason: r.reason })),
          failed: res.failed.map(r => ({ name: r.name, owner: r.owner, reason: r.reason })),
          skippedCount: res.skipped.length,
        }
      }
    }
  }
}
