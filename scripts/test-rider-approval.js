const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.resolve(__dirname, '../server/src')
const source = fs.readFileSync(path.join(root, 'routes/admin.js'), 'utf8')
const fixture = { id: 25, user_id: 2, name: 'New Rider', student_id: 'S123', phone: '19900000016', real_name: 'Rider Name', gender: 'female', status: 'pending' }
const newApp = 'wxffffffffffffff01'

async function run({ namespace = newApp, accountHasRider = false, approved = true } = {}) {
  const routes = new Map(), audit = []
  const router = { use() {} }
  for (const method of ['get', 'post', 'put', 'delete']) router[method] = (route, ...handlers) => routes.set(`${method}:${route}`, handlers.at(-1))
  const legacy = { id: 7, user_id: 1, application_id: 10, phone: fixture.phone, phone_namespace: '', balance: 42.50, experience: 110 }
  let riders = accountHasRider ? [legacy, { id: 8, user_id: 2, application_id: 11, phone: '19900000021', phone_namespace: namespace, balance: 15, experience: 80 }] : [legacy]
  let application = { ...fixture }
  const db = { async execute(sql, params) {
    if (sql.startsWith('SELECT user_id FROM rider_applications')) return [[{ user_id: application.user_id }]]
    if (sql.startsWith('SELECT * FROM rider_applications')) return [[{ ...application }]]
    if (sql.startsWith('SELECT id FROM riders WHERE user_id')) return [riders.filter(r => r.user_id === params[0]).map(r => ({ id: r.id }))]
    if (sql.startsWith('INSERT INTO riders')) {
      const [user_id, application_id, , , phone, phone_namespace] = params
      assert(!sql.includes('ON DUPLICATE KEY UPDATE'))
      if (riders.some(r => r.phone === phone && r.phone_namespace === phone_namespace)) throw Object.assign(new Error('Duplicate'), { code: 'ER_DUP_ENTRY' })
      riders.push({ id: 9, user_id, application_id, phone, phone_namespace, balance: 0, experience: 0 })
      return [{ affectedRows: 1 }]
    }
    if (sql.startsWith('UPDATE riders SET application_id')) {
      const rider = riders.find(r => r.id === params[6] && r.user_id === params[7])
      assert(rider)
      rider.application_id = params[0]
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('UPDATE rider_applications')) { application.status = params[0]; return [{ affectedRows: 1 }] }
    assert.fail('Unexpected approval SQL')
  } }
  vm.runInNewContext(source, { module: { exports: {} }, require(name) {
    if (name === 'express') return { Router: () => router }
    if (name === '../auth') return { authenticateAdmin() {}, requireRoles: () => () => {} }
    if (name === '../db') return { transaction: async fn => {
      const original = riders.map(r => ({ ...r })), originalApplication = { ...application }
      try { return await fn(db) } catch (e) { riders = original; application = originalApplication; throw e }
    } }
    if (name === '../campus-change') return { lockCampusUser: async (_, id) => ({ id, campus: 'nanhai', wechat_app_id: namespace }) }
    if (name === '../idempotency') return { requireIdempotency() {}, sendIdempotent: (_, response, result) => response.json(result) }
    if (name === '../audit') return { writeAudit: async (_, __, action) => audit.push(action) }
    if (['../validation', '../http', '../campus-config'].includes(name)) return require(path.join(root, name.slice(3)))
    return {}
  } }, { filename: 'admin-rider-approval-test' })
  let error
  try {
    await new Promise((resolve, reject) => routes.get('post:/rider-applications/:id/review')({ params: { id: fixture.id }, body: { approved, reason: '核对通过' }, admin: { id: 1 } }, { json: resolve }, reject))
  } catch (e) { error = e }
  assert.deepEqual(riders.find(r => r.id === legacy.id), { id: 7, user_id: 1, application_id: 10, phone: fixture.phone, phone_namespace: '', balance: 42.50, experience: 110 })
  return { riders, application, audit, error }
}

async function main() {
  const crossApp = await run()
  assert.ifError(crossApp.error)
  assert.equal(crossApp.application.status, 'approved')
  assert.equal(crossApp.riders[1].user_id, fixture.user_id)
  assert.equal(crossApp.riders[1].phone, fixture.phone)
  assert.equal(crossApp.riders[1].phone_namespace, newApp)
  const sameApp = await run({ namespace: '' })
  assert.equal(sameApp.error.code, 'RIDER_APPROVAL_CONFLICT')
  assert.equal(sameApp.application.status, 'pending')
  assert.equal(sameApp.riders.length, 1)
  assert.equal(sameApp.audit.length, 0)
  const existing = await run({ accountHasRider: true })
  assert.ifError(existing.error)
  assert.equal(existing.riders[1].application_id, fixture.id)
  assert.equal(existing.riders[1].balance, 15)
  assert.equal(existing.riders[1].experience, 80)
  assert.equal(existing.riders[1].phone, '19900000021')
  const rejected = await run({ approved: false })
  assert.ifError(rejected.error)
  assert.equal(rejected.application.status, 'rejected')
  assert.equal(rejected.riders.length, 1)
  console.log('Rider approval checks passed: cross-app reuse, same-app conflict rollback, and existing profile/settlement preservation.')
}

main().catch(e => { console.error(e); process.exitCode = 1 })
