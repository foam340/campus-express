const config = require('../config/index')
const session = require('./session')

const MAX_UPLOAD_BYTES = 1024 * 1024 // 1MB\uff0c\u8d85\u8fc7\u6b64\u5927\u5c0f\u5148\u538b\u7f29\u518d\u4e0a\u4f20

/**
 * \u83b7\u53d6\u6587\u4ef6\u5927\u5c0f
 */
function getFileSize(filePath) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().getFileInfo({
      filePath,
      success: info => resolve(info.size),
      fail: reject
    })
  })
}

/**
 * \u538b\u7f29\u56fe\u7247\u81f3\u76ee\u6807\u4f53\u79ef\u4ee5\u5185
 */
function compressIfNeeded(filePath) {
  return getFileSize(filePath).then(size => {
    if (size <= MAX_UPLOAD_BYTES) return filePath
    // \u56fe\u7247\u8fc7\u5927\uff0c\u538b\u7f29
    return new Promise((resolve, reject) => {
      wx.compressImage({
        src: filePath,
        quality: 60,
        compressedWidth: 1600,
        success: res => resolve(res.tempFilePath),
        fail: () => resolve(filePath) // \u538b\u7f29\u5931\u8d25\u7528\u539f\u56fe
      })
    })
  })
}

function uploadImage(filePath, kind, check = () => {}) {
  return compressIfNeeded(filePath).then(compressedPath => {
    return new Promise((resolve, reject) => {
      check()
      const token = session.getAccessToken()
      if (!token) return reject(new Error('\u8bf7\u5148\u767b\u5f55\u5c0f\u7a0b\u5e8f'))
      const target = kind === 'delivery' ? 'delivery' : 'pickup'
      wx.uploadFile({
        url: `${String(config.apiBaseUrl || '').replace(/\/$/, '')}/mini/uploads/${target}`,
        filePath: compressedPath,
        name: 'file',
        header: { Authorization: `Bearer ${token}` },
        timeout: 30000,
        success(result) {
          try {
            const payload = JSON.parse(result.data || '{}')
            if (result.statusCode >= 200 && result.statusCode < 300 && Number(payload.code) === 0 && payload.data && payload.data.uploadId) {
              resolve(payload.data.uploadId)
            } else reject(new Error(payload.message || '\u56fe\u7247\u4e0a\u4f20\u5931\u8d25'))
          } catch (error) { reject(new Error('\u56fe\u7247\u4e0a\u4f20\u54cd\u5e94\u5f02\u5e38')) }
        },
        fail(error) { reject(new Error(error && error.errMsg || '\u56fe\u7247\u4e0a\u4f20\u5931\u8d25')) }
      })
    })
  })
}

// 批量上传逐件结算：单张失败不再让整批作废，也不影响其余文件继续上传。
// 返回与 paths 对齐的 results（失败位为空串）和 failures（{ index, key, message }）。
// 旧实现把成功 ID 困在局部数组里，一张失败整批重传——order-cleanup.js 记录的
// 2026-09-21 孤儿送达图 1338 张 / 647MB 与此机制相关，这里只改结果收集方式，不动并发与压缩。
function uploadFiles(filePaths, uploader, concurrency) {
  const paths = Array.isArray(filePaths) ? filePaths.filter(Boolean) : []
  const results = new Array(paths.length).fill('')
  const failures = []
  if (!paths.length) return Promise.resolve({ results, failures })
  const workerCount = Math.min(paths.length, Math.max(1, Number(concurrency) || 3))
  let nextIndex = 0

  function worker() {
    if (nextIndex >= paths.length) return Promise.resolve()
    const index = nextIndex
    nextIndex += 1
    // Promise.resolve().then 包一层：uploader 同步抛错也进入失败收集，而不是打断整个批次。
    return Promise.resolve().then(() => uploader(paths[index])).then(uploadId => {
      if (!uploadId) throw new Error('图片上传失败')
      results[index] = uploadId
    }).catch(error => {
      failures.push({ index, key: paths[index], message: String(error && error.message || '图片上传失败') })
    }).then(worker)
  }

  return Promise.all(Array.from({ length: workerCount }, worker)).then(() => ({ results, failures }))
}

// 只在同一表单/送达动作内复用未绑定的凭证。退出和账号切换会使在途结果失效。
const UPLOAD_SCOPES = Object.freeze({ pickup: 'pickup', delivery: 'delivery' })
let accountGeneration = 0

function openUploadSession(scope) {
  return { scope, generation: accountGeneration, closed: false, cache: new Map(), inflight: Promise.resolve(), submission: null, pending: null }
}

function assertUploadSession(session, scope) {
  if (!session || session.scope !== scope || session.closed || session.generation !== accountGeneration) {
    const error = new Error('页面或账号已变更，请重新操作')
    error.code = 'UPLOAD_SESSION_CLOSED'
    throw error
  }
}

function createUploadSession(session, filePaths, uploader, concurrency) {
  const check = () => assertUploadSession(session, session.scope)
  const attempt = session.inflight.then(() => {
    check()
    return runSessionUpload(session, filePaths, uploader, concurrency, check)
  })
  session.inflight = attempt.catch(() => {})
  return attempt
}

function runSessionUpload(session, filePaths, uploader, concurrency, check) {
  const paths = (Array.isArray(filePaths) ? filePaths : []).filter(Boolean)
  // 同一路径可能被选到两件中，仍给每一件独立的 uploadId。
  const occurrences = new Map()
  const keys = paths.map(path => {
    const occurrence = (occurrences.get(path) || 0) + 1
    occurrences.set(path, occurrence)
    return JSON.stringify([path, occurrence])
  })
  const keySet = new Set(keys)
  for (const key of [...session.cache.keys()]) {
    if (!keySet.has(key)) session.cache.delete(key)
  }
  const results = new Array(paths.length).fill('')
  const pending = []
  keys.forEach((key, index) => {
    const cached = session.cache.get(key)
    if (cached) results[index] = cached
    else pending.push(index)
  })
  if (!pending.length) return Promise.resolve({ results, failures: [] })
  return uploadFiles(pending.map(index => paths[index]), path => { check(); return uploader(path, check) }, concurrency).then(({ results: ids, failures }) => {
    check()
    pending.forEach((pathIndex, position) => {
      const uploadId = ids[position]
      if (!uploadId) return
      results[pathIndex] = uploadId
      session.cache.set(keys[pathIndex], uploadId)
    })
    if (failures.length) {
      // 部分失败：成功的 ID 留在会话里供下次补传；错误带上首条原因，页面沿用现有 toast。
      const error = new Error(failures[0].message || '图片上传失败')
      error.code = 'PARTIAL_UPLOAD_FAILED'
      error.ids = results.slice()
      error.failed = failures.map(item => ({ index: pending[item.index], key: paths[pending[item.index]], message: item.message }))
      throw error
    }
    return { results, failures: [] }
  })
}

function closeUploadSession(session) {
  if (!session) return
  session.closed = true
  session.cache.clear()
  session.pending = null
}
function resetUploadSessions() { accountGeneration += 1 }

function uploadPickup(filePath, check) { return uploadImage(filePath, 'pickup', check) }
function uploadDelivery(filePath, check) { return uploadImage(filePath, 'delivery', check) }

module.exports = { uploadPickup, uploadDelivery, openUploadSession, createUploadSession, assertUploadSession, closeUploadSession, resetUploadSessions, UPLOAD_SCOPES }
