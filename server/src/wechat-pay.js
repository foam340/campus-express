const crypto = require('node:crypto')
const fs = require('node:fs')
const https = require('node:https')
const config = require('./config')
const { HttpError } = require('./http')

const ACCOUNT = 'wechat_pay'
const METHOD = 'jsapi'
const env = name => String(process.env[name] || '').trim()
const enabled = env('WECHAT_PAY_ENABLED') === 'true'
const merchantId = env('WECHAT_PAY_MCH_ID')
const serial = env('WECHAT_PAY_CERT_SERIAL')
const publicKeyId = env('WECHAT_PAY_PUBLIC_KEY_ID')
const apiKey = Buffer.from(env('WECHAT_PAY_API_V3_KEY'), 'utf8')
const notifyUrl = env('WECHAT_PAY_NOTIFY_URL')
const privatePath = env('WECHAT_PAY_PRIVATE_KEY_PATH')
const publicPath = env('WECHAT_PAY_PUBLIC_KEY_PATH')
const ready = Boolean(config.wechatNewAppId && /^\d{6,32}$/.test(merchantId) && /^[0-9a-f]{16,64}$/i.test(serial) && /^PUB_KEY_ID_\d+$/.test(publicKeyId) && apiKey.length === 32 && privatePath && publicPath && /^https:\/\/[^/?#]+\/mini\/payment\/wechat\/notify$/.test(notifyUrl))
let privateKey, publicKey

function keys() {
  if (!ready) throw new HttpError(503, '微信支付暂不可用', 'WECHAT_PAY_UNAVAILABLE')
  try {
    privateKey ||= crypto.createPrivateKey(fs.readFileSync(privatePath))
    publicKey ||= crypto.createPublicKey(fs.readFileSync(publicPath))
    if (privateKey.asymmetricKeyType !== 'rsa' || publicKey.asymmetricKeyType !== 'rsa') throw new Error()
  } catch {
    throw new HttpError(503, '微信支付暂不可用', 'WECHAT_PAY_UNAVAILABLE')
  }
}
if (enabled) keys()

function sign(message) { return crypto.sign('RSA-SHA256', Buffer.from(message), privateKey).toString('base64') }
function nonce() { return crypto.randomBytes(16).toString('hex') }
function timestamp() { return String(Math.floor(Date.now() / 1000)) }
function badSignature() { return new HttpError(400, '微信支付签名校验失败', 'WECHAT_PAY_BAD_SIGNATURE') }

function verifyMessage(headers, raw) {
  keys()
  const ts = headers['wechatpay-timestamp'], n = headers['wechatpay-nonce'], sig = headers['wechatpay-signature']
  if (headers['wechatpay-serial'] !== publicKeyId || typeof ts !== 'string' || !/^\d{10}$/.test(ts) || Math.abs(Number(timestamp()) - Number(ts)) > 300 ||
      typeof n !== 'string' || !n || typeof sig !== 'string' || !Buffer.isBuffer(raw)) throw badSignature()
  const message = Buffer.concat([Buffer.from(`${ts}\n${n}\n`), raw, Buffer.from('\n')])
  if (!crypto.verify('RSA-SHA256', message, publicKey, Buffer.from(sig, 'base64'))) throw badSignature()
}

function transportError() { return new HttpError(502, '微信支付结果暂未确认，请稍后查询', 'WECHAT_PAY_RESULT_UNKNOWN') }
function call(method, path, data) {
  keys()
  const body = data ? JSON.stringify(data) : ''
  const ts = timestamp(), n = nonce()
  const signature = sign(`${method}\n${path}\n${ts}\n${n}\n${body}\n`)
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: 'api.mch.weixin.qq.com', method, path, timeout: config.wechatRequestTimeout,
      headers: {
        Authorization: `WECHATPAY2-SHA256-RSA2048 mchid="${merchantId}",nonce_str="${n}",timestamp="${ts}",serial_no="${serial}",signature="${signature}"`,
        'Wechatpay-Serial': publicKeyId, 'User-Agent': 'campus-express-api', Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {})
      }
    }, res => {
      const chunks = []; let size = 0
      res.on('error', () => reject(transportError()))
      res.on('aborted', () => reject(transportError()))
      res.on('data', chunk => {
        size += chunk.length
        if (size > 65536) req.destroy(transportError())
        else chunks.push(chunk)
      })
      res.on('end', () => {
        try {
          const raw = Buffer.concat(chunks)
          // Empty close acknowledgements only affect retry scheduling, never mark a payment successful.
          if (res.headers['wechatpay-signature'] || (res.statusCode >= 200 && res.statusCode < 300 && res.statusCode !== 204)) verifyMessage(res.headers, raw)
          const result = raw.length ? JSON.parse(raw) : null
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const error = transportError()
            error.providerCode = /^[A-Z0-9_]{1,48}$/.test(result?.code || '') ? result.code : ''
            throw error
          }
          resolve(result)
        } catch (error) { reject(error.providerCode ? error : transportError()) }
      })
    })
    req.on('timeout', () => req.destroy(transportError()))
    req.on('error', () => reject(transportError()))
    req.end(body || undefined)
  })
}

async function signOrder(orderId, openid, cents, expiresAt) {
  const timeExpire = new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, '+00:00')
  const result = await call('POST', '/v3/pay/transactions/jsapi', {
    appid: config.wechatNewAppId, mchid: merchantId, description: '校园递小帮代取服务', out_trade_no: orderId,
    notify_url: notifyUrl, time_expire: timeExpire, amount: { total: cents, currency: 'CNY' }, payer: { openid }
  })
  if (typeof result?.prepay_id !== 'string' || !/^[\w-]{1,128}$/.test(result.prepay_id)) throw transportError()
  const timeStamp = timestamp(), nonceStr = nonce(), packageValue = `prepay_id=${result.prepay_id}`
  return { timeStamp, nonceStr, package: packageValue, signType: 'RSA', paySign: sign(`${config.wechatNewAppId}\n${timeStamp}\n${nonceStr}\n${packageValue}\n`) }
}

function decodeNotification(headers, raw) {
  verifyMessage(headers, raw)
  try {
    const event = JSON.parse(raw)
    const { algorithm, ciphertext, associated_data, nonce: iv } = event.resource
    if (event.event_type !== 'TRANSACTION.SUCCESS' || algorithm !== 'AEAD_AES_256_GCM') throw new Error()
    const encrypted = Buffer.from(ciphertext, 'base64')
    const decipher = crypto.createDecipheriv('aes-256-gcm', apiKey, Buffer.from(iv, 'utf8'), { authTagLength: 16 })
    decipher.setAAD(Buffer.from(associated_data || '', 'utf8'))
    decipher.setAuthTag(encrypted.subarray(-16))
    return JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]))
  } catch { throw new HttpError(400, '微信支付通知内容无效', 'WECHAT_PAY_BAD_NOTIFICATION') }
}

function queryOrder(orderId) { return call('GET', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderId)}?mchid=${merchantId}`) }
function closeOrder(orderId) { return call('POST', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderId)}/close`, { mchid: merchantId }) }
function refundNumber(orderId) { return `CE${crypto.createHash('sha256').update(orderId).digest('hex').slice(0, 48)}` }
async function refundPayment({ orderId, transactionId, cents, total, attempt }) {
  const outRefundNo = refundNumber(orderId)
  let result
  if (attempt > 1) {
    try { result = await call('GET', `/v3/refund/domestic/refunds/${outRefundNo}`) }
    catch (error) { if (error.providerCode !== 'RESOURCE_NOT_EXISTS') throw error }
  }
  if (!result) result = await call('POST', '/v3/refund/domestic/refunds', {
    transaction_id: transactionId, out_refund_no: outRefundNo, reason: '校园递小帮订单退款',
    amount: { refund: cents, total, currency: 'CNY' }
  })
  if (result?.out_refund_no !== outRefundNo || result.transaction_id !== transactionId || result.out_trade_no !== orderId ||
      result.amount?.total !== total || result.amount?.refund !== cents) throw transportError()
  return result.status
}

module.exports = { ACCOUNT, METHOD, enabled, ready, merchantId, signOrder, queryOrder, closeOrder, decodeNotification, refundPayment }
