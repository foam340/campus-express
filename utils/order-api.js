const { request } = require('./request')
const { openUploadSession, createUploadSession, assertUploadSession, closeUploadSession, resetUploadSessions, UPLOAD_SCOPES, uploadPickup, uploadDelivery } = require('./upload')
const { apiBaseUrl, wechatDirectPay } = require('../config/index')
const { BUSINESS, CAMPUSES } = require('../config/constants')

// 服务端未完成的幂等记录保留 5 分钟。超过安全重试窗口时只提示回查。
const SUBMISSION_REPLAY_MS = 4 * 60 * 1000
let submissionSequence = 0

function submissionNeedsCheck() {
  const error = new Error('上次提交结果未确认，请先到订单或任务中核对')
  error.code = 'SUBMISSION_RESULT_UNKNOWN'
  return error
}

// Persist only the unresolved marker, not the address, photos, or order body.
// It survives leaving the form, restarting the app, and logging back into the same account.
const PICKUP_REVIEW_WAIT_MS = 5 * 60 * 1000
function pickupReviewKey() {
  const id = require('./store').getUser()?.id
  if (!id) throw new Error('请先登录再提交订单')
  return `campus_pickup_pending:${id}`
}
function getPendingPickupReview() {
  try { return wx.getStorageSync(pickupReviewKey()) || null } catch (_) { return null }
}
function clearPendingPickupReview(expectedKey) {
  const key = pickupReviewKey()
  if (wx.getStorageSync(key)?.requestKey !== expectedKey) return false
  wx.removeStorageSync(key)
  return true
}
function confirmPickupReview(expectedKey) {
  const pending = getPendingPickupReview()
  if (!pending || pending.requestKey !== expectedKey || Date.now() - pending.startedAt < PICKUP_REVIEW_WAIT_MS) return false
  return clearPendingPickupReview(expectedKey)
}
function pickupReviewRequired() {
  const error = submissionNeedsCheck()
  error.code = 'PICKUP_REVIEW_REQUIRED'
  return error
}

function isUncertainSubmission(error) {
  const status = Number(error && error.statusCode)
  return !status || status >= 500 || status === 408 || status === 425 || status === 429 ||
    /^IDEMPOTENCY_(IN_PROGRESS|EXPIRED|FINALIZE_FAILED)$/.test(error && error.code || '')
}

function submitWithUploads(form, scope, intent, prepare) {
  const session = form || openUploadSession(scope)
  const signature = JSON.stringify(intent)
  const check = () => assertUploadSession(session, scope)
  const pickup = scope === UPLOAD_SCOPES.pickup
  let reviewKey
  const verifyPickupMarker = () => {
    if (!pickup) return
    const stored = wx.getStorageSync(reviewKey)
    if (stored && (!session.pending || stored.requestKey !== session.pending.options.idempotencyKey)) throw pickupReviewRequired()
    if (!stored && session.pending?.recorded) {
      session.pending = null
      session.cache.clear()
      throw submissionNeedsCheck()
    }
  }
  try {
    check()
    if (pickup) reviewKey = pickupReviewKey()
    verifyPickupMarker()
  } catch (error) { return Promise.reject(error) }
  if (session.submission) return session.submission.signature === signature ? session.submission.promise : Promise.reject(submissionNeedsCheck())
  if (session.pending && (session.pending.signature !== signature || session.pending.blocked || Date.now() >= session.pending.replayUntil)) {
    return Promise.reject(submissionNeedsCheck())
  }

  const active = { signature }
  const finish = () => { if (session.submission === active) session.submission = null }
  session.submission = active
  active.promise = Promise.resolve().then(async () => {
    check()
    if (!session.pending) {
      const options = await prepare(session)
      check()
      verifyPickupMarker()
      session.pending = {
        signature, replayUntil: Date.now() + SUBMISSION_REPLAY_MS, uncertain: false, blocked: false,
        options: { ...options, checkContext: check, retry: 0,
          idempotent: true, idempotencyKey: `${Date.now()}-${++submissionSequence}-${Math.random().toString(36).slice(2, 12)}` }
      }
    }
    const pending = session.pending
    if (pickup && !pending.recorded) {
      try {
        wx.setStorageSync(reviewKey, { requestKey: pending.options.idempotencyKey, startedAt: Date.now() })
        pending.recorded = true
      } catch (_) {
        session.pending = null
        throw new Error('无法保存提交状态，请检查小程序存储后重试')
      }
    }
    const releasePickupMarker = () => {
      if (pickup && wx.getStorageSync(reviewKey)?.requestKey === pending.options.idempotencyKey) wx.removeStorageSync(reviewKey)
    }
    try {
      const response = await request(pending.options)
      if (!response || !response.order) throw submissionNeedsCheck()
      releasePickupMarker()
      check()
      session.pending = null
      session.cache.clear()
      return response.order
    } catch (error) {
      check()
      if (isUncertainSubmission(error) || pending.uncertain) {
        // A later rejection might be for an upload already attached by the first request.
        // Never invalidate/re-upload that batch while the original outcome is unknown.
        pending.blocked = !isUncertainSubmission(error) ||
          /^IDEMPOTENCY_(EXPIRED|FINALIZE_FAILED)$/.test(error && error.code || '')
        pending.uncertain = true
        throw submissionNeedsCheck()
      }
      releasePickupMarker()
      session.pending = null
      if (error && (error.code === 'PICKUP_UPLOAD_INVALID' || error.code === 'DELIVERY_UPLOAD_INVALID')) session.cache.clear()
      throw error
    }
  }).finally(finish)
  return active.promise
}

function listMyOrders(options = {}) {
  return request({ url: '/mini/orders', showLoading: false, dedupe: !options.fresh, cacheKey: options.fresh ? undefined : 'remote_my_orders',
    checkContext: options.checkContext, validate: options.fresh ? data => Array.isArray(data?.items) : undefined })
    .then(data => Array.isArray(data && data.items) ? data.items : [])
}
function getCurrentUser(options = {}) { return request({ url: '/mini/me', showLoading: false, silentErrors: options.silentErrors === true }).then(data => data && data.user ? data.user : null) }
function getOrder(id) { return request({ url: `/mini/orders/${encodeURIComponent(id)}`, showLoading: false }).then(data => data && data.order ? data : null) }
function listCoupons() { return request({ url: '/mini/coupons', showLoading: false }).then(data => Array.isArray(data && data.items) ? data.items : []) }
function getHomeOverview(checkContext) {
  return request({ url: '/mini/home', showLoading: false, dedupe: false, checkContext }).then(data => ({
    orders: Array.isArray(data && data.orders) ? data.orders : [],
    coupons: Array.isArray(data && data.coupons) ? data.coupons : [],
    settings: data && data.settings && typeof data.settings === 'object' ? data.settings : null
  }))
}
function redeemCoupon(code) { return request({ url: '/mini/coupons/redeem', method: 'POST', data: { code }, idempotent: true }).then(data => data && data.coupon ? data.coupon : null) }

function createOrder(payload, form) {
  const input = payload || {}
  if (Array.isArray(input.items)) {
    const items = input.items.filter(item => item && item.image && item.scope && item.size).slice(0, 8)
    if (!items.length || items.length !== input.items.length) return Promise.reject(new Error('ORDER_ITEMS_INCOMPLETE'))
    return submitWithUploads(form, UPLOAD_SCOPES.pickup, ['express', input], async session => {
      const { results: uploadIds } = await createUploadSession(session, items.map(item => item.image), uploadPickup, 3)
      const data = {
        items: items.map((item, index) => ({ scope: item.scope, size: item.size, uploadId: uploadIds[index] })),
        urgency: input.urgency,
        noUpstairs: !input.toDoor,
        note: input.note || '',
        couponId: input.couponId || '',
        pricingVersion: Math.max(0, Math.floor(Number(input.pricingVersion) || 0)),
        quotedTotal: Math.max(0, Number(input.quotedTotal) || 0)
      }
      // 石牌校区附加字段：取件驿站 + 楼栋 + 房号。
      if (input.pickupStation) data.pickupStation = input.pickupStation
      if (input.building) data.building = input.building
      if (input.room) data.room = input.room
      return { url: '/mini/orders', method: 'POST', data, errorMessage: 'ORDER_CREATE_FAILED' }
    })
  }
  const paths = Array.isArray(input.images) ? input.images.filter(Boolean).slice(0, BUSINESS.maxUploadImages) : []
  if (!paths.length) return Promise.reject(new Error('PICKUP_IMAGE_REQUIRED'))
  return submitWithUploads(form, UPLOAD_SCOPES.pickup, ['legacy-express', input], async session => {
    const { results: uploadIds } = await createUploadSession(session, paths, uploadPickup, 3)
    return {
      url: '/mini/orders', method: 'POST', errorMessage: 'ORDER_CREATE_FAILED',
      // 送到门口 → noUpstairs=false；楼下自取 → noUpstairs=true。
      data: { urgency: input.urgency, scope: input.scope, pieces: input.pieces, isLarge: !!input.isLarge, noUpstairs: !input.toDoor, note: input.note || '', couponId: input.couponId || '', uploadIds }
    }
  })
}

function createFoodOrder(payload, form) {
  const input = payload || {}
  const pickupPoint = String(input.pickupPoint || '')
  if (!pickupPoint) return Promise.reject(new Error('FOOD_PICKUP_POINT_REQUIRED'))
  const paths = Array.isArray(input.pickupImages) ? input.pickupImages.slice() : [String(input.pickupImage || '')].filter(Boolean)
  if (!paths.length || paths.some(path => typeof path !== 'string' || !path)) return Promise.reject(new Error('PICKUP_IMAGE_REQUIRED'))
  return submitWithUploads(form, UPLOAD_SCOPES.pickup, ['food', input], async session => {
    const { results: uploadIds } = await createUploadSession(session, paths, uploadPickup, 3)
    return {
      url: '/mini/orders', method: 'POST', errorMessage: 'ORDER_CREATE_FAILED',
      data: {
        // Single-image orders keep the old protocol. Multi-image orders must not silently fall back to one image.
        orderType: 'food', pickupPoint, ...(uploadIds.length === 1 ? { uploadId: uploadIds[0] } : { uploadIds }),
        pickupCode: String(input.pickupCode || ''), merchantName: String(input.merchantName || ''),
        noUpstairs: input.noUpstairs === true,
        note: String(input.note || ''), couponId: String(input.couponId || ''), quotedTotal: Math.max(0, Number(input.quotedTotal) || 0)
      }
    }
  })
}

function cancelOrder(id) {
  return request({ url: `/mini/orders/${encodeURIComponent(id)}/cancel`, method: 'POST', data: {}, idempotent: true })
    .then(data => ({ order: data && data.order, refund: data && data.refund || null }))
}
function confirmReceipt(id) { return request({ url: `/mini/orders/${encodeURIComponent(id)}/confirm-receipt`, method: 'POST', data: {}, idempotent: true }).then(data => data.order) }
function reportMissing(id) { return request({ url: `/mini/orders/${encodeURIComponent(id)}/report-missing`, method: 'POST', data: {}, idempotent: true }).then(data => data.order) }
function urgeOrder(id) {
  return request({ url: `/mini/orders/${encodeURIComponent(id)}/urge`, method: 'POST', data: {}, idempotent: true })
}

function applyRider(payload) {
  return request({ url: '/mini/rider/applications', method: 'POST', data: payload || {}, idempotent: true }).then(data => data && data.application ? data.application : null)
}
function listRiderHall() { return request({ url: '/mini/rider/hall', showLoading: false }).then(data => data || { items: [], activeCount: 0 }) }
function acceptOrder(id, checkContext) { return request({ url: `/mini/rider/orders/${encodeURIComponent(id)}/accept`, method: 'POST', idempotent: true, data: {}, checkContext }).then(data => data.order) }
// 骑手转单：把已接单未取件的单放回接单大厅。
function transferOrder(id, reason) {
  return request({ url: `/mini/rider/orders/${encodeURIComponent(id)}/transfer`, method: 'POST', idempotent: true, data: { reason: reason || '' } })
    .then(data => data && data.order)
}
function listRiderTasks() {
  return request({ url: '/mini/rider/tasks', showLoading: false }).then(data => ({
    items: Array.isArray(data && data.items) ? data.items : [],
    riderProgress: data && data.riderProgress && typeof data.riderProgress === 'object' ? data.riderProgress : null
  }))
}
function updateRiderStatus(id, action, deliveryImages, form) {
  const url = `/mini/rider/orders/${encodeURIComponent(id)}/status`
  if (action !== 'delivered') {
    return request({ url, method: 'POST', idempotent: true, data: { action, deliveryUploadIds: [] } }).then(data => data.order)
  }
  const paths = Array.isArray(deliveryImages) ? deliveryImages.filter(Boolean).slice(0, 3) : []
  return submitWithUploads(form, UPLOAD_SCOPES.delivery, [id, action, paths], async session => {
    const { results: deliveryUploadIds } = await createUploadSession(session, paths, uploadDelivery, 3)
    return { url, method: 'POST', data: { action, deliveryUploadIds } }
  })
}
function getRiderWallet() { return request({ url: '/mini/rider/wallet', showLoading: false }).then(data => data || { balance: {}, records: [] }) }
function requestWithdrawal(amount) { return request({ url: '/mini/rider/withdrawals', method: 'POST', idempotent: true, data: { amount } }).then(data => data && data.withdrawal ? data.withdrawal : null) }
function supportsXorPayCashier() {
  if (typeof wx === 'undefined' || typeof wx.navigateToMiniProgram !== 'function') return false
  // This XorPay cashier currently blocks payment on iOS. Only Android opts in.
  try {
    const info = typeof wx.getDeviceInfo === 'function' ? wx.getDeviceInfo()
      : typeof wx.getSystemInfoSync === 'function' ? wx.getSystemInfoSync() : null
    return String(info && info.platform || '').trim().toLowerCase() === 'android'
  } catch (error) {
    return false
  }
}
function getPaymentSign(orderId) {
  return request({ url: '/mini/payment/sign', method: 'POST', data: { orderId, cashierSupported: !wechatDirectPay && supportsXorPayCashier() }, idempotent: true }).then(data => {
    if (wechatDirectPay && (!data || (!data.jsapi && data.paymentConfirmed !== true))) throw new Error('微信支付尚未就绪')
    if (!data) return null
    if (data.qrImageUrl && !/^https:\/\//.test(data.qrImageUrl) && apiBaseUrl) {
      data.qrImageUrl = `${apiBaseUrl.replace(/\/$/, '')}/${String(data.qrImageUrl).replace(/^\//, '')}`
    }
    return data
  })
}
function confirmWechatPayment(orderId) {
  return request({ url: '/mini/payment/wechat/confirm', method: 'POST', data: { orderId }, retry: 0, showLoading: false, silentErrors: true })
}
function submitFeedback(payload) { return request({ url: '/mini/feedback', method: 'POST', idempotent: true, data: payload || {} }).then(data => data || null) }
function getMiniSettings(campus) {
  const query = campus && campus !== CAMPUSES[0] ? '?campus=' + encodeURIComponent(campus) : ''
  return request({ url: `/mini/settings${query}`, showLoading: false, skipAuth: true }).then(data => ({
    newAppGuestBrowse: !!(data && data.newAppGuestBrowse === true),
    serviceStatus: data && data.serviceStatus === 'closed' ? 'closed' : 'open',
    serviceNotice: (data && typeof data.serviceNotice === 'string' ? data.serviceNotice : '') || '',
    observationHours: Math.max(1, Number(data && data.observationHours) || 24),
    expressDeliveryCloseTime: data && typeof data.expressDeliveryCloseTime === 'string' ? data.expressDeliveryCloseTime : '',
    itemPricing: data && data.itemPricing && typeof data.itemPricing === 'object' ? data.itemPricing : null
  }))
}
// 骑手收新单通知邮箱（可选，留空=不接收）；存 riders.email。返回 { email, warning }。
function updateRiderEmail(email) {
  return request({ url: '/mini/rider/email', method: 'POST', idempotent: true, data: { email: email || '' } })
    .then(data => {
      const saved = (data && (typeof data.riderEmail === 'string' ? data.riderEmail : (typeof data.email === 'string' ? data.email : ''))) || email || ''
      const warning = (data && data.warning) || ''
      return { email: saved, warning }
    })
}
// 申请变更校区：后端校验未完订单/配送任务后即时生效，并返回新资料。
function submitCampusChange(payload) {
  return request({ url: '/mini/campus-change-requests', method: 'POST', idempotent: true, data: payload || {} })
    .then(data => data && data.request ? Object.assign({}, data.request, data.user ? { user: data.user } : {}) : null)
}

module.exports = {
  listMyOrders, getPendingPickupReview, confirmPickupReview, getCurrentUser, getOrder, listCoupons, getHomeOverview, redeemCoupon, createOrder, createFoodOrder, cancelOrder, confirmReceipt, reportMissing, urgeOrder,
  applyRider, listRiderHall, acceptOrder, transferOrder, listRiderTasks, updateRiderStatus, getRiderWallet, requestWithdrawal,
  getPaymentSign, confirmWechatPayment, submitFeedback, getMiniSettings, updateRiderEmail, submitCampusChange,
  openUploadSession, closeUploadSession, resetUploadSessions, UPLOAD_SCOPES
}
