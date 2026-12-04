const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const crypto = require('node:crypto')
const http = require('../server/src/http')
const money = require('../server/src/payment-money')
const md5 = s => crypto.createHash('md5').update(s).digest('hex')
const fixtureSecrets = { legacy: 'fixture-key-old', sole_proprietor: 'fixture-key-new' }
const baseEnv = { XORPAY_NEW_PAYMENTS_ENABLED: 'true', XORPAY_NOTIFY_URL: 'https://api.example.invalid/mini/payment/callback', XORPAY_AID: 'fixture-old', XORPAY_SECRET: fixtureSecrets.legacy }
const both = { ...baseEnv, XORPAY_SOLE_PROPRIETOR_AID: 'fixture-new', XORPAY_SOLE_PROPRIETOR_SECRET: fixtureSecrets.sole_proprietor }

function load(name, deps, globals = {}) {
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../server/src', name), 'utf8'), {
    module, Buffer, URLSearchParams, Date, console: { log() {}, error() {} },
    require(id) { assert(Object.hasOwn(deps, id), id); return deps[id] }, ...globals
  }, { filename: name })
  return module.exports
}

function harness(env) {
  const posts = [], routes = new Map(), orders = new Map(), refunds = new Map(), notifications = []
  let providerReply
  const https = { request(options, receive) {
    let form
    const request = new EventEmitter()
    request.write = value => { form = Object.fromEntries(new URLSearchParams(value)) }
    request.end = () => {
      posts.push({ ...options, form })
      const response = new EventEmitter()
      response.setEncoding = () => {}
      receive(response)
      const body = providerReply || (options.path.startsWith('/api/refund/') ? { status: 'ok' }
        : { status: 'ok', aoid: `ao-${form.order_id}`, info: { qr: 'weixin://fixture' } })
      response.emit('data', JSON.stringify(body))
      response.emit('end')
    }
    return request
  } }
  const xorpay = load('xorpay.js', { crypto, https }, { process: { env } })
  const select = row => [row ? [{ ...row }] : []]
  const affected = [{ affectedRows: 1 }]
  const pool = { async execute(sql, params) {
    sql = sql.replace(/\s+/g, ' ').trim()
    if (sql.startsWith('SELECT ') && sql.includes(' FROM orders WHERE id = ?')) {
      const order = orders.get(params[0])
      return select(order && (!sql.includes('AND user_id = ?') || order.user_id === params[1]) ? order : null)
    }
    if (sql.startsWith('UPDATE orders SET payment_method = CASE')) {
      const [method, legacy, active, id, owner] = params
      const order = orders.get(id)
      if (order.user_id === owner && order.status === 'unpaid') {
        if (!order.payment_account && !order.payment_expires_at && !order.payment_aoid) order.payment_method = method
        order.payment_account ??= (order.payment_expires_at || order.payment_aoid ? legacy : active)
        order.payment_expires_at ??= new Date(Date.now() + 600000)
      }
      return affected
    }
    if (sql.startsWith('UPDATE orders SET payment_aoid = ?')) {
      const [aoid, id, owner, account] = params
      const order = orders.get(id)
      if (order.user_id === owner && order.status === 'unpaid' && account === order.payment_account && (!order.payment_aoid || order.payment_aoid === aoid)) order.payment_aoid = aoid
      return affected
    }
    if (sql.startsWith("UPDATE orders SET status = 'waiting'")) {
      const [paid, aoid, id] = params
      Object.assign(orders.get(id), { status: 'waiting', paid_amount: paid, payment_aoid: aoid })
      return affected
    }
    if (sql.startsWith('UPDATE user_coupons')) return affected
    if (sql.startsWith('SELECT ') && sql.includes(' FROM order_refunds WHERE order_id = ?')) return select(refunds.get(params[0]))
    if (sql.startsWith("UPDATE order_refunds SET status = 'processing'")) {
      const refund = Array.from(refunds.values()).find(r => r.id === params[0])
      Object.assign(refund, { status: 'processing', attempts: refund.attempts + 1 })
      return affected
    }
    if (sql.startsWith('UPDATE order_refunds SET status = ?, last_error')) {
      const refund = Array.from(refunds.values()).find(r => r.id === params[3])
      Object.assign(refund, { status: params[0], last_error: params[1] })
      return affected
    }
    throw new Error(`Unexpected SQL: ${sql}`)
  } }
  const db = { pool, transaction: callback => callback(pool) }
  const refundsModule = load('payment-refunds.js', {
    './db': db, './http': http, './payment-money': money, './wechat-pay': { ACCOUNT: 'wechat_pay', METHOD: 'jsapi' }, './xorpay': xorpay, './urgent-alert-queue': {}
  })
  const router = { post: (route, ...handlers) => routes.set(route, handlers.at(-1)), get() {} }
  load('routes/payments.js', {
    crypto, path, express: { Router: () => router }, qrcode: { toBuffer: async () => Buffer.from('fixture-qr') },
    'fs/promises': { mkdir: async () => {}, writeFile: async () => {}, readdir: async () => [] },
    '../db': db, '../http': http, '../mini-auth': {}, '../config': { uploadDir: 'fixture' },
    '../payment-money': money, '../wechat-pay': { ACCOUNT: 'wechat_pay', METHOD: 'jsapi' }, '../payment-refunds': refundsModule, '../xorpay': xorpay,
    '../urgent-alert-queue': { queueUrgentOrderAlert: async () => {} },
    '../rider-notify': { queueNewOrderRiderEmail: async (_, id) => { notifications.push(id) } }
  }, { process: { env } })
  const invoke = (route, body, owner = 10) => new Promise((resolve, reject) => {
    let status = 200
    const finish = payload => resolve({ status, payload })
    routes.get(route)({ body, miniUser: { id: owner } }, {
      status(value) { status = value; return this }, json: finish, send: finish
    }, reject)
  })
  function order(id, fields = {}) {
    const value = { id, user_id: 10, status: 'unpaid', original_price: '6.50', coupon_discount: '1.00', paid_amount: 0,
      created_at: new Date(Date.now() - 1000), payment_method: 'native', payment_account: null, payment_aoid: null, payment_expires_at: null, ...fields }
    orders.set(id, value)
    return value
  }
  return { xorpay, posts, notifications, order, refunds, processRefund: refundsModule.processRefundByOrderId,
    sign: (orderId, owner, cashierSupported = false) => invoke('/payment/sign', { orderId, cashierSupported }, owner), callback: body => invoke('/payment/callback', body),
    setReply: body => { providerReply = body } }
}

function callback(order, account, price = '5.50') {
  const body = { aoid: order.payment_aoid || `ao-${order.id}`, order_id: order.id, pay_price: price, pay_time: '2026-12-01 15:00:00' }
  return { ...body, sign: md5(body.aoid + body.order_id + body.pay_price + body.pay_time + fixtureSecrets[account]) }
}

async function testCashier() {
  const target = { XORPAY_CASHIER_APP_ID: 'wxffffffffffffff02', XORPAY_CASHIER_PATH: 'pages/index/index' }
  const trial = harness({ ...both, ...target, XORPAY_CASHIER_TEST_USER_ID: '10' })
  const fresh = trial.order('cashier-fresh')
  const { payload: { data } } = await trial.sign(fresh.id, 10, true)
  assert.equal(fresh.payment_method, 'cashier')
  assert.equal(fresh.payment_account, 'sole_proprietor')
  assert.equal(trial.posts.length, 0, 'Cashier starts payment; do not also create a native order')
  const { appId, path, extraData } = data.cashier
  assert.equal(appId, target.XORPAY_CASHIER_APP_ID)
  assert.equal(path, target.XORPAY_CASHIER_PATH)
  assert.equal(extraData.aid, both.XORPAY_SOLE_PROPRIETOR_AID)
  assert.equal(extraData.pay_type, 'jsapi')
  assert.equal(extraData.price, '5.50')
  assert.equal(extraData.sign, md5(extraData.name + 'jsapi5.50' + fresh.id + extraData.notify_url + fixtureSecrets.sole_proprietor))
  assert(!JSON.stringify(data).includes(fixtureSecrets.sole_proprietor))
  await assert.rejects(trial.sign(fresh.id), e => e.code === 'CASHIER_UNAVAILABLE')
  assert.equal(trial.posts.length, 0)
  await assert.rejects(trial.callback(callback(fresh, 'legacy')), e => e.code === 'PAYMENT_ACCOUNT_MISMATCH')
  assert.equal((await trial.callback(callback(fresh, 'sole_proprietor'))).payload, 'success')
  assert.equal(fresh.paid_amount, '5.50')
  for (const [id, fields, owner, supported] of [
    ['non-tester', { user_id: 20 }, 20, true], ['old-client', {}, 10, false],
    ['already-started', { payment_expires_at: new Date(Date.now() + 300000) }, 10, true]
  ]) {
    const order = trial.order(id, fields)
    const result = await trial.sign(id, owner, supported)
    assert.equal(result.payload.data.qrCode, 'weixin://fixture')
    assert.equal(order.payment_method, 'native')
    assert.equal(trial.posts.at(-1).path, '/api/pay/fixture-old')
  }
  const open = harness({ ...both, ...target, XORPAY_ACTIVE_ACCOUNT: 'sole_proprietor', XORPAY_CASHIER_ENABLED: 'true' })
  for (const owner of [20, 30]) {
    const order = open.order(`cashier-open-${owner}`, { user_id: owner })
    assert((await open.sign(order.id, owner, true)).payload.data.cashier)
    assert.equal(order.payment_account, 'sole_proprietor')
  }
  assert.equal(open.posts.length, 0)
  for (const [id, fields, supported, expectedAccount] of [
    ['open-old-client', {}, false, 'sole_proprietor'],
    ['open-already-signed', { payment_account: 'legacy', payment_aoid: 'ao-open-already-signed', payment_expires_at: new Date(Date.now() + 300000) }, true, 'legacy']
  ]) {
    const order = open.order(id, { ...fields, user_id: 20 })
    assert.equal((await open.sign(id, 20, supported)).payload.data.qrCode, 'weixin://fixture')
    assert.equal(order.payment_method, 'native')
    assert.equal(order.payment_account, expectedAccount)
    assert.equal(open.posts.at(-1).path, `/api/pay/fixture-${expectedAccount === 'legacy' ? 'old' : 'new'}`)
  }
  const unconfigured = harness({ ...baseEnv, ...target, XORPAY_CASHIER_TEST_USER_ID: '10' })
  const withoutCredentials = unconfigured.order('no-credentials')
  assert.equal((await unconfigured.sign(withoutCredentials.id, 10, true)).payload.data.qrCode, 'weixin://fixture')
  assert.equal(withoutCredentials.payment_method, 'native')
  const before = harness({ ...both, ...target })
  before.order('after-disable')
  assert.equal((await before.sign('after-disable', 10, true)).payload.data.qrCode, 'weixin://fixture')
  const pinned = trial.order('pinned')
  await trial.sign(pinned.id, 10, true)
  before.order(pinned.id, pinned)
  assert((await before.sign(pinned.id, 10, true)).payload.data.cashier)
}

async function testCashierClient() {
  const modals = [], jumps = [], notices = [], timers = [], settled = []
  const wx = { showModal: opts => modals.push(opts), navigateToMiniProgram: opts => jumps.push(opts), showToast: opts => notices.push(opts.title) }
  const { offerCashier, resumeCashier, suspendCashier } = load('../../utils/xorpay-cashier.js', {}, { wx })
  const page = { data: {}, $setTimeout(fn) { timers.push(fn) } }
  const orderId = 'cashier-client'
  const params = { order_id: orderId, expiresAt: Date.now() + 60000, cashier: {
    appId: 'wxffffffffffffff02', path: 'pages/index/index', extraData: { order_id: orderId, price: '5.50' }
  } }
  assert.equal(offerCashier(page, { qrCode: 'weixin://fixture' }, orderId), false)
  assert(offerCashier(page, params, orderId))
  assert(offerCashier(page, params, orderId))
  assert.equal(modals.length, 1)
  assert.equal(jumps.length, 0)
  modals[0].success({ confirm: false })
  assert.equal(jumps.length, 0)
  offerCashier(page, { ...params, expiresAt: 1 }, orderId)
  modals.at(-1).success({ confirm: true })
  assert.equal(jumps.length, 0)
  offerCashier(page, params, orderId)
  page.__pageUnloaded = true
  modals.at(-1).success({ confirm: true })
  assert.equal(jumps.length, 0)
  page.__pageUnloaded = false
  offerCashier(page, params, orderId)
  modals.at(-1).success({ confirm: true })
  assert.equal(jumps.length, 1)
  assert.equal(jumps[0].appId, params.cashier.appId)
  assert.equal(jumps[0].extraData.order_id, orderId)
  let resolveStale
  resumeCashier(page, () => new Promise(resolve => { resolveStale = resolve }), order => settled.push(order))
  await new Promise(resolve => setImmediate(resolve))
  suspendCashier(page)
  resolveStale({ order: { id: orderId, status: 'waiting', paidAmount: 5.50 } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled.length, 0, 'Ignore a result after the page is hidden')
  let verified = false
  const getOrder = async () => ({ order: { id: orderId, status: 'waiting', paidAmount: verified ? 5.50 : 0 } })
  resumeCashier(page, getOrder, order => settled.push(order))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled.length, 0, 'Do not confirm payment with no recorded amount')
  assert.equal(timers.length, 1)
  verified = true
  timers.shift()()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled.length, 1)
  assert.equal(page.cashierAttempt, null)
  offerCashier(page, params, orderId)
  modals.at(-1).success({ confirm: true })
  jumps.at(-1).fail()
  assert.equal(page.cashierAttempt, null)
  assert.match(notices.at(-1), /未打开收银台/)
}

async function testCashierDeviceRouting() {
  const flags = []
  const navigateToMiniProgram = () => {}
  const dependencies = {
    './request': { request({ url, data }) { assert.equal(url, '/mini/payment/sign'); flags.push(data.cashierSupported); return Promise.resolve({}) } },
    './upload': {}, '../config/index': {}, '../config/constants': {}
  }
  for (const wx of [
    { navigateToMiniProgram, getDeviceInfo: () => ({ platform: 'android' }) },
    { navigateToMiniProgram, getSystemInfoSync: () => ({ platform: 'android' }) },
    { navigateToMiniProgram, getDeviceInfo: () => ({ platform: 'ios' }) },
    { navigateToMiniProgram, getSystemInfoSync: () => ({ platform: 'ios' }) },
    { navigateToMiniProgram, getDeviceInfo: () => ({ platform: 'devtools' }) },
    { navigateToMiniProgram, getDeviceInfo() { throw new Error('device unavailable') } },
    { navigateToMiniProgram },
    { getDeviceInfo: () => ({ platform: 'android' }) }
  ]) {
    const { getPaymentSign } = load('../../utils/order-api.js', dependencies, { wx })
    await getPaymentSign('device-test')
  }
  assert.deepEqual(flags, [true, true, false, false, false, false, false, false])
}

async function main() {
  await testCashier()
  await testCashierClient()
  await testCashierDeviceRouting()
  const existing = harness(baseEnv)
  existing.order('legacy-default')
  await existing.sign('legacy-default')
  assert.equal(existing.posts[0].path, '/api/pay/fixture-old')
  assert.throws(() => harness({ ...baseEnv, XORPAY_ACTIVE_ACCOUNT: 'sole_proprietor' }), /双账号/)
  assert.throws(() => harness({ ...both, XORPAY_SOLE_PROPRIETOR_SECRET: baseEnv.XORPAY_SECRET }), /双账号/)
  const switched = harness({ ...both, XORPAY_ACTIVE_ACCOUNT: 'sole_proprietor' })
  const fresh = switched.order('fresh')
  await assert.rejects(switched.sign('fresh', 20), e => e.code === 'ORDER_NOT_FOUND')
  assert.equal(switched.posts.length, 0)
  const result = await switched.sign('fresh')
  assert.equal(result.status, 200)
  assert.equal(fresh.payment_account, 'sole_proprietor')
  const pay = switched.posts[0]
  assert.equal(pay.path, '/api/pay/fixture-new')
  assert.equal(pay.hostname, 'xorpay.com')
  assert.equal(pay.form.pay_type, 'native')
  assert.equal(pay.form.price, '5.50')
  assert.equal(pay.form.sign, md5(pay.form.name + 'native5.50fresh' + pay.form.notify_url + fixtureSecrets.sole_proprietor))
  assert.equal(result.payload.data.qrCode, 'weixin://fixture')

  const started = switched.order('old-inflight', { payment_expires_at: new Date(Date.now() + 300000) })
  await switched.sign(started.id)
  assert.equal(started.payment_account, 'legacy')
  assert.equal(switched.posts.at(-1).path, '/api/pay/fixture-old')
  const restored = harness(both)
  restored.order(fresh.id, fresh)
  await restored.sign(fresh.id)
  assert.equal(restored.posts.at(-1).path, '/api/pay/fixture-new', 'Changing the default back keeps already-signed orders on the new account')

  const retiredEnv = { ...both }
  delete retiredEnv.XORPAY_NEW_PAYMENTS_ENABLED
  const retired = harness(retiredEnv)
  const beforeRetirement = retired.order(fresh.id, fresh)
  const historical = retired.order('historical', { payment_aoid: 'historical-aoid' })
  const unsigned = retired.order('unsigned-after-retirement')
  for (const order of [beforeRetirement, historical, unsigned]) {
    for (const cashierSupported of [false, true]) {
      await assert.rejects(retired.sign(order.id, 10, cashierSupported), { status: 403, code: 'LEGACY_PAYMENT_DISABLED' })
    }
  }
  assert.equal(unsigned.payment_account, null)
  assert.equal(unsigned.payment_expires_at, null)
  assert.equal(retired.posts.length, 0)
  await assert.rejects(switched.callback(callback(fresh, 'legacy')), e => e.code === 'PAYMENT_ACCOUNT_MISMATCH')
  assert.equal((await switched.callback({ ...callback(fresh, 'sole_proprietor'), sign: 'bad' })).status, 400)
  assert.equal(fresh.status, 'unpaid')
  for (const [order, account] of [[beforeRetirement, 'sole_proprietor'], [historical, 'legacy']]) {
    const body = callback(order, account)
    assert.equal((await retired.callback(body)).payload, 'success')
    assert.equal((await retired.callback(body)).payload, 'success')
    assert.equal(order.status, 'waiting')
    assert.equal(order.paid_amount, '5.50')
    retired.refunds.set(order.id, { id: order.id, order_id: order.id, payment_aoid: order.payment_aoid, amount: '5.50', status: 'pending', attempts: 0 })
    assert.equal((await retired.processRefund(order.id)).status, 'succeeded')
    const refund = retired.posts.at(-1)
    assert.equal(refund.path, `/api/refund/${order.payment_aoid}`)
    assert.equal(refund.form.sign, md5('5.50' + fixtureSecrets[account]))
  }
  assert.deepEqual(retired.notifications, ['fresh', 'historical'])
  switched.order('conflicting')
  switched.setReply({ status: 'order_exist', info: 'internal provider details' })
  await assert.rejects(switched.sign('conflicting'), e => e.code === 'PAYMENT_INTENT_CONFLICT' && !e.message.includes('internal'))
  assert.equal(switched.posts.at(-1).form.order_id, 'conflicting')
  console.log('XorPay checks passed: disabled signing with historical callbacks and refunds, scan compatibility, cashier trial and return, pinned payment methods, callback isolation, original-account refunds and provider conflicts.')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
