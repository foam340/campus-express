const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const vm = require('node:vm')
const fs = require('node:fs')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const http = require('../server/src/http')
const money = require('../server/src/payment-money')
const appId = 'wxffffffffffffff01', mchid = '1000000002', keyId = 'PUB_KEY_ID_123456', cert = '0123456789ABCDEF0123'
const openid = 'fixture-new-user-openid', orderId = 'KD20261204TEST0001', transactionId = '42000000000000000001'
const secret = Buffer.from('12345678901234567890123456789012')
const config = { wechatNewAppId: appId, wechatRequestTimeout: 3000 }
function load(file, modules, extra = {}) {
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8'), { module, Buffer, URL, Date, console: { log() {}, error() {} },
    require(name) { assert(Object.hasOwn(modules, name), name); return modules[name] }, ...extra }, { filename: file })
  return module.exports
}
const merchant = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const platform = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
function signed(raw, seconds = Math.floor(Date.now() / 1000)) {
  return { 'wechatpay-serial': keyId, 'wechatpay-timestamp': String(seconds), 'wechatpay-nonce': 'fixture-nonce',
    'wechatpay-signature': crypto.sign('RSA-SHA256', Buffer.from(`${seconds}\nfixture-nonce\n${raw}\n`), platform.privateKey).toString('base64') }
}
const trade = { appid: appId, mchid, out_trade_no: orderId, transaction_id: transactionId, trade_type: 'JSAPI', trade_state: 'SUCCESS',
  amount: { total: 550, currency: 'CNY' }, payer: { openid } }
function notification(result) {
  const nonce = '123456789012', aad = 'transaction'
  const cipher = crypto.createCipheriv('aes-256-gcm', secret, nonce)
  cipher.setAAD(Buffer.from(aad))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(result)), cipher.final(), cipher.getAuthTag()]).toString('base64')
  const raw = Buffer.from(JSON.stringify({ event_type: 'TRANSACTION.SUCCESS', resource: { algorithm: 'AEAD_AES_256_GCM', ciphertext, associated_data: aad, nonce } }, null, 2))
  return { headers: signed(raw), wechatPayRawBody: raw }
}
function provider(enabled = true) {
  const requests = []
  let reply
  const service = load('server/src/wechat-pay.js', {
    'node:crypto': { ...crypto, createPrivateKey: x => x, createPublicKey: x => x },
    'node:fs': { readFileSync: name => name === 'private' ? merchant.privateKey : platform.publicKey }, './config': config, './http': http,
    'node:https': { request(options, receive) {
      const req = new EventEmitter()
      req.end = (body = '') => {
        const headers = Object.fromEntries([...options.headers.Authorization.matchAll(/(\w+)="([^"]+)"/g)].map(m => [m[1], m[2]]))
        assert.equal(headers.mchid, mchid)
        assert.equal(headers.serial_no, cert)
        assert(crypto.verify('RSA-SHA256', Buffer.from(`${options.method}\n${options.path}\n${headers.timestamp}\n${headers.nonce_str}\n${body}\n`), merchant.publicKey, Buffer.from(headers.signature, 'base64')))
        const data = body ? JSON.parse(body) : null
        requests.push({ ...options, data })
        const res = new EventEmitter(), result = reply ? reply(data, options) : { prepay_id: 'fixture-prepay' }
        const raw = Buffer.from(result === null ? '' : JSON.stringify(result))
        res.statusCode = result === null ? 204 : 200
        res.headers = result === null ? {} : signed(raw)
        receive(res); res.emit('data', raw); res.emit('end')
      }
      return req
    } }
  }, { process: { env: { WECHAT_PAY_ENABLED: String(enabled), WECHAT_PAY_MCH_ID: mchid, WECHAT_PAY_CERT_SERIAL: cert,
    WECHAT_PAY_PUBLIC_KEY_ID: keyId, WECHAT_PAY_API_V3_KEY: secret.toString(), WECHAT_PAY_PRIVATE_KEY_PATH: 'private',
    WECHAT_PAY_PUBLIC_KEY_PATH: 'public', WECHAT_PAY_NOTIFY_URL: 'https://example.invalid/mini/payment/wechat/notify' } } })
  return { service, requests, respond: fn => { reply = fn } }
}
async function testProvider() {
  const p = provider()
  const payment = await p.service.signOrder(orderId, openid, 550, Date.now() + 300000)
  assert.equal(p.requests[0].path, '/v3/pay/transactions/jsapi')
  assert.deepEqual(p.requests[0].data.payer, { openid })
  assert.equal(p.requests[0].data.amount.total, 550)
  assert.equal(payment.package, 'prepay_id=fixture-prepay')
  assert(crypto.verify('RSA-SHA256', Buffer.from(`${appId}\n${payment.timeStamp}\n${payment.nonceStr}\n${payment.package}\n`), merchant.publicKey, Buffer.from(payment.paySign, 'base64')))
  const notify = notification(trade)
  assert.equal(p.service.decodeNotification(notify.headers, notify.wechatPayRawBody).transaction_id, transactionId)
  assert.throws(() => p.service.decodeNotification(notify.headers, Buffer.concat([notify.wechatPayRawBody, Buffer.from(' ')])), { code: 'WECHAT_PAY_BAD_SIGNATURE' })
  assert.throws(() => p.service.decodeNotification(signed(notify.wechatPayRawBody, 1700000000), notify.wechatPayRawBody), { code: 'WECHAT_PAY_BAD_SIGNATURE' })
  let refundNo
  p.respond(data => {
    if (data) refundNo = data.out_refund_no
    return { out_refund_no: refundNo, transaction_id: transactionId, out_trade_no: orderId,
      amount: { refund: 550, total: 550 }, status: data ? 'PROCESSING' : 'SUCCESS' }
  })
  const refund = { orderId, transactionId, cents: 550, total: 550 }
  assert.equal(await p.service.refundPayment({ ...refund, attempt: 1 }), 'PROCESSING')
  assert.equal(await p.service.refundPayment({ ...refund, attempt: 2 }), 'SUCCESS')
  assert.equal(p.requests.at(-1).path, `/v3/refund/domestic/refunds/${refundNo}`)
  assert.equal(p.requests.at(-1).method, 'GET')
}
function routesHarness(enabled = true, linked = false) {
  const p = provider(enabled), routes = new Map(), notices = [], late = []
  const order = { id: orderId, user_id: 7, status: 'unpaid', original_price: 6.5, coupon_discount: 1, paid_amount: 0,
    payment_account: null, payment_method: 'native', payment_aoid: null, payment_expires_at: null, payment_merchant_id: null,
    created_at: new Date(Date.now() - 1000), openid: linked ? 'legacy-wechat-openid' : openid, wechat_app_id: linked ? '' : appId }
  const db = { async execute(query, args) {
    const sql = query.replace(/\s+/g, ' ').trim()
    if (sql.includes('FROM orders o JOIN users u')) {
      assert.match(sql, /LEFT JOIN mini_wechat_account_links l ON l.user_id = o.user_id AND l.app_id = ?/)
      assert(sql.includes('COALESCE(l.openid, u.openid)'))
      assert.deepEqual(Array.from(args), [appId, orderId])
      return [[linked ? { ...order, openid, wechat_app_id: appId } : { ...order }]]
    }
    if (sql.startsWith('SELECT')) return [[{ ...order }]]
    if (sql.startsWith("UPDATE orders SET payment_account = 'wechat_pay'")) {
      if (!order.payment_account && !order.payment_aoid && !order.payment_expires_at) Object.assign(order, {
        payment_account: 'wechat_pay', payment_method: 'jsapi', payment_merchant_id: args[0], payment_expires_at: new Date(order.created_at.getTime() + 600000)
      })
    } else if (sql.startsWith("UPDATE orders SET status = 'waiting'")) {
      Object.assign(order, { status: 'waiting', paid_amount: args[0], payment_aoid: args[1] })
    } else if (sql.startsWith('UPDATE orders SET payment_closed_at')) {
      order.payment_closed_at = new Date()
    } else if (!sql.startsWith('UPDATE user_coupons')) throw new Error(`Unexpected SQL: ${sql}`)
    return [{ affectedRows: 1 }]
  } }
  const router = { post(route, ...handlers) { routes.set(route, handlers.at(-1)) }, get() {} }
  const paymentRoutes = load('server/src/routes/payments.js', { express: { Router: () => router }, 'fs/promises': {}, path, crypto, qrcode: {},
    '../db': { pool: db, transaction: fn => fn(db) }, '../http': http, '../mini-auth': {}, '../config': config,
    '../payment-money': money, '../wechat-pay': p.service, '../payment-refunds': { recordCancelledPayment: async (_, o, data) => late.push(data) },
    '../xorpay': { LEGACY_PAYMENT_ACCOUNT: 'legacy', getPaymentCallbackAccount: () => 'legacy' },
    '../urgent-alert-queue': { queueUrgentOrderAlert: async () => {} }, '../rider-notify': { queueNewOrderRiderEmail: async () => notices.push(orderId) }
  }, { process: { env: {} } })
  const call = (route, request) => new Promise((resolve, reject) => {
    let status = 200
    routes.get(route)(request, { status(code) { status = code; return this }, json: value => resolve(value.data), send: () => resolve(status) }, reject)
  })
  const mini = { miniUser: { id: 7, openid }, miniAppId: appId, body: { orderId, cashierSupported: true } }
  return { p, order, notices, late, mini, call, close: paymentRoutes.closeCancelledWechatPayments, sign: request => call('/payment/sign', request || mini), notify: value => call('/payment/wechat/notify', notification(value || trade)) }
}
async function testRoutes() {
  const h = routesHarness()
  const payments = await Promise.all([h.sign(), h.sign()])
  assert(payments[0].jsapi && payments[1].jsapi)
  assert.equal(h.p.requests.length, 1)
  assert.equal(h.order.payment_merchant_id, mchid)
  await assert.rejects(h.sign({ ...h.mini, miniAppId: '', body: { orderId, appId } }), { status: 403, code: 'LEGACY_PAYMENT_DISABLED' })
  await assert.rejects(h.call('/payment/callback', { body: { order_id: orderId, aoid: 'legacy', sign: 'fixture', pay_price: '5.50' } }), { code: 'PAYMENT_ACCOUNT_MISMATCH' })
  for (const bad of [{ ...trade, appid: 'wrong' }, { ...trade, amount: { total: 549, currency: 'CNY' } }, { ...trade, payer: { openid: 'wrong' } }]) {
    await assert.rejects(h.notify(bad)); assert.equal(h.order.status, 'unpaid')
  }
  assert.equal(await h.notify(), 204)
  assert.equal(await h.notify(), 204)
  assert.equal(h.order.status, 'waiting')
  assert.equal(h.notices.length, 1)
  const linked = routesHarness(true, true)
  assert((await linked.sign()).jsapi)
  const linkedSign = linked.p.requests[0].data
  assert.equal(linkedSign.payer.openid, openid)
  await assert.rejects(linked.notify({ ...trade, payer: { openid: linked.order.openid } }), { code: 'PAYMENT_RECORD_CONFLICT' })
  assert.equal(await linked.notify(), 204)
  assert.equal(linked.order.status, 'waiting')
  const query = routesHarness()
  await query.sign()
  query.p.respond(() => trade)
  assert.equal((await query.call('/payment/wechat/confirm', query.mini)).paid, true)
  assert.equal(query.order.status, 'waiting')
  const late = routesHarness()
  await late.sign()
  late.order.status = 'cancelled'
  assert.equal(await late.notify(), 204)
  assert.equal(late.late[0].amountCents, 550)
  const closed = routesHarness()
  await closed.sign()
  closed.order.status = 'cancelled'
  closed.p.respond((_, options) => options.path.endsWith('/close') ? null : { ...trade, trade_state: 'NOTPAY' })
  await closed.close()
  assert(closed.order.payment_closed_at)
  assert(closed.p.requests.at(-1).path.endsWith('/close'))
  const legacy = routesHarness()
  legacy.order.payment_account = 'legacy'
  await assert.rejects(legacy.sign(), { code: 'PAYMENT_CHANNEL_MISMATCH' })
  assert.equal(legacy.p.requests.length, 0)
  const off = routesHarness(false)
  await assert.rejects(off.sign(), { code: 'WECHAT_PAY_UNAVAILABLE' })
  assert.equal(off.order.payment_account, null)
}
async function testLoginTokenIsolation() {
  const jwt = require('../server/node_modules/jsonwebtoken')
  const oldAppId = 'wxffffffffffffff02'
  const tokenConfig = { ...config, wechatAppId: oldAppId, miniJwtSecret: 'fixture-key-not-a-production-secret', miniJwtExpiresIn: '1h', miniRegistrationExpiresIn: '10m' }
  const users = new Map([['1', { id: 1, status: 'active', openid, wechat_app_id: '' }], ['2', { id: 2, status: 'active', openid, wechat_app_id: appId }]])
  const auth = load('server/src/mini-auth.js', { jsonwebtoken: jwt, './config': tokenConfig, './http': http, './db': {
    pool: { async execute(sql, [id, namespace]) {
      if (sql.includes('mini_wechat_account_links')) return [[]]
      assert(sql.includes('wechat_app_id = ?'))
      const user = users.get(id)
      return [user?.wechat_app_id === namespace ? [user] : []]
    } }
  } })
  const oldToken = jwt.sign({ type: 'mini_user' }, tokenConfig.miniJwtSecret, {
    subject: '1', issuer: 'campus-express-api', audience: 'campus-express-mini', algorithm: 'HS256', expiresIn: '1h'
  })
  const authenticate = token => new Promise((resolve, reject) => {
    const request = { get: () => 'Bearer ' + token, body: { appId } }
    auth.authenticateMini(request, {}, error => error ? reject(error) : resolve(request))
  })
  const old = await authenticate(oldToken)
  assert.equal(old.miniAppId, '')
  assert.equal(old.miniUser.id, 1)
  assert.equal((await authenticate(auth.issueMiniToken(2, appId))).miniAppId, appId)
  await assert.rejects(authenticate(auth.issueMiniToken(1, appId)), { code: 'MINI_ACCOUNT_DISABLED' })
  assert.equal(auth.verifyToken(auth.issueRegistrationToken({ openid, appId }), 'mini_registration').appId, appId)
}
async function testClient() {
  let request, confirmed = 0, settled = 0, reads = 0
  const { offerWechatPayment } = load('utils/xorpay-cashier.js', {}, { wx: { requestPayment: value => { request = value } } })
  const page = { $setTimeout() {} }
  assert(offerWechatPayment(page, { order_id: orderId, expiresAt: Date.now() + 60000,
    jsapi: { timeStamp: '1760000000', nonceStr: 'n', package: 'prepay_id=p', signType: 'RSA', paySign: 'demo' } }, orderId, {
    refresh: async () => ({ order: { id: orderId, status: ++reads > 1 ? 'waiting' : 'unpaid', paidAmount: reads > 1 ? 5.5 : 0 } }),
    confirm: async () => { confirmed++; return { paid: true } }, onSettled: () => { settled++ }
  }))
  assert.equal(reads, 0)
  request.complete({ errMsg: 'requestPayment:ok' })
  assert.equal(settled, 0)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(confirmed, 1); assert.equal(settled, 1)
}
Promise.resolve().then(testProvider).then(testRoutes).then(testLoginTokenIsolation).then(testClient).then(() => {
  console.log('WeChat Pay checks passed: RSA requests, JSAPI parameters, signed/decoded notification, channel pinning, callback replay, active query, late payment, close, login isolation and stable refund identity.')
}).catch(error => { console.error(error); process.exitCode = 1 })
