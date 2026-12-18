const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.resolve(__dirname, '..')
function load(file, dependencies, globals = {}) {
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), {
    module, exports: module.exports, console, ...globals,
    require(name) {
      if (Object.hasOwn(dependencies, name)) return dependencies[name]
      throw new Error(`Unexpected dependency: ${name}`)
    }
  }, { filename: file })
  return module.exports
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const uploadId = 'delivery-fixture-0001'
const newAppId = 'wx000000000000ff01'

function backend(orderType = 'express', campus = 'nanhai', restrictedCampuses = []) {
  const routes = new Map(), statements = [], keys = new Map()
  const state = {
    order: { id: 'DELIVERY-FIXTURE', user_id: 99, rider_id: 2, campus, order_type: orderType,
      status: 'accepted', building: '1', room: '101', original_price: 5, paid_amount: 4,
      rider_income: 4.5, accepted_at: '2026-11-20 10:00:00', deadline_at: '2026-11-20 15:00:00' },
    uploads: [{ id: uploadId, user_id: 1, kind: 'delivery', status: 'uploaded' }], attachments: [], transfers: []
  }
  const db = { async execute(sql, values = []) {
    statements.push({ sql, values })
    if (sql.includes('INSERT INTO mini_idempotency_keys')) {
      if (keys.has(values[0])) throw Object.assign(new Error('Duplicate'), { code: 'ER_DUP_ENTRY' })
      keys.set(values[0], { response_status: 0, response_body: '' })
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('FROM mini_idempotency_keys')) return [[keys.get(values[0])].filter(Boolean)]
    if (sql.includes('UPDATE mini_idempotency_keys')) {
      const row = keys.get(values[2]); assert(row && row.response_status === 0)
      Object.assign(row, { response_status: values[0], response_body: values[1] })
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('FROM platform_settings WHERE campus = ?') && sql.includes('service_status')) {
      return [[{ service_status: 'open' }]]
    }
    if (sql.includes('SELECT COUNT(*) AS total FROM orders WHERE rider_id = ?')) {
      return [[{ total: Number(state.order?.rider_id === values[0] && ['accepted', 'picked', 'delivering'].includes(state.order.status)) }]]
    }
    if (sql.includes('COUNT(*) AS total FROM order_transfers')) return [[{ total: state.transfers.filter(riderId => riderId === values[0]).length }]]
    if (sql.includes("WHERE o.status = 'waiting'")) {
      return [[state.order].filter(order => order.status === 'waiting' && order.campus === values[1])
        .map(order => ({ ...order, recently_transferred: state.transfers.includes(values[0]) }))]
    }
    if (sql.includes('WHERE o.rider_id = ? AND o.status IN')) {
      return [[state.order].filter(order => order.rider_id === values[0] && ['accepted', 'picked', 'delivering', 'delivered'].includes(order.status))]
    }
    if (sql.includes("WHERE status = 'unpaid'") || sql.includes('rider_experience_events') ||
        sql.includes('UPDATE riders r') || sql.includes("WHERE status = 'completed'") ||
        sql.includes("SET status = 'completed'") || sql.includes('UPDATE orders o')) return [[]]
    if (sql.startsWith('SELECT o.*, EXISTS(')) {
      return [[state.order].filter(order => order?.id === values[1])
        .map(order => ({ ...order, recently_transferred: state.transfers.includes(values[0]) }))]
    }
    if (sql.includes('SELECT * FROM orders WHERE id = ?') || (sql.includes('FROM orders o') && sql.includes('WHERE o.id = ?'))) {
      return [[state.order].filter(order => order && order.id === values[0]).map(order => ({ ...order }))]
    }
    if (sql.includes('FROM riders') && sql.includes('WHERE user_id = ?')) {
      const id = { 1: 2, 4: 5 }[values[0]]
      return [id ? [{ id, status: 'approved', campus }] : []]
    }
    if (sql.includes('SELECT id FROM order_uploads')) {
      assert.match(sql, /FOR UPDATE/)
      return [state.uploads.filter(item => item.user_id === values[0] && item.kind === 'delivery'
        && item.status === 'uploaded' && values.slice(1).includes(item.id))]
    }
    if (sql.includes('INSERT INTO order_transfers')) {
      assert.equal(state.order.rider_id, values[1])
      state.transfers.push(values[1])
    } else if (sql.includes("UPDATE orders SET rider_id = NULL, status = 'waiting'")) {
      Object.assign(state.order, { status: 'waiting', rider_id: null })
    } else if (sql.includes("UPDATE orders SET rider_id = ?, status = 'accepted'")) {
      Object.assign(state.order, { status: 'accepted', rider_id: values[0] })
    } else if (sql.includes('UPDATE order_uploads')) {
      state.uploads.find(item => item.id === values[0]).status = 'attached'
    } else if (sql.includes('INSERT INTO order_attachments')) {
      if (state.failAttachment) throw new Error('Fixture attachment failure')
      state.attachments.push({ order_id: values[0], upload_id: values[1] })
    } else if (sql.includes("UPDATE orders SET status = 'delivered'")) {
      Object.assign(state.order, { status: 'delivered', delivered_at: '2026-11-20 12:00:00', delivery_photo_url: values[0] })
    } else if (sql.includes('UPDATE orders SET status = ?')) {
      state.order.status = values[0]
    } else throw new Error(`Unexpected SQL: ${sql}`)
    return [{ affectedRows: 1 }]
  } }
  let queue = Promise.resolve()
  const transaction = callback => {
    const task = queue.then(async () => {
      const before = JSON.parse(JSON.stringify(state))
      try { return await callback(db) } catch (error) { Object.assign(state, before); throw error }
    })
    queue = task.catch(() => {})
    return task
  }
  const http = require('../server/src/http')
  const idempotency = load('server/src/idempotency.js', {
    crypto: require('node:crypto'), './db': { pool: db }, './http': http
  })
  const router = {}
  for (const method of ['get', 'post', 'put']) router[method] = (route, ...handlers) => routes.set(method + ':' + route, handlers)
  const actual = ['http', 'validation', 'business-rules', 'campus-config', 'item-pricing', 'order-privacy', 'rider-level', 'food-config', 'food-pricing']
  load('server/src/routes/mini.js', {
    express: { Router: () => router }, crypto: require('node:crypto'), 'express-rate-limit': () => () => {},
    '../config': { wechatNewAppId: newAppId, newAppOnlyRiderAcceptCampuses: restrictedCampuses },
    '../db': { pool: db, transaction }, '../idempotency': idempotency,
    '../mini-auth': { authenticateMini: (request, response, next) => next() },
    ...Object.fromEntries(actual.map(name => ['../' + name, require('../server/src/' + name)])),
    '../wechat': {}, '../audit': {},
    '../campus-change': { lockCampusUser: async (_, id) => ({ id, campus, building: state.order.building, wechat_app_id: id === 4 ? newAppId : '' }) },
    '../uploads': {}, '../thumbnail': {}, '../payment-refunds': {},
    '../urgent-alert-queue': { requeueUrgentOrderAlert() {}, skipUrgentOrderAlert() {} },
    '../rider-notify': { requeueNewOrderRiderEmail() {}, skipNewOrderRiderEmail() {} }
  })
  function invokeRoute(route, { method = 'POST', body = {}, userId = 1, key = '', miniAppId = '' } = {}) {
    return new Promise((resolve, reject) => {
      const request = { params: { id: 'DELIVERY-FIXTURE' }, body, miniAppId,
        miniUser: { id: userId, campus, building: state.order?.building, wechat_app_id: '' }, method, baseUrl: '/mini', path: route.replace(':id', 'DELIVERY-FIXTURE'),
        get: name => name === 'Idempotency-Key' ? key : '' }
      let status = 200, index = 0
      const response = { status(value) { status = value; return this }, json(body) { resolve({ status, ...body }) } }
      const next = error => {
        if (error) return reject(error)
        try { routes.get(method.toLowerCase() + ':' + route)[index++](request, response, next) } catch (failure) { reject(failure) }
      }
      next()
    })
  }
  function invoke(action, deliveryUploadIds = [], userId = 1, key = '') {
    return invokeRoute('/rider/orders/:id/status', { body: { action, deliveryUploadIds }, userId, key })
  }
  return { state, statements, invoke, invokeRoute }
}

async function testRoutes() {
  for (const [type, campus] of [['express', 'nanhai'], ['express', 'shipai'], ['express', 'gqg'], ['food', 'nanhai']]) {
    const fresh = backend(type, campus)
    const before = { ...fresh.state.order }
    const picked = await fresh.invoke('pickup_and_start', [], 1, 'pickup-fixture')
    assert.equal(picked.data.order.status, 'delivering')
    assert.equal(fresh.statements.filter(item => item.sql.startsWith('UPDATE orders')).length, 1, 'Pickup must be one state update')
    for (const field of ['accepted_at', 'deadline_at', 'rider_income', 'paid_amount']) assert.equal(fresh.state.order[field], before[field])
    assert.equal(fresh.state.order.delivered_at, undefined, 'Pickup must not begin the receipt confirmation clock')
    await fresh.invoke('delivered', [uploadId], 1, 'delivery-fixture')
    assert.equal(fresh.state.order.status, 'delivered')
    assert.equal(fresh.state.attachments.length, 1)
    const replay = await fresh.invoke('pickup_and_start', [], 1, 'pickup-fixture')
    assert.equal(replay.data.order.status, 'delivering', 'Same key returns its original result')
    assert.equal(fresh.state.order.status, 'delivered', 'Replayed pickup must not revert delivery')
    await fresh.invoke('delivered', [uploadId], 1, 'delivery-fixture')
    assert.equal(fresh.state.attachments.length, 1, 'Delivery replay must not attach a second photo')

    const legacy = backend(type, campus, [campus])
    for (const action of ['picked', 'delivering', 'delivered']) {
      const result = await legacy.invoke(action, action === 'delivered' ? [uploadId] : [])
      assert.equal(result.data.order.status, action, 'Old clients retain each original transition')
    }
    const existing = backend(type, campus)
    existing.state.order.status = 'picked'
    await existing.invoke('delivered', [uploadId])
    assert.equal(existing.state.order.status, 'delivered', 'New client can deliver an old picked order')
  }
  for (const status of ['waiting', 'picked', 'delivering', 'delivered', 'completed', 'cancelled', 'disputed']) {
    const h = backend(); h.state.order.status = status
    await assert.rejects(h.invoke('pickup_and_start'), error => error.code === 'ORDER_STATUS_CONFLICT')
    assert.equal(h.state.order.status, status)
  }
  for (const status of ['accepted', 'waiting', 'delivered', 'completed', 'cancelled', 'disputed']) {
    const h = backend(); h.state.order.status = status
    await assert.rejects(h.invoke('delivered', [uploadId]), error => error.code === 'ORDER_STATUS_CONFLICT')
    assert.equal(h.state.attachments.length, 0)
    assert.equal(h.state.uploads[0].status, 'uploaded')
  }
  for (const status of ['picked', 'delivering']) {
    const h = backend(); h.state.order.status = status
    await assert.rejects(h.invoke('delivered'), error => error.code === 'DELIVERY_UPLOAD_REQUIRED')
    for (const invalid of [{ user_id: 3 }, { kind: 'pickup' }, { status: 'attached' }]) {
      const bad = backend(); bad.state.order.status = status; Object.assign(bad.state.uploads[0], invalid)
      await assert.rejects(bad.invoke('delivered', [uploadId]), error => error.code === 'DELIVERY_UPLOAD_INVALID')
      assert.equal(bad.state.order.status, status)
    }
    await assert.rejects(h.invoke('delivered', [uploadId, uploadId + '2', uploadId + '3', uploadId + '4']), error => error.code === 'DELIVERY_UPLOAD_TOO_MANY')
    h.state.failAttachment = true
    await assert.rejects(h.invoke('delivered', [uploadId]), /Fixture attachment failure/)
    assert.equal(h.state.order.status, status, 'Transaction must roll back failed delivery')
    assert.equal(h.state.uploads[0].status, 'uploaded')
  }
  const unauthorized = backend()
  await assert.rejects(unauthorized.invoke('pickup_and_start', [], 3), error => error.code === 'ORDER_FORBIDDEN')
  assert.equal(unauthorized.state.order.status, 'accepted')
  unauthorized.state.order.status = 'picked'
  await assert.rejects(unauthorized.invoke('delivered', [uploadId], 3), error => error.code === 'ORDER_FORBIDDEN')
  assert.equal(unauthorized.state.attachments.length, 0)
  const skipPickup = backend()
  await assert.rejects(skipPickup.invoke('delivering'), error => error.code === 'ORDER_STATUS_CONFLICT')
  await assert.rejects(skipPickup.invoke('unknown'), error => error.code === 'INVALID_INPUT')
  const missing = backend(); missing.state.order = null
  await assert.rejects(missing.invoke('pickup_and_start'), error => error.code === 'ORDER_NOT_FOUND')
  const concurrent = backend()
  const results = await Promise.allSettled([concurrent.invoke('pickup_and_start'), concurrent.invoke('pickup_and_start')])
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(concurrent.state.order.status, 'delivering')
  assert(concurrent.statements.some(item => item.sql.includes('WHERE o.id = ? FOR UPDATE')), 'Transition must lock the order')
}

async function testLegacyAcceptRestriction() {
  const hall = '/rider/hall', tasks = '/rider/tasks'
  const accept = '/rider/orders/:id/accept', transfer = '/rider/orders/:id/transfer'
  const blocked = 'LEGACY_RIDER_ACCEPT_DISABLED'
  for (const type of ['express', 'food']) {
    const h = backend(type, 'nanhai', ['nanhai'])
    const listed = await h.invokeRoute(tasks, { method: 'GET' })
    assert.equal(listed.data.items[0].status, 'accepted')
    const moved = await h.invokeRoute(transfer)
    assert.equal(moved.data.order.status, 'waiting')
    assert.equal(h.state.order.rider_id, null)
    const waiting = await h.invokeRoute(hall, { method: 'GET' })
    assert.equal(waiting.data.items[0].blocked, true)
    assert.equal(waiting.data.items[0].blockCode, blocked)
    await assert.rejects(h.invokeRoute(accept, { body: { appId: newAppId } }), error => error.status === 403 && error.code === blocked)
    assert.equal(h.state.order.status, 'waiting')
    assert.equal(h.state.order.rider_id, null)
    // A new session linked to the old user gets the normal rule, including transfer cooldown.
    await assert.rejects(h.invokeRoute(accept, { miniAppId: newAppId }), error => error.code === 'CANNOT_RECLAIM_TRANSFERRED_ORDER')
    const newHall = await h.invokeRoute(hall, { method: 'GET', miniAppId: newAppId, userId: 4 })
    assert.equal(newHall.data.items[0].blocked, false)
    const accepted = await h.invokeRoute(accept, { miniAppId: newAppId, userId: 4 })
    assert.equal(accepted.data.order.status, 'accepted')
    assert.equal(h.state.order.rider_id, 5)
  }
  for (const [campus, restrictedCampuses] of [['nanhai', []], ['shipai', ['nanhai']], ['gqg', ['nanhai']]]) {
    const h = backend('express', campus, restrictedCampuses)
    Object.assign(h.state.order, { status: 'waiting', rider_id: null })
    const accepted = await h.invokeRoute(accept)
    assert.equal(accepted.data.order.status, 'accepted')
  }
}

function client({ wechatDirectPay, status = 'accepted', orderType = 'express', update } = {}) {
  let definition, cached = [], refreshes = 0
  const calls = [], messages = []
  load('packages/order/detail/detail.js', {
    '../../../utils/page': source => { definition = source },
    '../../../utils/store': { getSettings: () => ({}), getOrders: () => cached, saveOrders: rows => { cached = rows } },
    '../../../utils/private-file': { clearPrivateFileCache() {}, downloadPrivateFiles: async () => [] },
    '../../../config/constants': { ROUTES: {} },
    '../../../config/index': { wechatDirectPay },
      '../../../utils/time': require('../utils/time'),
    '../../../utils/xorpay-cashier': require('../utils/xorpay-cashier'),
    '../../../utils/order-api': { UPLOAD_SCOPES: { delivery: 'delivery' }, openUploadSession: () => ({}), closeUploadSession() {}, updateRiderStatus(id, action, images) {
      calls.push({ id, action, images })
      return update ? update(action) : Promise.resolve({ id, status: action === 'pickup_and_start' ? 'delivering' : action, orderType })
    } }
  }, { wx: { showToast: value => messages.push(value.title), showModal: value => messages.push(value.content), showLoading() {}, hideLoading() {} } })
  const page = Object.assign({}, definition, { id: 'DELIVERY-FIXTURE', loadSequence: 0,
    data: { ...JSON.parse(JSON.stringify(definition.data)), role: 'rider', order: { id: 'DELIVERY-FIXTURE', status, orderType } },
    setData(patch) { Object.assign(this.data, patch) }, refresh() { refreshes++; return Promise.resolve() } })
  return { page, calls, messages, get refreshes() { return refreshes } }
}
function expression(tag, attribute) {
  const match = tag.match(new RegExp(attribute + '="{{([\\s\\S]*?)}}"'))
  assert(match, `Missing expression: ${attribute}`)
  return match[1]
}
function evaluate(source, data) { return vm.runInNewContext(source, data) }

async function testClient() {
  for (const orderType of ['express', 'food']) {
    const h = client({ orderType })
    const pending = h.page.advance()
    h.page.advance()
    assert.equal(h.calls.length, 1, 'Repeated taps while submitting send one request')
    assert.equal(h.calls[0].action, 'pickup_and_start')
    await pending
    assert.equal(h.page.data.order.status, 'delivering')
    assert.equal(h.page.data.step, 3)
    assert.equal(h.page.data.canTransfer, false)
    assert.equal(h.page.data.submitting, false)
    await h.page.confirmDelivered()
    assert.equal(h.calls.length, 1, 'Client requires a delivery photo')
    h.page.data.pendingDeliveryImages = ['wxfile://delivery']
    await h.page.confirmDelivered()
    assert.equal(h.calls[1].action, 'delivered')
    assert.equal(h.page.data.order.status, 'delivered')
    assert.equal(h.page.data.pendingDeliveryImages.length, 0)
  }
  const oldPicked = client({ status: 'picked' })
  oldPicked.page.advance(); assert.equal(oldPicked.calls.length, 0)
  oldPicked.page.data.pendingDeliveryImages = ['wxfile://delivery']
  await oldPicked.page.confirmDelivered()
  assert.equal(oldPicked.calls[0].action, 'delivered')
  const failed = client({ update: () => Promise.reject(new Error('Response lost')) })
  await failed.page.advance()
  assert.equal(failed.refreshes, 1, 'Uncertain result must reload server status')
  assert.equal(failed.page.data.submitting, false)

  const template = fs.readFileSync(path.join(root, 'packages/order/detail/detail.wxml'), 'utf8')
  const photoTag = template.split('\n').find(line => line.includes('class="card delivery-card"'))
  const deliveredTag = template.split('\n').find(line => line.includes('bindtap="confirmDelivered"'))
  const advanceTags = template.split('\n').filter(line => line.includes('bindtap="advance"'))
  for (const status of ['accepted', 'picked', 'delivering', 'delivered']) {
    const expected = status === 'delivering' || status === 'picked'
    assert.equal(evaluate(expression(photoTag, 'wx:if'), { role: 'rider', useThreeStepDelivery: false, order: { status } }), expected)
    assert.equal(evaluate(expression(deliveredTag, 'wx:elif'), { useThreeStepDelivery: false, order: { status } }), expected)
    const visible = advanceTags.filter(tag => evaluate(expression(tag, tag.includes('wx:if=') ? 'wx:if' : 'wx:elif'), { useThreeStepDelivery: false, order: { status } }))
    assert.equal(visible.length, status === 'accepted' ? 1 : 0)
    assert.equal(evaluate(expression(photoTag, 'wx:if'), { role: 'user', useThreeStepDelivery: false, order: { status } }), false)
  }
  const taskTemplate = fs.readFileSync(path.join(root, 'components/order-list-item/order-list-item.wxml'), 'utf8')
  const taskLabel = taskTemplate.match(/class="open">{{([\s\S]*?)}}/)[1]
  for (const isFood of [false, true]) {
    const label = status => evaluate(taskLabel, { isFood, useThreeStepDelivery: false, order: { status } })
    assert.equal(label('accepted'), isFood ? '去取餐' : '去取件')
    assert.equal(label('picked'), '去送达')
    assert.equal(label('delivering'), '去送达')
    assert.equal(label('delivered'), '等待确认')
  }
  const directPickup = client({ wechatDirectPay: true })
  await directPickup.page.advance()
  assert.equal(directPickup.calls[0].action, 'picked')
  const directStart = client({ wechatDirectPay: true, status: 'picked' })
  await directStart.page.advance()
  assert.equal(directStart.calls[0].action, 'delivering')
  const directPhoto = status => evaluate(expression(photoTag, 'wx:if'), { role: 'rider', useThreeStepDelivery: true, order: { status } })
  assert.equal(directPhoto('picked'), false)
  assert.equal(directPhoto('delivering'), true)

  const apiCalls = []
  const api = load('utils/order-api.js', {
    './request': { request: async options => { apiCalls.push(options); return { order: { status: 'delivering' } } } },
    './upload': {
      UPLOAD_SCOPES: { pickup: 'pickup', delivery: 'delivery' },
      createUploadSession: () => { throw new Error('Pickup must not upload delivery images') },
      dropUploadSession() {}, resetUploadSessions() {}
    },
    '../config/index': {}, '../config/constants': {}
  })
  await api.updateRiderStatus('DELIVERY-FIXTURE', 'pickup_and_start')
  assert.equal(apiCalls.length, 1)
  assert.equal(apiCalls[0].data.action, 'pickup_and_start')
  assert.equal(apiCalls[0].idempotent, true)
}

async function main() {
  await testRoutes()
  await testLegacyAcceptRestriction()
  await testClient()
  await tick()
  console.log('Rider delivery flow checks passed: atomic pickup, old client compatibility, photos, permissions, replay, concurrent requests, and per-campus legacy acceptance.')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
