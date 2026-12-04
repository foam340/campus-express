const crypto = require('crypto')
const https = require('https')

const LEGACY_PAYMENT_ACCOUNT = 'legacy'
const SOLE_PROPRIETOR_ACCOUNT = 'sole_proprietor'
const accountConfig = (aid, secret) => ({ aid: String(aid || '').trim(), secret: String(secret || '').trim() })
const accounts = new Map([
  [LEGACY_PAYMENT_ACCOUNT, accountConfig(process.env.XORPAY_AID, process.env.XORPAY_SECRET)],
  [SOLE_PROPRIETOR_ACCOUNT, accountConfig(process.env.XORPAY_SOLE_PROPRIETOR_AID, process.env.XORPAY_SOLE_PROPRIETOR_SECRET)]
])
const activePaymentAccount = String(process.env.XORPAY_ACTIVE_ACCOUNT || LEGACY_PAYMENT_ACCOUNT).trim()
const legacy = accounts.get(LEGACY_PAYMENT_ACCOUNT)
const soleProprietor = accounts.get(SOLE_PROPRIETOR_ACCOUNT)
const cashierCredentialsConfigured = Boolean(soleProprietor.aid && soleProprietor.secret)

if (!accounts.has(activePaymentAccount)) throw new Error('XORPAY_ACTIVE_ACCOUNT 配置无效')
if (soleProprietor.aid || soleProprietor.secret || activePaymentAccount === SOLE_PROPRIETOR_ACCOUNT) {
  // 回调没有 AID，两个并行账户必须能通过各自的签名区分。旧凭据还用于历史退款。
  if (!legacy.aid || !legacy.secret || !soleProprietor.aid || !soleProprietor.secret ||
      soleProprietor.aid === legacy.aid || soleProprietor.secret === legacy.secret) {
    throw new Error('XorPay 双账号需配置两套不同且完整的收款凭据')
  }
}

function requireCredentials(account) {
  const credentials = accounts.get(account)
  if (!credentials || !credentials.aid || !credentials.secret) {
    const error = new Error('XorPay 支付配置缺失')
    error.code = 'XORPAY_NOT_CONFIGURED'
    throw error
  }
  return credentials
}

function md5(value) {
  return crypto.createHash('md5').update(String(value), 'utf8').digest('hex')
}

function postForm(pathname, params, operation) {
  return new Promise((resolve, reject) => {
    const payload = new URLSearchParams(params).toString()
    const request = https.request({
      hostname: 'xorpay.com',
      path: pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 10000
    }, response => {
      let data = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { data += chunk })
      response.on('end', () => {
        try {
          resolve(JSON.parse(data))
        } catch (parseError) {
          const error = new Error(`XorPay ${operation}响应解析失败`)
          error.code = 'XORPAY_INVALID_RESPONSE'
          error.ambiguous = operation === '退款'
          reject(error)
        }
      })
    })
    request.on('timeout', () => {
      const error = new Error(`XorPay ${operation}请求超时`)
      error.code = 'XORPAY_TIMEOUT'
      error.ambiguous = operation === '退款'
      request.destroy(error)
    })
    request.on('error', source => {
      if (source && source.code && /^XORPAY_/.test(source.code)) return reject(source)
      const error = new Error(`XorPay ${operation}请求失败：${source && source.message ? source.message : String(source)}`)
      error.code = source && source.code ? source.code : 'XORPAY_REQUEST_FAILED'
      error.ambiguous = operation === '退款'
      reject(error)
    })
    request.write(payload)
    request.end()
  })
}

async function createNativePayment({ name, price, orderId, notifyUrl, orderUid, expireSeconds = 600, account = LEGACY_PAYMENT_ACCOUNT }) {
  const { aid, secret } = requireCredentials(account)
  const params = {
    name,
    pay_type: 'native',
    price,
    order_id: orderId,
    notify_url: notifyUrl,
    expire: String(expireSeconds),
    sign: md5(`${name}native${price}${orderId}${notifyUrl}${secret}`)
  }
  if (orderUid) params.order_uid = String(orderUid)
  return postForm(`/api/pay/${encodeURIComponent(aid)}`, params, '支付')
}

// Give the cashier a signed order; the credential itself never leaves this module.
function createCashierParams({ name, price, orderId, notifyUrl, expireSeconds }) {
  const { aid, secret } = requireCredentials(SOLE_PROPRIETOR_ACCOUNT)
  return { aid, name, pay_type: 'jsapi', price, order_id: orderId, notify_url: notifyUrl,
    expire: String(expireSeconds), sign: md5(`${name}jsapi${price}${orderId}${notifyUrl}${secret}`) }
}

function getPaymentCallbackAccount({ aoid, order_id, pay_price, pay_time, sign }) {
  if (typeof sign !== 'string' || !/^[0-9a-f]{32}$/i.test(sign)) return null
  const actual = Buffer.from(sign, 'hex')
  const signedFields = `${String(aoid || '')}${String(order_id || '')}${String(pay_price || '')}${String(pay_time || '')}`
  for (const [account, { secret }] of accounts) {
    if (secret && crypto.timingSafeEqual(actual, Buffer.from(md5(signedFields + secret), 'hex'))) return account
  }
  return null
}

async function refundOrder(aoid, price, account = LEGACY_PAYMENT_ACCOUNT) {
  const { secret } = requireCredentials(account)
  const refundPrice = String(price)
  return postForm(`/api/refund/${encodeURIComponent(aoid)}`, {
    price: refundPrice,
    sign: md5(`${refundPrice}${secret}`)
  }, '退款')
}

module.exports = { LEGACY_PAYMENT_ACCOUNT, SOLE_PROPRIETOR_ACCOUNT, activePaymentAccount, cashierCredentialsConfigured, createNativePayment, createCashierParams, refundOrder, getPaymentCallbackAccount }
