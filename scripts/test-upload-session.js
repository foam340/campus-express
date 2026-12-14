// 走实际上传、订单 API 封装与可控网络桩，覆盖凭证生命周期和最终写入重放。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.resolve(__dirname, '..')
function load(file, dependencies, globals = {}) {
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), {
    module, exports: module.exports, console, setTimeout, clearTimeout, ...globals,
    require(name) {
      if (Object.hasOwn(dependencies, name)) return dependencies[name]
      throw new Error(`Unexpected dependency: ${name}`)
    }
  }, { filename: file })
  return module.exports
}
const tick = () => new Promise(resolve => setImmediate(resolve))
// vm.runInNewContext 产出的数组原型属于 vm realm，与测试 realm 的 deepStrictEqual 不兼容，先归一化。
const plain = value => JSON.parse(JSON.stringify(value))

// 可编程 wx.uploadFile：behaviors 按本地临时路径给出返回 uploadId 或抛错的函数。
// 测试文件大小恒为 100B（≤1MB），不会触发压缩，上传收到的就是原始临时路径。
const wxStub = {
  getFileSystemManager: () => ({ getFileInfo: ({ success }) => success({ size: 100 }) }),
  compressImage: ({ success }) => success({ tempFilePath: 'compressed-unexpected' }),
  uploadFile: () => { throw new Error('wx.uploadFile must be configured per scenario') }
}

function configureWxUpload(behaviors) {
  const realUploads = []
  wxStub.uploadFile = options => {
    realUploads.push(options.filePath)
    const behavior = behaviors.get(options.filePath) || (() => { throw new Error('图片上传失败') })
    let outcome
    try { outcome = behavior() } catch (error) {
      // 同步抛错不能交给 Promise.resolve（Error 会被当成成功值），直接走 fail。
      options.fail && options.fail({ errMsg: error.message })
      return
    }
    Promise.resolve(outcome).then(value => {
      options.success({ statusCode: 200, data: JSON.stringify({ code: 0, data: { uploadId: value } }) })
    }, error => {
      options.fail && options.fail({ errMsg: error.message })
    })
  }
  return realUploads
}

const sessionDeps = { '../config/index': {}, './session': { getAccessToken: () => 'test-token' } }

function harness(respond, globals = {}, storage = new Map()) {
  const upload = load('utils/upload.js', sessionDeps, { wx: wxStub })
  const posts = []
  const api = load('utils/order-api.js', {
    './upload': upload,
    './store': { getUser: () => ({ id: 'fixture' }) },
    './request': { request: async options => {
      options.checkContext?.()
      posts.push(plain(options))
      return respond ? respond(options) : { order: { id: `order-${posts.length}` } }
    } },
    '../config/index': {}, '../config/constants': { BUSINESS: { maxUploadImages: 9 }, CAMPUSES: ['nanhai'] }
  }, { wx: { getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value), removeStorageSync: key => storage.delete(key) }, ...globals })
  return { api, upload, posts }
}
const express = (...paths) => ({ items: paths.map(image => ({ image, scope: 'campus', size: 'small' })) })
const httpError = (code, statusCode) => Object.assign(new Error(code), { code, statusCode })

async function testPartialRetry() {
  let finishA, b = 0
  const uploaded = configureWxUpload(new Map([
    ['a', () => new Promise(resolve => { finishA = resolve })],
    ['b', () => { if (++b === 1) throw new Error('网络中断'); return 'id-b' }]
  ]))
  const { api, posts } = harness()
  const form = api.openUploadSession('pickup')
  const first = api.createOrder(express('a', 'b'), form)
  let settled = false
  const failed = first.catch(error => { settled = true; return error })
  await tick()
  assert.equal(settled, false, 'Wait for successful late worker even after another fails')
  assert.strictEqual(api.createOrder(express('a', 'b'), form), first, 'Double click shares one submit')
  finishA('id-a')
  assert.equal((await failed).code, 'PARTIAL_UPLOAD_FAILED')
  assert.equal(posts.length, 0)
  await api.createOrder(express('a', 'b'), form)
  assert.deepEqual(uploaded, ['a', 'b', 'b'])
  assert.deepEqual(posts[0].data.items.map(item => item.uploadId), ['id-a', 'id-b'])
}

async function testFoodMultiImageRetry() {
  let retries = 0
  const uploaded = configureWxUpload(new Map([
    ['first', () => 'food-image-1'],
    ['second', () => { if (++retries === 1) throw new Error('network interrupted'); return 'food-image-2' }]
  ]))
  const { api, posts } = harness()
  const form = api.openUploadSession('pickup')
  const food = { pickupPoint: 'north_gate', pickupImages: ['first', 'second'], quotedTotal: '3.50', noUpstairs: true }
  await assert.rejects(api.createFoodOrder(food, form), { code: 'PARTIAL_UPLOAD_FAILED' })
  assert.equal(posts.length, 0)
  await api.createFoodOrder(food, form)
  assert.deepEqual(uploaded, ['first', 'second', 'second'])
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].data.uploadIds, ['food-image-1', 'food-image-2'])
  assert.equal(Object.hasOwn(posts[0].data, 'uploadId'), false, 'Old servers must not silently drop the extra image')
  assert.equal(posts[0].data.quotedTotal, 3.5)
  assert.equal(posts[0].data.noUpstairs, true)
}

async function testPayloadAndScope() {
  let id = 0
  const uploaded = configureWxUpload(new Map([['pic', () => `id-${++id}`]]))
  const { api, posts } = harness()
  await api.createFoodOrder({ pickupPoint: 'north_gate', pickupImage: 'pic' }, api.openUploadSession('pickup'))
  assert.equal(posts[0].data.uploadId, 'id-1')
  assert.equal(posts[0].data.noUpstairs, false)
  await api.createOrder({ images: ['pic'] }, api.openUploadSession('pickup'))
  assert.deepEqual(posts[1].data.uploadIds, ['id-2'])
  const form = api.openUploadSession('pickup')
  await api.createOrder(express('pic', 'pic'), form)
  assert.deepEqual(posts[2].data.items.map(item => item.uploadId), ['id-3', 'id-4'])
  await api.createOrder(express('pic'), form)
  assert.equal(posts[3].data.items[0].uploadId, 'id-5', 'Success clears bound IDs')
  await api.updateRiderStatus('A', 'delivered', ['pic'], api.openUploadSession('delivery'))
  await api.updateRiderStatus('B', 'delivered', ['pic'], api.openUploadSession('delivery'))
  assert.deepEqual(posts.slice(-2).map(post => post.data.deliveryUploadIds), [['id-6'], ['id-7']])
  assert.equal(uploaded.length, 7)
}

async function testInvalidAndUncertain() {
  let posted = 0, id = 0
  const uploaded = configureWxUpload(new Map([['pic', () => `id-${++id}`]]))
  const { api, posts } = harness(() => {
    posted++
    if (posted === 1) throw httpError('PICKUP_UPLOAD_INVALID', 400)
    if (posted === 2) throw new Error('服务端已建单，响应丢失')
    if (posted === 3) throw httpError('IDEMPOTENCY_IN_PROGRESS', 409)
    return { order: { id: 'original-order' } }
  })
  const form = api.openUploadSession('pickup')
  await assert.rejects(api.createOrder(express('pic'), form), { code: 'PICKUP_UPLOAD_INVALID' })
  await assert.rejects(api.createOrder(express('pic'), form), { code: 'SUBMISSION_RESULT_UNKNOWN' })
  await assert.rejects(api.createOrder({ ...express('pic'), note: 'new' }, form), { code: 'SUBMISSION_RESULT_UNKNOWN' })
  await assert.rejects(api.createOrder(express('pic'), form), { code: 'SUBMISSION_RESULT_UNKNOWN' })
  assert.equal((await api.createOrder(express('pic'), form)).id, 'original-order')
  assert.deepEqual(uploaded, ['pic', 'pic'])
  assert.notEqual(posts[0].idempotencyKey, posts[1].idempotencyKey)
  assert.deepEqual(posts.slice(2), [posts[1], posts[1]], 'Replay uses the original key and payload')
}

async function testUncertainExpiryAndInvalidReplay() {
  let now = 0
  const uploads = configureWxUpload(new Map([['pic', () => 'proof']]))
  const { api, posts } = harness(() => {
    if (posts.length === 1 || posts.length === 3) throw new Error('timeout after submit')
    throw httpError('DELIVERY_UPLOAD_INVALID', 400)
  }, { Date: { now: () => now } })
  const form = api.openUploadSession('delivery')
  const submit = session => api.updateRiderStatus('A', 'delivered', ['pic'], session)
  await assert.rejects(submit(form), { code: 'SUBMISSION_RESULT_UNKNOWN' })
  await assert.rejects(submit(form), { code: 'SUBMISSION_RESULT_UNKNOWN' })
  assert.deepEqual(posts[0], posts[1])
  await assert.rejects(submit(form), { code: 'SUBMISSION_RESULT_UNKNOWN' })
  assert.equal(posts.length, 2, 'Invalid attached upload after an uncertain result cannot trigger a fresh submission')
  const next = api.openUploadSession('delivery')
  await assert.rejects(submit(next), { code: 'SUBMISSION_RESULT_UNKNOWN' })
  now += 4 * 60 * 1000
  await assert.rejects(submit(next), { code: 'SUBMISSION_RESULT_UNKNOWN' })
  assert.equal(posts.length, 3, 'Never replay beyond the safe window')
  assert.deepEqual(uploads, ['pic', 'pic'])
}

async function testClosedAndSwitched() {
  let release
  const uploads = configureWxUpload(new Map([['late', () => new Promise(resolve => { release = resolve })], ['next', () => 'fresh']]))
  const { api, posts } = harness()
  for (const invalidate of [form => api.closeUploadSession(form), () => api.resetUploadSessions()]) {
    const form = api.openUploadSession('delivery')
    const pending = api.updateRiderStatus('A', 'delivered', ['late'], form)
    const rejection = assert.rejects(pending, { code: 'UPLOAD_SESSION_CLOSED' })
    await tick()
    invalidate(form)
    release('stale')
    await rejection
    await assert.rejects(api.updateRiderStatus('A', 'delivered', ['next'], form), { code: 'UPLOAD_SESSION_CLOSED' })
  }
  assert.equal(posts.length, 0)
  await api.updateRiderStatus('B', 'delivered', ['next'], api.openUploadSession('delivery'))
  assert.deepEqual(uploads, ['late', 'late', 'next'])
  assert.deepEqual(posts[0].data.deliveryUploadIds, ['fresh'])
}

async function testDeliveryPartialRetry() {
  let second = 0
  const uploads = configureWxUpload(new Map([['a', () => 'proof-a'], ['b', () => {
    if (++second === 1) throw new Error('failed')
    return 'proof-b'
  }]]))
  const { api, posts } = harness()
  const form = api.openUploadSession('delivery')
  await assert.rejects(api.updateRiderStatus('A', 'delivered', ['a', 'b'], form), { code: 'PARTIAL_UPLOAD_FAILED' })
  await api.updateRiderStatus('A', 'delivered', ['a', 'b'], form)
  assert.deepEqual(uploads, ['a', 'b', 'b'])
  assert.deepEqual(posts[0].data.deliveryUploadIds, ['proof-a', 'proof-b'])
}

async function testPickupReviewSurvivesReopen() {
  const storage = new Map()
  let now = 10_000
  const clock = { Date: { now: () => now } }
  const uploads = configureWxUpload(new Map([['pic', () => 'proof']]))
  const first = harness(() => { throw new Error('committed, response lost') }, clock, storage)
  const form = first.api.openUploadSession('pickup')
  await assert.rejects(first.api.createFoodOrder({ pickupPoint: 'north_gate', pickupImage: 'pic' }, form), { code: 'SUBMISSION_RESULT_UNKNOWN' })
  first.api.closeUploadSession(form)
  const reopened = harness(undefined, clock, storage)
  await assert.rejects(reopened.api.createOrder(express('pic'), reopened.api.openUploadSession('pickup')), { code: 'PICKUP_REVIEW_REQUIRED' })
  assert.equal(reopened.posts.length, 0)
  assert.deepEqual(uploads, ['pic'])
  const pending = reopened.api.getPendingPickupReview()
  assert.equal(reopened.api.confirmPickupReview(pending.requestKey), false)
  now += 5 * 60 * 1000
  assert.equal(reopened.api.confirmPickupReview(pending.requestKey), true)
  await reopened.api.createOrder(express('pic'), reopened.api.openUploadSession('pickup'))
  assert.equal(reopened.posts.length, 1)
  assert.equal(reopened.api.getPendingPickupReview(), null)
}

async function main() {
  await testPickupReviewSurvivesReopen()
  await testPartialRetry()
  await testPayloadAndScope()
  await testFoodMultiImageRetry()
  await testInvalidAndUncertain()
  await testUncertainExpiryAndInvalidReplay()
  await testClosedAndSwitched()
  await testDeliveryPartialRetry()
  console.log('Upload sessions: form/account isolation, late workers, food and legacy payloads, partial retry and idempotent replay passed.')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
