const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const { DEFAULT_CAMPUS, getCampusConfig } = require('../server/src/campus-config')
const root = path.resolve(__dirname, '..')

function load(file, dependencies = {}, globals = {}) {
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), {
    module, exports: module.exports, console, ...globals,
    require(name) { return Object.prototype.hasOwnProperty.call(dependencies, name) ? dependencies[name] : require(path.resolve(root, path.dirname(file), name)) }
  }, { filename: file })
  return module.exports
}

const newApp = 'wxffffffffffffff01'
function harness(existingUser, direct = false, linkedAuth) {
  const users = Array.isArray(existingUser) ? existingUser.map(user => ({ ...user })) : existingUser ? [{ ...existingUser }] : []
  const links = []
  const requests = [], writes = [], routes = new Map(), storage = new Map()
  const registrationToken = 'fixture-registration-token-not-valid-in-production'
  const openid = 'fixture-wechat-identity'
  const expiresAt = Date.now() + 3600000
  const wx = {
    login(options) { options.success({ code: 'fixture-wechat-code' }) },
    getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key)
  }
  const connection = { async execute(sql, values) {
    if (sql.includes('FROM mini_wechat_account_links l JOIN users')) {
      const link = links.find(link => String(link.user_id) === values[0] && link.app_id === values[1])
      return [link ? [{ ...users.find(user => user.id === link.user_id), openid: link.openid }] : []]
    }
    if (sql.includes('SELECT user_id FROM mini_wechat_account_links')) {
      return [links.filter(link => link.app_id === values[0] && link.openid === values[1])]
    }
    if (sql.includes('WHERE wechat_link_unionid = ?')) {
      assert(sql.includes("wechat_app_id = ''") && sql.includes('FOR UPDATE'))
      return [users.filter(user => user.wechat_link_unionid === values[0] && !user.wechat_app_id).slice(0, 2)]
    }
    if (sql.includes('INSERT INTO mini_wechat_account_links')) {
      const [app_id, openid, user_id] = values
      if (links.some(link => link.app_id === app_id && (link.openid === openid || link.user_id === user_id))) {
        throw Object.assign(new Error('Duplicate fixture identity'), { code: 'ER_DUP_ENTRY' })
      }
      links.push({ app_id, openid, user_id })
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('UPDATE users SET wechat_link_unionid = ?')) {
      users.find(user => user.id === values[1]).wechat_link_unionid = values[0]
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('FROM users') && sql.includes('WHERE id = ? AND wechat_app_id = ?')) {
      return [users.filter(user => String(user.id) === values[0] && (user.wechat_app_id || '') === values[1])]
    }
    if (sql.includes('FROM platform_settings')) {
      assert(!sql.includes('review_mode'), 'Settings must not read the retired flag')
      return [[{ review_mode: 1, new_app_guest_browse: values[0] === 'gqg' ? 0 : 1, service_status: values[0] === 'gqg' ? 'closed' : 'open', observation_hours: 24 }]]
    }
    if (sql.includes('FROM users u')) {
      return [users.filter(user => sql.includes('WHERE u.openid') ? user.openid === values[0] && (user.wechat_app_id || '') === values[1] : user.id === values[0])]
    }
    if (sql.includes('INSERT INTO users')) {
      const [identity, unionid, nickname, phone, building, room, campus, address, wechat_app_id] = values
      const user = { id: 900000001 + users.length, wechat_app_id, openid: identity, unionid, nickname, phone, building, room, campus, address, status: 'active' }
      users.push(user)
      writes.push('insert')
      return [{ insertId: user.id }]
    }
    if (sql.includes('UPDATE users')) {
      writes.push('update')
      throw new Error('Unexpected existing-user mutation')
    }
    throw new Error('Unexpected registration SQL')
  } }
  const router = {}
  for (const method of ['get', 'post', 'put']) router[method] = (route, ...handlers) => routes.set(method + ':' + route, handlers.at(-1))
  const realAuth = linkedAuth && load('server/src/mini-auth.js', {
    jsonwebtoken: require('../server/node_modules/jsonwebtoken'), './db': { pool: connection }, './config': linkedAuth
  })
  const actual = ['http', 'validation', 'business-rules', 'campus-config', 'item-pricing', 'order-privacy', 'rider-level']
  load('server/src/routes/mini.js', {
    express: { Router: () => router }, crypto: require('node:crypto'), 'express-rate-limit': () => () => {},
    '../config': { newAppOnlyRiderAcceptCampuses: [] },
    '../db': { pool: connection, transaction: callback => callback(connection) },
    '../wechat': { code2Session: async (code, appId) => {
      if (linkedAuth) return linkedAuth.identities[code]
      assert.equal(appId, direct ? newApp : '')
      return { openid, appId }
    } },
    '../mini-auth': realAuth || {
      rememberLegacyMiniUnionId: async () => {}, resolveNewMiniUserId: async () => null, claimNewMiniIdentity: async () => {},
      issueRegistrationToken: () => registrationToken,
      verifyToken(token, type) {
        assert.equal(token, registrationToken)
        assert.equal(type, 'mini_registration')
        return { sub: openid, appId: direct ? newApp : '' }
      },
      issueMiniToken: () => 'fixture-access-token-not-valid-in-production', decodeExpiry: () => expiresAt
    },
    ...Object.fromEntries(actual.map(name => ['../' + name, require('../server/src/' + name)])),
    '../idempotency': {}, '../audit': {}, '../campus-change': {}, '../uploads': {}, '../thumbnail': {},
    '../payment-refunds': {}, '../urgent-alert-queue': {}, '../rider-notify': {}
  })
  const getSettings = campus => new Promise((resolve, reject) => {
    routes.get('get:/settings')({ query: { campus } }, { status() { return this }, json: value => resolve(value.data) }, reject)
  })
  const invoke = (route, body) => new Promise((resolve, reject) => {
    let status
    routes.get('post:' + route)({ body }, { status(value) { status = value; return this }, json(value) { resolve({ status, ...value }) } }, reject)
  })
  const session = load('utils/session.js', {}, { wx })
  const miniAuth = load('utils/mini-auth.js', {
    './session': session,
    '../config/index': { wechatDirectPay: direct, appId: newApp },
    './request': { async request(options) {
      requests.push(options)
      const result = await invoke(options.url.replace('/mini', ''), options.data)
      return result.data
    } }
  }, { wx })
  const authenticate = (token, body = {}) => new Promise((resolve, reject) => {
    const request = { get: () => 'Bearer ' + token, body }
    realAuth.authenticateMini(request, {}, error => error ? reject(error) : resolve(request))
  })
  return { miniAuth, session, users, links, requests, writes, invoke, getSettings, registrationToken, authenticate }
}

async function testAccountLinking() {
  const unionid = 'fixture-shared-unionid'
  const oldOpenId = 'fixture-old-wechat-openid'
  const newOpenId = 'fixture-new-wechat-openid'
  const oldRider = { id: 7, openid: oldOpenId, status: 'active', rider_status: 'approved', campus: 'shipai', phone: '19900000021' }
  const config = {
    wechatNewAppId: newApp, wechatAccountLinkEnabled: true, wechatAccountLinkCaptureEnabled: true,
    miniJwtSecret: 'fixture-jwt-not-a-production-secret', miniJwtExpiresIn: '1h', miniRegistrationExpiresIn: '10m',
    identities: {
      'old-code': { appId: '', openid: oldOpenId, unionid },
      'new-code': { appId: newApp, openid: newOpenId, unionid },
      'no-union-code': { appId: newApp, openid: newOpenId },
      'other-code': { appId: newApp, openid: 'fixture-other-new-openid', unionid }
    }
  }
  const loginOld = h => h.invoke('/auth/login', { code: 'old-code' }).then(value => value.data)
  const loginNew = (h, code = 'new-code') => h.invoke('/auth/login', { code, appId: newApp, unionid }).then(value => value.data)
  const complete = (h, registrationToken, phone = oldRider.phone) => h.invoke('/auth/register', {
    registrationToken, name: '新用户', phone, campus: 'nanhai', building: '1栋', room: '101', unionid
  }).then(value => value.data)
  const h = harness({ ...oldRider, unionid }, true, config)
  assert.equal((await loginNew(h)).registered, false, 'A historical UnionID is not trusted')
  const old = await loginOld(h)
  assert.equal(h.users[0].wechat_link_unionid, unionid)
  const linked = await loginNew(h)
  assert.equal(linked.user.id, String(oldRider.id))
  assert.equal(linked.user.riderApproved, true)
  assert.equal(linked.user.campus, 'shipai')
  assert.equal(h.users.length, 1)
  assert.equal(h.links.length, 1)
  const oldSession = await h.authenticate(old.token, { appId: newApp, openid: newOpenId })
  const newSession = await h.authenticate(linked.token, { openid: oldOpenId })
  assert.equal(oldSession.miniAppId, '')
  assert.equal(oldSession.miniUser.openid, oldOpenId)
  assert.equal(newSession.miniAppId, newApp)
  assert.equal(newSession.miniUser.openid, newOpenId)
  assert.equal(newSession.miniUser.id, oldSession.miniUser.id)
  assert.equal((await loginNew(h, 'no-union-code')).user.id, String(oldRider.id), 'An established link works when WeChat omits UnionID')
  await assert.rejects(loginNew(h, 'other-code'), { code: 'MINI_ACCOUNT_LINK_CONFLICT' })
  h.users[0].status = 'disabled'
  await assert.rejects(h.authenticate(linked.token), { code: 'MINI_ACCOUNT_DISABLED' })
  await assert.rejects(loginNew(h), { code: 'MINI_ACCOUNT_DISABLED' })
  const capture = harness(oldRider, true, { ...config, wechatAccountLinkEnabled: false })
  await loginOld(capture)
  assert.equal(capture.users[0].wechat_link_unionid, unionid, 'Legacy login can prepare verified identity without opening migration')
  assert.equal((await loginNew(capture)).registered, false, 'Capture alone does not allow automatic linking')
  assert.equal(capture.links.length, 0)
  assert.equal(capture.users.length, 1)
  const isolated = harness(oldRider, true, { ...config, wechatAccountLinkEnabled: false, wechatAccountLinkCaptureEnabled: false })
  await loginOld(isolated)
  assert.equal(isolated.users[0].wechat_link_unionid, undefined)
  assert.notEqual((await complete(isolated, (await loginNew(isolated)).registrationToken)).user.id, String(oldRider.id))
  const samePhone = harness({ ...oldRider, wechat_link_unionid: unionid }, true, config)
  const fresh = await complete(samePhone, (await loginNew(samePhone, 'no-union-code')).registrationToken)
  assert.notEqual(fresh.user.id, String(oldRider.id), 'Phone and client-supplied UnionID cannot prove identity')
  assert.equal((await loginNew(samePhone)).user.id, fresh.user.id, 'An independently registered account is never merged')
  const delayed = harness(oldRider, true, config)
  const pending = await loginNew(delayed)
  await loginOld(delayed)
  const resolvedAtRegistration = await complete(delayed, pending.registrationToken)
  assert.equal(resolvedAtRegistration.user.id, String(oldRider.id))
  assert.equal(delayed.users.length, 1)
  assert.equal(delayed.users[0].campus, 'shipai', 'Registration payload must not overwrite linked legacy profiles')
  const duplicate = harness([oldRider, { ...oldRider, id: 8, openid: 'fixture-duplicate-openid', wechat_link_unionid: unionid }], true, config)
  await loginOld(duplicate)
  assert.equal((await loginNew(duplicate)).registered, false)
  assert.equal(duplicate.links.length, 0)
  const disabled = harness({ ...oldRider, status: 'disabled', wechat_link_unionid: unionid }, true, config)
  await assert.rejects(loginNew(disabled), { code: 'MINI_ACCOUNT_DISABLED' })
  assert.equal(disabled.links.length, 0)
  console.log('Account linking checks passed: server-verified identity only, original rider profile, separate payer OpenIDs, registration race recheck, disabled/duplicate accounts and switch off.')
}

async function main() {
  await testAccountLinking()
  for (const campus of ['nanhai', 'shipai', 'gqg']) {
    const settings = await harness().getSettings(campus)
    assert.equal(settings.reviewMode, false, 'Released clients require explicit false to show payment')
    assert.equal(settings.newAppGuestBrowse, campus !== 'gqg')
    assert.equal(settings.serviceStatus, campus === 'gqg' ? 'closed' : 'open')
  }
  const split = harness({ id: 1, openid: 'fixture-wechat-identity', status: 'active', campus: 'nanhai' }, true)
  assert.equal((await split.miniAuth.login()).registered, false)
  assert.equal(split.requests[0].data.appId, newApp)
  assert.equal((await split.miniAuth.register({ name: '新账号', phone: '19900000022', campus: 'nanhai', building: '2栋', room: '222' })).registered, true)
  assert.equal(split.users.length, 2)
  assert.equal(split.users[0].id, 1)
  assert.equal(split.users[1].wechat_app_id, newApp)
  const legacy = { name: '待同步用户', phone: '19900000023', building: '1栋', room: '111' }
  const fresh = harness()
  assert.equal((await fresh.miniAuth.bootstrap(null)).registered, false)
  assert.equal(fresh.requests.length, 1)
  assert.equal(fresh.writes.length, 0)
  assert(fresh.session.getRegistrationToken(), 'A new identity can complete manual registration')
  const saved = harness()
  assert.equal((await saved.miniAuth.bootstrap({ ...legacy, campus: DEFAULT_CAMPUS })).registered, true)
  assert.equal(saved.users[0].campus, DEFAULT_CAMPUS)
  assert(saved.session.getAccessToken())
  assert.equal(saved.session.getRegistrationToken(), '')

  for (const campus of [undefined, '', 'unknown']) {
    const invalid = harness()
    const profile = { ...legacy, registrationToken: invalid.registrationToken }
    if (campus !== undefined) profile.campus = campus
    await assert.rejects(invalid.invoke('/auth/register', profile), error => error.status === 400 && error.code === 'INVALID_CAMPUS')
    assert.equal(invalid.writes.length, 0, 'Missing/invalid campus must still be rejected by the unchanged backend')
  }
  for (const campus of ['nanhai', 'shipai', 'gqg']) {
    const current = { id: 900000002, openid: 'fixture-wechat-identity', nickname: 'Existing fixture', phone: '19900000021',
      building: campus === 'shipai' ? getCampusConfig(campus).buildingKeys[0] : '2', room: '222', campus, status: 'active' }
    const existing = harness(current)
    const before = JSON.stringify(existing.users)
    const result = await existing.miniAuth.bootstrap(null)
    assert.equal(result.user.campus, campus)
    assert.equal(existing.requests.length, 1)
    assert.equal(existing.writes.length, 0)
    assert.equal(JSON.stringify(existing.users), before, 'Login bootstrap must preserve existing accounts in every campus')

    const manual = harness()
    const resultManual = await manual.miniAuth.register({ name: '手动测试', phone: '19900000022', campus,
      building: campus === 'shipai' ? getCampusConfig(campus).buildingKeys[0] : '2栋', room: '222' })
    assert.equal(resultManual.registered, true)
    assert.equal(resultManual.user.campus, campus, 'Normal manual registration remains campus-specific')
  }
  const eastOneProfile = { name: '新楼测试', phone: '19900000022', campus: 'gqg', building: '东一栋', room: '222' }
  assert.equal(require('../utils/validators').validateRegistration(eastOneProfile), '')
  const eastOne = harness()
  const eastOneResult = await eastOne.miniAuth.register(eastOneProfile)
  assert.equal(eastOneResult.user.building, '东1栋', 'Legacy named GQG building must display the new name')
  assert.equal(eastOne.users[0].building, '东一', 'Keep the named building separate from numeric building 1')
  const eastOneNumeric = harness()
  const eastOneNumericProfile = { ...eastOneProfile, building: '东1栋' }
  assert.equal(require('../utils/validators').validateRegistration(eastOneNumericProfile), '')
  assert.equal((await eastOneNumeric.miniAuth.register(eastOneNumericProfile)).user.building, '东1栋')
  assert.equal(eastOneNumeric.users[0].building, '东一')
  for (const building of ['东2栋', '东二栋']) {
    const profile = { ...eastOneProfile, building }
    assert(require('../utils/validators').validateRegistration(profile))
    const registration = harness()
    await assert.rejects(registration.miniAuth.register(profile), error => error.code === 'INVALID_BUILDING')
    assert.equal(registration.writes.length, 0)
  }
  const shipaiEastTwo = harness()
  const shipaiProfile = { ...eastOneProfile, campus: 'shipai', building: '东2栋' }
  assert.equal(require('../utils/validators').validateRegistration(shipaiProfile), '')
  assert.equal((await shipaiEastTwo.miniAuth.register(shipaiProfile)).user.building, '东2栋')
  for (const campus of ['nanhai', 'shipai']) {
    const invalidEastOne = harness()
    await assert.rejects(invalidEastOne.invoke('/auth/register', {
      ...eastOneProfile, campus, registrationToken: invalidEastOne.registrationToken
    }), error => error.code === 'INVALID_BUILDING')
    assert.equal(invalidEastOne.writes.length, 0)
  }
  for (const building of ['教师公寓A座', '教师公寓B座']) {
    const profile = { ...eastOneProfile, campus: 'nanhai', building }
    assert.equal(require('../utils/validators').validateRegistration(profile), '')
    const registration = harness()
    const result = await registration.miniAuth.register(profile)
    assert.equal(result.user.building, building, 'Teacher apartment name must not gain a 栋 suffix')
    assert.equal(registration.users[0].building, building)
    assert(getCampusConfig('nanhai').grabRules.genderRestriction.exemptBuildings.includes(building))
    for (const campus of ['shipai', 'gqg']) {
      const rejected = harness()
      await assert.rejects(rejected.invoke('/auth/register', {
        ...profile, campus, registrationToken: rejected.registrationToken
      }), error => error.code === 'INVALID_BUILDING')
      assert.equal(rejected.writes.length, 0)
    }
  }
  console.log('Registration checks passed: real client bootstrap/session and backend route validation, default campus persistence, strict campus rejection, no automatic test registration, existing users in three campuses and GQG East One building round-trip.')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
