const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const adminSource = fs.readFileSync(require.resolve('../server/src/routes/admin'), 'utf8')
const newAppId = 'wx000000000000ff01'
const phone = '19900000001'
const account = (id, appId, extra = {}) => ({ id, appId, phone, campus: 'nanhai', status: 'active', ...extra })

function fixture(accounts, { links = [], configured = true } = {}) {
  const writes = []
  const router = { use() {} }
  let grantRoute
  for (const method of ['get', 'put', 'post', 'delete']) {
    router[method] = (path, ...handlers) => {
      if (method === 'post' && path === '/coupons/grants') grantRoute = handlers.at(-1)
    }
  }
  const connection = {
    async execute(sql, params) {
      if (sql.startsWith('SELECT u.id FROM users u')) {
        assert.match(sql, /u\.phone = \? AND u\.campus = \? AND u\.status = 'active'/)
        assert.match(sql, /u\.wechat_app_id = \? OR EXISTS/)
        assert.match(sql, /l\.user_id = u\.id AND l\.app_id = \?/)
        assert.match(sql, /LIMIT 2 FOR UPDATE/)
        assert.deepEqual(Array.from(params), [phone, 'nanhai', newAppId, newAppId])
        const [matchedPhone, campus, directAppId, linkedAppId] = params
        const eligible = accounts.filter(user => user.phone === matchedPhone && user.campus === campus && user.status === 'active' &&
          (user.appId === directAppId || links.some(link => link.userId === user.id && link.appId === linkedAppId)))
        return [eligible.slice(0, 2).map(({ id }) => ({ id }))]
      }
      assert.match(sql, /^INSERT INTO coupon_campaigns/)
      writes.push(['campaign', ...params])
      return [{ insertId: 500 }]
    },
    async query(sql, params) {
      if (sql.startsWith('SELECT id FROM users')) {
        assert.deepEqual(Array.from(params), ['nanhai'])
        return [accounts.filter(user => user.campus === params[0] && user.status === 'active').map(({ id }) => ({ id }))]
      }
      assert.match(sql, /^INSERT INTO user_coupons/)
      for (let i = 0; i < params.length; i += 8) writes.push(['coupon', params[i], params[i + 1]])
      return [{ affectedRows: params.length / 8 }]
    }
  }
  vm.runInNewContext(adminSource, { module: { exports: {} }, require(name) {
    if (name === 'express') return { Router: () => router }
    if (name === '../db') return { transaction: handler => handler(connection) }
    if (name === '../config') return { wechatNewAppId: configured ? newAppId : '' }
    if (name === '../auth') return { requireRoles: () => () => {} }
    if (name === '../idempotency') return { sendIdempotent: (_, response, data, status) => response.json({ data, status }) }
    if (name === '../audit') return { writeAudit: async (_, __, action, type, id, detail) => writes.push(['audit', action, type, id, detail.targetUserId]) }
    if (['../validation', '../http', '../campus-config'].includes(name)) return require('../server/src/' + name.slice(3))
    return {}
  } })
  return { writes, grant(scope = 'single') {
    const body = { scope, phone: scope === 'single' ? phone : '', name: '回归优惠券', quantity: 1, amount: 2, minSpend: 0, validDays: 7 }
    return new Promise((resolve, reject) => grantRoute({ body, admin: { id: 1, campus: 'nanhai' }, query: { campus: 'shipai' } }, { json: resolve }, reject))
  } }
}

async function run() {
  const old = account(10, ''), current = account(20, newAppId)
  const samePhone = fixture([old, account(11, newAppId, { campus: 'shipai' }), account(12, newAppId, { status: 'disabled' }), current])
  assert.equal((await samePhone.grant()).status, 201)
  assert.deepEqual(samePhone.writes.slice(1), [['coupon', 20, 500], ['audit', 'coupon_granted', 'coupon_campaign', 500, '20']])
  const linked = fixture([old], { links: [{ userId: old.id, appId: newAppId }] })
  await linked.grant()
  assert.deepEqual(linked.writes[1], ['coupon', 10, 500])
  for (const [f, error] of [
    [fixture([old]), { status: 404, code: 'COUPON_NEW_USER_NOT_FOUND' }],
    [fixture([old, current], { configured: false }), { status: 503, code: 'COUPON_NEW_APP_NOT_CONFIGURED' }],
    [fixture([old, current, account(21, newAppId)]), { status: 409, code: 'COUPON_NEW_USER_AMBIGUOUS' }],
    [fixture([old, current], { links: [{ userId: old.id, appId: newAppId }] }), { status: 409, code: 'COUPON_NEW_USER_AMBIGUOUS' }]
  ]) {
    await assert.rejects(f.grant(), error)
    assert.deepEqual(f.writes, [])
  }
  const bulk = fixture([old, current])
  assert.equal((await bulk.grant('all')).data.issued, 2)
  assert.deepEqual(bulk.writes.slice(1, 3), [['coupon', 10, 500], ['coupon', 20, 500]])
  console.log('Coupon grants passed: new account selection, legacy linking, campus, ambiguity, audit and unchanged bulk grants.')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
