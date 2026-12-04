const crypto = require('crypto')
const fs = require('fs/promises')
const path = require('path')
const express = require('express')
const QRCode = require('qrcode')
const { pool, transaction } = require('../db')
const { asyncRoute, HttpError, ok } = require('../http')
const { authenticateMini } = require('../mini-auth')
const config = require('../config')
const { centsToMoney, moneyToCents, orderPayableCents } = require('../payment-money')
const {
  cancelLockedOrder,
  ensureRefundRecord,
  recordCancelledPayment
} = require('../payment-refunds')
const { LEGACY_PAYMENT_ACCOUNT, SOLE_PROPRIETOR_ACCOUNT, activePaymentAccount, cashierCredentialsConfigured, createNativePayment, createCashierParams, refundOrder, getPaymentCallbackAccount } = require('../xorpay')
const wechatPay = require('../wechat-pay')
const { queueUrgentOrderAlert } = require('../urgent-alert-queue')
const { queueNewOrderRiderEmail } = require('../rider-notify')

const router = express.Router()
const PAYMENT_TTL_MS = 10 * 60 * 1000
const PAYMENT_NOTIFY_URL = String(process.env.XORPAY_NOTIFY_URL || '').trim()
const signingTasks = new Map()
const wechatQueryTasks = new Map()
const cashierUserId = String(process.env.XORPAY_CASHIER_TEST_USER_ID || '').trim()
const cashierAppId = String(process.env.XORPAY_CASHIER_APP_ID || '').trim()
const cashierPath = String(process.env.XORPAY_CASHIER_PATH || '').trim()
const cashierConfigured = /^wx[0-9a-z]{16}$/i.test(cashierAppId) && /^pages\/[\w/-]+$/.test(cashierPath)
// Gates signing only. Existing XorPay notifications and refunds keep using the original account.
const xorpayNewPaymentsEnabled = process.env.XORPAY_NEW_PAYMENTS_ENABLED === 'true'
const cashierOpenToAll = process.env.XORPAY_CASHIER_ENABLED === 'true'
const cashierTrialEnabled = /^[1-9]\d*$/.test(cashierUserId)
const providerFailures = new Map([
  ['order_payed', [409, '渠道已收到该笔付款，请刷新订单确认', 'PAYMENT_ALREADY_REPORTED']],
  ['order_expire', [409, '支付链接已过期，请刷新订单', 'ORDER_PAYMENT_EXPIRED']],
  ['order_exist', [409, '支付单参数冲突，请联系客服核对', 'PAYMENT_INTENT_CONFLICT']]
])

// 清理超过 1 小时的支付二维码图片，避免文件无限堆积（未支付订单 10 分钟即被自动取消）
async function sweepQrDir(qrDir) {
  const cutoff = Date.now() - 60 * 60 * 1000
  let names
  try { names = await fs.readdir(qrDir) } catch (error) { return }
  await Promise.all(names.map(async name => {
    if (!/^[a-f0-9]{32}\.png$/.test(name)) return
    try {
      const stat = await fs.stat(path.join(qrDir, name))
      if (stat.mtimeMs < cutoff) await fs.unlink(path.join(qrDir, name))
    } catch (error) { /* 忽略单文件清理失败 */ }
  }))
}

async function createPaymentSign(orderId, miniUser, cashierSupported, miniAppId) {
  const [rows] = await pool.execute(
    `SELECT id, user_id, original_price, coupon_discount, paid_amount, payment_aoid, payment_expires_at, status, created_at,
            payment_account, payment_method, payment_merchant_id
       FROM orders WHERE id = ? LIMIT 1`,
    [orderId]
  )
  const order = rows[0]
  if (!order || String(order.user_id) !== String(miniUser.id)) {
    throw new HttpError(404, '订单不存在', 'ORDER_NOT_FOUND')
  }
  if (order.status !== 'unpaid') {
    throw new HttpError(409, '订单当前无需支付，请刷新后查看', 'ORDER_NOT_PAYABLE')
  }
  const payableCents = orderPayableCents(order)
  if (!Number.isSafeInteger(payableCents) || payableCents <= 0) {
    throw new HttpError(409, '订单金额异常，请联系客服处理', 'ORDER_PAYMENT_AMOUNT_INVALID')
  }
  const createdAtMs = order.created_at instanceof Date ? order.created_at.getTime() : Date.parse(order.created_at) || 0
  const existingExpiresAtMs = order.payment_expires_at instanceof Date
    ? order.payment_expires_at.getTime()
    : Date.parse(order.payment_expires_at) || 0
  if ((existingExpiresAtMs && existingExpiresAtMs <= Date.now()) || (!existingExpiresAtMs && createdAtMs + PAYMENT_TTL_MS <= Date.now())) {
    throw new HttpError(409, '订单支付时间已结束，请重新下单', 'ORDER_PAYMENT_EXPIRED')
  }
  if (miniAppId) {
    if (miniAppId !== config.wechatNewAppId || !wechatPay.enabled || !wechatPay.ready) {
      throw new HttpError(503, '微信支付暂未开放', 'WECHAT_PAY_UNAVAILABLE')
    }
    return createWechatSign(order, miniUser, payableCents)
  }
  if (order.payment_account === wechatPay.ACCOUNT || order.payment_method === wechatPay.METHOD) {
    throw new HttpError(409, '请在新小程序继续支付此订单', 'PAYMENT_CHANNEL_MISMATCH')
  }
  if (!/^https:\/\/[^/?#\s]+\/mini\/payment\/callback$/.test(PAYMENT_NOTIFY_URL)) {
    throw new HttpError(503, '支付回调暂未配置，请联系平台', 'XORPAY_NOT_CONFIGURED')
  }
  const useCashier = cashierSupported && cashierCredentialsConfigured && cashierConfigured &&
    (cashierOpenToAll || (cashierTrialEnabled && cashierUserId === String(miniUser.id)))
  // 已生成过支付参数的订单必须沿用原方式。字段在同一条 UPDATE 中绑定，兼顾并发及进程重启。
  await pool.execute(
    `UPDATE orders
        SET payment_method = CASE
              WHEN payment_account IS NULL AND payment_expires_at IS NULL AND NULLIF(payment_aoid, '') IS NULL THEN ?
              ELSE payment_method END,
            payment_account = COALESCE(payment_account, CASE
              WHEN payment_expires_at IS NOT NULL OR NULLIF(payment_aoid, '') IS NOT NULL THEN ?
              ELSE ? END),
            payment_expires_at = COALESCE(payment_expires_at, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 10 MINUTE)),
            updated_at = UTC_TIMESTAMP()
      WHERE id = ? AND user_id = ? AND status = 'unpaid'
        AND COALESCE(payment_expires_at, DATE_ADD(created_at, INTERVAL 10 MINUTE)) > UTC_TIMESTAMP()`,
    [useCashier ? 'cashier' : 'native', LEGACY_PAYMENT_ACCOUNT, useCashier ? SOLE_PROPRIETOR_ACCOUNT : activePaymentAccount, orderId, miniUser.id]
  )
  const [intentRows] = await pool.execute(
    'SELECT status, payment_expires_at, payment_account, payment_method FROM orders WHERE id = ? AND user_id = ? LIMIT 1',
    [orderId, miniUser.id]
  )
  const intent = intentRows[0]
  if (!intent || intent.status !== 'unpaid' || !intent.payment_account) {
    throw new HttpError(409, '订单状态已变化，请刷新后重试', 'ORDER_PAYMENT_STATE_CHANGED')
  }
  const intentExpiresAtMs = intent.payment_expires_at instanceof Date
    ? intent.payment_expires_at.getTime()
    : Date.parse(intent.payment_expires_at) || 0
  if (intent.payment_account === wechatPay.ACCOUNT || intent.payment_method === wechatPay.METHOD) {
    throw new HttpError(409, '请在新小程序继续支付此订单', 'PAYMENT_CHANNEL_MISMATCH')
  }
  if (!intentExpiresAtMs || intentExpiresAtMs <= Date.now()) {
    throw new HttpError(409, '订单支付时间已结束，请重新下单', 'ORDER_PAYMENT_EXPIRED')
  }
  const price = centsToMoney(payableCents)
  if (intent.payment_method === 'cashier') {
    if (!cashierSupported || !cashierConfigured || intent.payment_account !== SOLE_PROPRIETOR_ACCOUNT) {
      throw new HttpError(409, '请用支持收银台的小程序版本继续支付', 'CASHIER_UNAVAILABLE')
    }
    const expireSeconds = Math.floor((intentExpiresAtMs - Date.now()) / 1000)
    if (expireSeconds < 1) throw new HttpError(409, '订单支付时间已结束，请重新下单', 'ORDER_PAYMENT_EXPIRED')
    try {
      return { order_id: orderId, expiresAt: intentExpiresAtMs, cashier: {
        appId: cashierAppId, path: cashierPath,
        extraData: createCashierParams({ name: `校园代拿-${orderId}`, price, orderId, notifyUrl: PAYMENT_NOTIFY_URL, expireSeconds })
      } }
    } catch (error) {
      if (error.code !== 'XORPAY_NOT_CONFIGURED') throw error
      throw new HttpError(503, '收银台暂未配置，请联系平台', 'CASHIER_UNAVAILABLE')
    }
  }
  console.log(JSON.stringify({ level: 'info', message: 'xorpay native request', order_id: orderId, price }))
  let result
  try {
    result = await createNativePayment({
      name: `校园代拿-${orderId}`,
      price,
      orderId,
      orderUid: miniUser.id,
      notifyUrl: PAYMENT_NOTIFY_URL,
      expireSeconds: 600,
      account: intent.payment_account
    })
  } catch (error) {
    console.error(JSON.stringify({ level: 'error', message: 'xorpay native request failed', error: error.message }))
    throw new HttpError(502, '支付服务暂不可用，请稍后重试', 'PAYMENT_SERVICE_UNAVAILABLE')
  }
  console.log(JSON.stringify({ level: 'info', message: 'xorpay native response', order_id: orderId, status: result && result.status, aoid: result && result.aoid }))
  if (!result || result.status !== 'ok') {
    const status = result && typeof result.status === 'string' ? result.status.slice(0, 80) : 'unknown'
    console.error(JSON.stringify({ level: 'error', message: 'xorpay native failed', order_id: orderId, account: intent.payment_account, provider_status: status }))
    const failure = providerFailures.get(status)
    if (failure) throw new HttpError(...failure)
    throw new HttpError(502, '支付渠道暂不可用，请稍后重试或联系客服', 'PAYMENT_FAILED')
  }
  const qrUrl = (result.info && result.info.qr) || ''
  const aoid = String(result.aoid || '').trim()
  if (typeof qrUrl !== 'string' || !/^(?:https?:\/\/|weixin:\/\/)/i.test(qrUrl) || !aoid || aoid.length > 64) {
    throw new HttpError(502, '未获取到支付二维码', 'PAYMENT_QR_MISSING')
  }

  await pool.execute(
    `UPDATE orders
        SET payment_aoid = ?, updated_at = UTC_TIMESTAMP()
      WHERE id = ? AND user_id = ? AND status = 'unpaid' AND payment_account = ?
        AND (payment_aoid IS NULL OR payment_aoid = '' OR payment_aoid = ?)`,
    [aoid, orderId, miniUser.id, intent.payment_account, aoid]
  )
  const [currentRows] = await pool.execute(
    'SELECT status, payment_aoid, payment_expires_at FROM orders WHERE id = ? AND user_id = ? LIMIT 1',
    [orderId, miniUser.id]
  )
  const current = currentRows[0]
  if (!current || !['unpaid', 'waiting'].includes(current.status) || String(current.payment_aoid || '') !== aoid) {
    throw new HttpError(409, '订单状态已变化，请刷新后重试', 'ORDER_PAYMENT_STATE_CHANGED')
  }

  // 生成二维码 PNG 并落盘；二维码仅用于保存后在微信扫一扫中支付。
  const qrBuffer = await QRCode.toBuffer(qrUrl, { width: 400, margin: 2, type: 'png' })
  const qrDir = path.join(config.uploadDir, 'qr')
  const qrFileName = `${crypto.randomBytes(16).toString('hex')}.png`
  await fs.mkdir(qrDir, { recursive: true, mode: 0o750 })
  await fs.writeFile(path.join(qrDir, qrFileName), qrBuffer, { mode: 0o640 })
  await sweepQrDir(qrDir)
  const qrImageUrl = `/mini/payment/qr/${qrFileName}`
  const qrImage = `data:image/png;base64,${qrBuffer.toString('base64')}`
  const expiresAt = current.payment_expires_at instanceof Date
    ? current.payment_expires_at.getTime()
    : Date.parse(current.payment_expires_at) || intentExpiresAtMs
  return { qrCode: qrUrl, qrImage, qrImageUrl, order_id: orderId, expiresAt }
}

async function createWechatSign(order, miniUser, cents) {
  const orderId = order.id
  // The first sign binds the merchant and channel before any provider call. Never extend the original timeout.
  await pool.execute(
    `UPDATE orders SET payment_account = 'wechat_pay', payment_method = 'jsapi', payment_merchant_id = ?,
            payment_expires_at = DATE_ADD(created_at, INTERVAL 10 MINUTE), updated_at = UTC_TIMESTAMP()
      WHERE id = ? AND user_id = ? AND status = 'unpaid' AND payment_account IS NULL AND payment_method = 'native'
        AND payment_merchant_id IS NULL AND payment_expires_at IS NULL AND NULLIF(payment_aoid, '') IS NULL
        AND DATE_ADD(created_at, INTERVAL 10 MINUTE) >= DATE_ADD(UTC_TIMESTAMP(), INTERVAL 70 SECOND)`,
    [wechatPay.merchantId, orderId, miniUser.id]
  )
  const [rows] = await pool.execute(
    `SELECT status, payment_account, payment_method, payment_merchant_id, payment_expires_at
       FROM orders WHERE id = ? AND user_id = ? LIMIT 1`, [orderId, miniUser.id]
  )
  const intent = rows[0]
  if (!intent || intent.status !== 'unpaid') throw new HttpError(409, '订单状态已变化，请刷新', 'ORDER_PAYMENT_STATE_CHANGED')
  if (intent.payment_account && (intent.payment_account !== wechatPay.ACCOUNT || intent.payment_method !== wechatPay.METHOD || intent.payment_merchant_id !== wechatPay.merchantId)) {
    throw new HttpError(409, '此订单已绑定其他支付渠道，请使用原渠道', 'PAYMENT_CHANNEL_MISMATCH')
  }
  const expiresAt = new Date(intent.payment_expires_at).getTime()
  if (intent.payment_account !== wechatPay.ACCOUNT || !(expiresAt - Date.now() >= 70000)) {
    throw new HttpError(409, '订单剩余支付时间不足，请重新下单', 'ORDER_PAYMENT_EXPIRED')
  }
  let jsapi
  try { jsapi = await wechatPay.signOrder(orderId, miniUser.openid, cents, expiresAt) }
  catch (error) {
    if (!['ORDERPAID', 'OUT_TRADE_NO_USED'].includes(error.providerCode)) throw error
    if (await refreshWechatPayment(orderId, miniUser)) return { order_id: orderId, paymentConfirmed: true }
    throw error
  }
  const [currentRows] = await pool.execute('SELECT status FROM orders WHERE id = ? AND user_id = ? LIMIT 1', [orderId, miniUser.id])
  if (currentRows[0]?.status !== 'unpaid' || expiresAt <= Date.now()) {
    throw new HttpError(409, '订单状态已变化，请刷新', 'ORDER_PAYMENT_STATE_CHANGED')
  }
  return { order_id: orderId, expiresAt, jsapi }
}

async function confirmWechatPayment(result, expectedOrderId) {
  const orderId = result?.out_trade_no, transactionId = result?.transaction_id
  const cents = result?.amount?.total
  if (result?.appid !== config.wechatNewAppId || result.mchid !== wechatPay.merchantId || result.trade_type !== 'JSAPI' ||
      result.trade_state !== 'SUCCESS' || typeof orderId !== 'string' || !/^[a-zA-Z0-9_-]{6,32}$/.test(orderId) ||
      (expectedOrderId && expectedOrderId !== orderId) || typeof transactionId !== 'string' || !/^\d{1,64}$/.test(transactionId) ||
      typeof result.payer?.openid !== 'string' || (result.amount?.currency != null && result.amount.currency !== 'CNY') || !Number.isSafeInteger(cents) || cents <= 0) {
    throw new HttpError(400, '微信支付交易信息不匹配', 'WECHAT_PAY_TRANSACTION_MISMATCH')
  }
  await transaction(async connection => {
    const [rows] = await connection.execute(
      `SELECT o.id, o.user_id, o.status, o.original_price, o.coupon_discount, o.paid_amount, o.payment_aoid,
              o.payment_account, o.payment_method, o.payment_merchant_id,
              COALESCE(l.openid, u.openid) AS openid, COALESCE(l.app_id, u.wechat_app_id) AS wechat_app_id
         FROM orders o JOIN users u ON u.id = o.user_id
         LEFT JOIN mini_wechat_account_links l ON l.user_id = o.user_id AND l.app_id = ?
        WHERE o.id = ? LIMIT 1 FOR UPDATE`, [result.appid, orderId]
    )
    const order = rows[0]
    if (!order || order.payment_account !== wechatPay.ACCOUNT || order.payment_method !== wechatPay.METHOD ||
        order.payment_merchant_id !== result.mchid || order.wechat_app_id !== result.appid || order.openid !== result.payer.openid ||
        orderPayableCents(order) !== cents || (order.payment_aoid && order.payment_aoid !== transactionId)) {
      throw new HttpError(409, '微信支付交易与订单不匹配', 'PAYMENT_RECORD_CONFLICT')
    }
    if (order.status === 'cancelled') {
      await recordCancelledPayment(connection, order, { amountCents: cents, paymentAoid: transactionId, reason: 'late_payment' })
      return
    }
    const paid = moneyToCents(order.paid_amount) || 0
    if (paid === cents && order.payment_aoid === transactionId) return
    if (paid > 0 || order.status !== 'unpaid') throw new HttpError(409, '订单状态与支付记录不一致', 'PAYMENT_RECORD_CONFLICT')
    await connection.execute(
      `UPDATE orders SET status = 'waiting', paid_amount = ?, payment_aoid = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?`,
      [centsToMoney(cents), transactionId, orderId]
    )
    await connection.execute(
      "UPDATE user_coupons SET status = 'used', used_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE used_order_id = ? AND status = 'available'", [orderId]
    )
    await queueUrgentOrderAlert(connection, orderId)
    await queueNewOrderRiderEmail(connection, orderId)
  })
}

async function refreshWechatPayment(orderId, user) {
  const [rows] = await pool.execute(
    'SELECT status, payment_account, payment_method, payment_merchant_id, paid_amount FROM orders WHERE id = ? AND user_id = ? LIMIT 1',
    [orderId, user.id]
  )
  const order = rows[0]
  if (!order || order.payment_account !== wechatPay.ACCOUNT || order.payment_method !== wechatPay.METHOD ||
      order.payment_merchant_id !== wechatPay.merchantId) throw new HttpError(404, '微信支付订单不存在', 'PAYMENT_ORDER_NOT_FOUND')
  if (Number(order.paid_amount) > 0) return true
  let task = wechatQueryTasks.get(orderId)
  if (!task) {
    task = (async () => {
      let result
      try { result = await wechatPay.queryOrder(orderId) }
      catch (error) { if (['ORDER_NOT_EXIST', 'ORDERNOTEXIST'].includes(error.providerCode)) return false; throw error }
      if (result.trade_state !== 'SUCCESS') return false
      await confirmWechatPayment(result, orderId)
      return true
    })().finally(() => wechatQueryTasks.delete(orderId))
    wechatQueryTasks.set(orderId, task)
  }
  return task
}

// Query before closing cancelled provider orders. A payment that won the race is refunded by the existing late-payment path.
async function closeCancelledWechatPayments() {
  if (!wechatPay.ready) return
  const [rows] = await pool.execute(
    `SELECT id FROM orders WHERE payment_account = 'wechat_pay' AND status = 'cancelled'
       AND payment_merchant_id = ? AND payment_closed_at IS NULL AND paid_amount = 0
       AND cancelled_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 SECOND)
       AND cancelled_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)
       ORDER BY cancelled_at, id LIMIT 20`, [wechatPay.merchantId]
  )
  for (const { id } of rows) {
    try {
      let result
      try { result = await wechatPay.queryOrder(id) }
      catch (error) { if (!['ORDER_NOT_EXIST', 'ORDERNOTEXIST'].includes(error.providerCode)) throw error }
      if (result && (result.out_trade_no !== id || result.mchid !== wechatPay.merchantId || result.appid !== config.wechatNewAppId)) {
        throw new HttpError(409, '微信查单与本地订单不匹配', 'PAYMENT_RECORD_CONFLICT')
      }
      if (result?.trade_state === 'SUCCESS') { await confirmWechatPayment(result, id); continue }
      if (result && result.trade_state !== 'CLOSED') {
        if (result.trade_state !== 'NOTPAY') continue
        await wechatPay.closeOrder(id)
      }
      await pool.execute(`UPDATE orders SET payment_closed_at = UTC_TIMESTAMP() WHERE id = ?
        AND status = 'cancelled' AND payment_account = 'wechat_pay' AND paid_amount = 0`, [id])
    } catch (error) {
      console.error(JSON.stringify({ message: 'wechat pay close pending', order_id: id, code: error.providerCode || error.code }))
    }
  }
}

// Kept live with the original credentials even when new JSAPI orders are disabled.
router.post('/payment/wechat/notify', asyncRoute(async (request, response) => {
  const result = wechatPay.decodeNotification(request.headers, request.wechatPayRawBody)
  await confirmWechatPayment(result)
  return response.status(204).send()
}))

router.post('/payment/wechat/confirm', authenticateMini, asyncRoute(async (request, response) => {
  if (!request.miniAppId || request.miniAppId !== config.wechatNewAppId) throw new HttpError(403, '该小程序不支持微信查单', 'WECHAT_APP_UNSUPPORTED')
  const orderId = request.body?.orderId
  if (typeof orderId !== 'string' || !/^[a-zA-Z0-9_-]{6,32}$/.test(orderId)) throw new HttpError(400, '订单号无效', 'INVALID_PAYMENT_PARAMS')
  return ok(response, { paid: await refreshWechatPayment(orderId, request.miniUser) })
}))

// POST /mini/payment/sign — 默认仅新版微信直付；显式开启才允许旧端签单。
router.post('/payment/sign', authenticateMini, asyncRoute(async (request, response) => {
  if (!xorpayNewPaymentsEnabled && (!request.miniAppId || request.miniAppId !== config.wechatNewAppId)) {
    throw new HttpError(403, '旧版已停止支付，请打开新版「校园递小帮」下单', 'LEGACY_PAYMENT_DISABLED')
  }
  const orderId = String(request.body && request.body.orderId || '').trim()
  if (!orderId || orderId.length > 32) {
    throw new HttpError(400, '订单号无效', 'INVALID_PAYMENT_PARAMS')
  }
  const cashierSupported = !!(request.body && request.body.cashierSupported === true)
  const taskKey = `${request.miniAppId || 'legacy'}:${request.miniUser.id}:${orderId}:${cashierSupported}`
  let task = signingTasks.get(taskKey)
  if (!task) {
    task = createPaymentSign(orderId, request.miniUser, cashierSupported, request.miniAppId).finally(() => signingTasks.delete(taskKey))
    signingTasks.set(taskKey, task)
  }
  return ok(response, await task)
}))

// POST /mini/payment/callback — XorPay 异步通知
router.post('/payment/callback', asyncRoute(async (request, response) => {
  const body = request.body || {}
  const { aoid, order_id, pay_price, pay_time, sign } = body
  const actualCents = moneyToCents(pay_price)
  if (!order_id || !aoid || !sign || !Number.isSafeInteger(actualCents) || actualCents <= 0) {
    response.status(400).send('fail')
    return
  }
  const callbackAccount = getPaymentCallbackAccount(body)
  if (!callbackAccount) {
    console.error(JSON.stringify({ level: 'error', message: 'xorpay callback sign mismatch', order_id, aoid }))
    response.status(400).send('fail')
    return
  }
  console.log(JSON.stringify({ level: 'info', message: 'xorpay callback received', order_id, aoid, pay_price }))
  await transaction(async connection => {
    const [rows] = await connection.execute(
      `SELECT id, user_id, status, original_price, coupon_discount, paid_amount, payment_aoid, payment_account
         FROM orders WHERE id = ? LIMIT 1 FOR UPDATE`,
      [order_id]
    )
    const order = rows[0]
    if (!order) throw new HttpError(404, '支付订单不存在', 'PAYMENT_ORDER_NOT_FOUND')
    if (callbackAccount !== (order.payment_account ?? LEGACY_PAYMENT_ACCOUNT)) {
      throw new HttpError(409, '支付回调与订单收款账号不符', 'PAYMENT_ACCOUNT_MISMATCH')
    }
    const expectedCents = orderPayableCents(order)
    const storedAoid = String(order.payment_aoid || '').trim()
    const amountMatches = expectedCents === actualCents && actualCents > 0
    // XorPay 回调极端情况下可能先于签单响应写回 aoid；有效签名且金额一致时允许首次绑定。
    const aoidMatches = !storedAoid || storedAoid === String(aoid)
    const paidCents = moneyToCents(order.paid_amount) || 0

    if (amountMatches && aoidMatches) {
      if (order.status === 'cancelled') {
        await recordCancelledPayment(connection, order, {
          amountCents: actualCents,
          paymentAoid: aoid,
          reason: 'late_payment'
        })
        return
      }
      if (paidCents > 0) {
        if (paidCents !== actualCents) {
          throw new HttpError(409, '支付金额记录冲突', 'PAYMENT_RECORD_CONFLICT')
        }
        return
      }
      if (!['unpaid', 'waiting'].includes(order.status)) {
        throw new HttpError(409, '订单状态与支付记录不一致', 'PAYMENT_STATE_CONFLICT')
      }
      await connection.execute(
        `UPDATE orders
            SET status = 'waiting', paid_amount = ?,
                payment_aoid = COALESCE(NULLIF(payment_aoid, ''), ?), updated_at = UTC_TIMESTAMP()
          WHERE id = ?`,
        [centsToMoney(actualCents), aoid, order_id]
      )
      await connection.execute(
        "UPDATE user_coupons SET status = 'used', used_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE used_order_id = ? AND status = 'available'",
        [order_id]
      )
      await queueUrgentOrderAlert(connection, order_id)
      await queueNewOrderRiderEmail(connection, order_id)
      return
    }

    if (['unpaid', 'waiting'].includes(order.status)) {
      await cancelLockedOrder(connection, order, 'amount_mismatch', {
        paidAmountCents: actualCents,
        paymentAoid: aoid
      })
      return
    }
    if (order.status === 'cancelled') {
      await recordCancelledPayment(connection, order, {
        amountCents: actualCents,
        paymentAoid: aoid,
        reason: amountMatches ? 'late_payment' : 'amount_mismatch'
      })
      return
    }

    const refund = await ensureRefundRecord(connection, {
      orderId: order.id,
      paymentAoid: aoid,
      amountCents: actualCents,
      reason: 'amount_mismatch'
    })
    if (refund && refund.status !== 'succeeded') {
      await connection.execute(
        "UPDATE order_refunds SET status = 'manual_review', last_error = '进行中订单收到异常支付回调，需要人工核对', updated_at = UTC_TIMESTAMP() WHERE id = ?",
        [refund.id]
      )
    }
    if (!['completed', 'disputed'].includes(order.status)) {
      await connection.execute("UPDATE orders SET status = 'disputed', updated_at = UTC_TIMESTAMP() WHERE id = ?", [order.id])
    }
  })
  console.log(JSON.stringify({ level: 'info', message: 'native payment confirmed', order_id, pay_price }))
  response.send('success')
}))

// GET /mini/payment/qr/:file — 公开返回支付二维码图片（供小程序长按「识别图中二维码」）
router.get('/payment/qr/:file', asyncRoute(async (request, response) => {
  const file = String(request.params.file || '')
  if (!/^[a-f0-9]{32}\.png$/.test(file)) throw new HttpError(404, '二维码不存在', 'PAYMENT_QR_NOT_FOUND')
  let buffer
  try {
    buffer = await fs.readFile(path.join(config.uploadDir, 'qr', file))
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new HttpError(404, '二维码不存在或已过期', 'PAYMENT_QR_NOT_FOUND')
    throw error
  }
  response.type('image/png')
  response.setHeader('Cache-Control', 'public, max-age=300')
  return response.send(buffer)
}))

module.exports = router
module.exports.refundOrder = refundOrder
module.exports.closeCancelledWechatPayments = closeCancelledWechatPayments
