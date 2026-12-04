const jwt = require('jsonwebtoken')
const config = require('./config')
const { pool } = require('./db')
const { HttpError, asyncRoute } = require('./http')

const TOKEN_OPTIONS = Object.freeze({
  algorithm: 'HS256',
  issuer: 'campus-express-api',
  audience: 'campus-express-mini'
})

function signToken(payload, subject, expiresIn) {
  return jwt.sign(payload, config.miniJwtSecret, Object.assign({}, TOKEN_OPTIONS, {
    subject: String(subject),
    expiresIn
  }))
}

function issueMiniToken(userId, appId) {
  return signToken({ type: 'mini_user', appId: appId || '' }, userId, config.miniJwtExpiresIn)
}

function issueRegistrationToken(identity) {
  return signToken({
    type: 'mini_registration',
    appId: identity.appId || '',
    unionid: String(identity.unionid || ''),
    linkUnionId: config.wechatAccountLinkEnabled && identity.appId === config.wechatNewAppId && validUnionId(identity.unionid)
      ? identity.unionid : undefined
  }, identity.openid, config.miniRegistrationExpiresIn)
}

function decodeExpiry(token) {
  const decoded = jwt.decode(token)
  return Number(decoded && decoded.exp) * 1000
}

function verifyToken(token, expectedType) {
  try {
    const payload = jwt.verify(token, config.miniJwtSecret, TOKEN_OPTIONS)
    if (!payload || payload.type !== expectedType || !payload.sub) throw new Error('invalid token payload')
    return payload
  } catch (error) {
    throw new HttpError(401, '登录状态已失效，请重新登录', 'MINI_TOKEN_EXPIRED')
  }
}

function readBearerToken(request) {
  const authorization = String(request.get('Authorization') || '')
  const match = authorization.match(/^Bearer\s+(.+)$/i)
  return match ? match[1].trim() : ''
}

function validUnionId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value)
}

async function rememberLegacyMiniUnionId(executor, user, identity) {
  if (!config.wechatAccountLinkCaptureEnabled || identity.appId || !validUnionId(identity.unionid) ||
      user.wechat_link_unionid === identity.unionid) return
  await executor.execute(
    `UPDATE users SET wechat_link_unionid = ? WHERE id = ? AND wechat_app_id = '' AND status = 'active'`, [identity.unionid, user.id]
  )
}

// Call inside the same transaction as a possible registration. The primary key
// serializes all new-app claims, including registration without a UnionID.
async function claimNewMiniIdentity(executor, appId, openid, userId) {
  if (!appId || appId !== config.wechatNewAppId) {
    throw new HttpError(401, '登录状态已失效，请重新登录', 'MINI_TOKEN_EXPIRED')
  }
  try {
    await executor.execute(
      'INSERT INTO mini_wechat_account_links (app_id, openid, user_id) VALUES (?, ?, ?)',
      [appId, openid, userId]
    )
  } catch (error) {
    if (error.code !== 'ER_DUP_ENTRY') throw error
    throw new HttpError(409, '账号关联状态已变化，请重新打开小程序', 'MINI_ACCOUNT_LINK_CONFLICT')
  }
}

async function resolveNewMiniUserId(executor, identity) {
  const { appId, openid, unionid } = identity
  if (!appId || appId !== config.wechatNewAppId) return null
  const [existing] = await executor.execute(
    'SELECT user_id FROM mini_wechat_account_links WHERE app_id = ? AND openid = ? LIMIT 1',
    [appId, openid]
  )
  if (existing[0]) return existing[0].user_id
  if (!config.wechatAccountLinkEnabled || !validUnionId(unionid)) return null

  const [candidates] = await executor.execute(
    `SELECT id, wechat_app_id, openid, status FROM users
      WHERE wechat_link_unionid = ? AND wechat_app_id = ''
      LIMIT 2 FOR UPDATE`, [unionid]
  )
  if (candidates.length !== 1) return null
  const candidate = candidates[0]
  if (!candidate.openid) return null
  if (candidate.status !== 'active') throw new HttpError(403, '用户账号已被停用', 'MINI_ACCOUNT_DISABLED')
  await claimNewMiniIdentity(executor, appId, openid, candidate.id)
  return candidate.id
}

const authenticateMini = asyncRoute(async (request, response, next) => {
  const token = readBearerToken(request)
  if (!token) throw new HttpError(401, '请先登录小程序', 'MINI_UNAUTHORIZED')
  const payload = verifyToken(token, 'mini_user')
  const appId = typeof payload.appId === 'string' ? payload.appId : ''
  if (appId && (!config.wechatNewAppId || appId !== config.wechatNewAppId)) {
    throw new HttpError(401, '小程序登录状态已失效，请重新登录', 'MINI_TOKEN_EXPIRED')
  }
  const [rows] = await pool.execute(
    `SELECT id, openid, unionid, nickname, phone, building, room, campus, address, status, created_at, updated_at
       FROM users
      WHERE id = ? AND wechat_app_id = ?
      LIMIT 1`,
    [String(payload.sub), appId]
  )
  let user = rows[0]
  if (!user && appId) {
    const [linked] = await pool.execute(
      `SELECT u.id, l.openid, u.unionid, u.nickname, u.phone, u.building, u.room, u.campus, u.address, u.status, u.created_at, u.updated_at
         FROM mini_wechat_account_links l JOIN users u ON u.id = l.user_id
        WHERE l.user_id = ? AND l.app_id = ?
        LIMIT 1`, [String(payload.sub), appId]
    )
    user = linked[0]
  }
  if (!user || user.status !== 'active') {
    throw new HttpError(401, '用户账号不可用', 'MINI_ACCOUNT_DISABLED')
  }
  request.miniAppId = appId
  request.miniUser = user
  next()
})

module.exports = {
  authenticateMini,
  claimNewMiniIdentity,
  rememberLegacyMiniUnionId,
  resolveNewMiniUserId,
  decodeExpiry,
  issueMiniToken,
  issueRegistrationToken,
  readBearerToken,
  verifyToken
}
