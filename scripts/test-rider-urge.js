const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const root = path.resolve(process.argv[2] || path.join(__dirname, '../server/src'))

async function testUrgeRoute() {
  const router = {}
  const routes = new Map()
  for (const method of ['get', 'post', 'put']) {
    router[method] = (route, ...handlers) => routes.set(`${method}:${route}`, handlers.at(-1))
  }
  const user = { id: 1 }
  const order = {
    id: 'KD20261218URGE0001',
    user_id: 1,
    rider_id: 20,
    status: 'accepted',
    campus: 'nanhai',
    building: '7',
    order_type: 'food',
    deadline_at: '2026-12-18 02:30:00'
  }
  let urgeCount = 0
  let lastUrgeAt = null
  const db = {
    async execute(sql, params = []) {
      if (sql.includes('SELECT email FROM riders') && !params.length) return [[]]
      if (sql.includes('SELECT email FROM riders')) {
        if (params[0] === 20) return [[{ email: 'rider@example.com' }]]
        return [[]]
      }
      if (sql.includes('COUNT(*) AS total')) {
        return [[{
          total: urgeCount,
          next_urge_at: urgeCount ? '2026-12-18 10:20' : null
        }]]
      }
      if (sql.includes('DATE_ADD(MAX(created_at)')) {
        return [[{ cooling: lastUrgeAt && Date.now() - lastUrgeAt < 10 * 60 * 1000 ? 1 : 0 }]]
      }
      if (sql.startsWith('INSERT INTO order_notifications')) {
        assert.match(sql, /notification_type, status, due_at/)
        assert.match(params[1], /^rider_urge_email_\d+$/)
        urgeCount += 1
        lastUrgeAt = Date.now()
        return [{ insertId: urgeCount }]
      }
      if (sql.includes('FROM orders o') && sql.includes('WHERE o.id = ?')) return [[order]]
      throw Error('Unexpected SQL: ' + sql)
    }
  }
  const miniModule = { exports: {} }
  vm.runInNewContext(
    fs.readFileSync(path.join(root, 'routes/mini.js'), 'utf8') + '\nmodule.exports = {}',
    {
      module: miniModule,
      console,
      require(name) {
        if (name === 'express') return { Router: () => router }
        if (name === 'express-rate-limit') return () => () => {}
        if (name === 'crypto') return require('node:crypto')
        if (name === '../db') return { pool: db, transaction: callback => callback(db) }
        if (name === '../idempotency') return { sendIdempotent: (_, response, data) => response.json(data) }
        if (name === '../rider-notify') {
          return {
            queueNewOrderRiderEmail: async () => {},
            queueRiderUrgeEmail: async (executor, orderId) => executor.execute(
              'INSERT INTO order_notifications (notification_type, status, due_at)',
              [orderId, `rider_urge_email_${Date.now()}`]
            ).then(result => result[0].insertId)
          }
        }
        if (name === '../campus-change') return { lockCampusUser: async () => user }
        const supported = ['http', 'validation', 'business-rules', 'campus-config', 'food-config', 'food-pricing', 'item-pricing', 'order-privacy']
        if (supported.includes(name.slice(3))) return require(path.join(root, name.slice(3)))
        return {}
      }
    },
    { filename: 'rider-urge-route-test.js' }
  )
  const urge = miniUser => new Promise((resolve, reject) => {
    routes.get('post:/orders/:id/urge')({ miniUser, params: { id: order.id } }, { json: resolve }, reject)
  })
  const first = await urge(user)
  assert.equal(first.urged, true)
  assert.equal(first.remainingCount, 2)
  assert.match(first.nextUrgeAt, /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/)
  await assert.rejects(urge({ id: 2 }), { code: 'ORDER_NOT_FOUND' })
  order.user_id = 1
  order.status = 'delivered'
  await assert.rejects(urge(user), { code: 'ORDER_CANNOT_URGE' })
  order.status = 'accepted'
  order.rider_id = 21
  await assert.rejects(urge(user), { code: 'RIDER_URGE_EMAIL_MISSING' })
  order.rider_id = 20
  urgeCount = 3
  await assert.rejects(urge(user), { code: 'RIDER_URGE_LIMIT_REACHED' })
  urgeCount = 1
  lastUrgeAt = Date.now()
  await assert.rejects(urge(user), { code: 'RIDER_URGE_COOLDOWN' })
  lastUrgeAt = Date.now() - 11 * 60 * 1000
  const second = await urge(user)
  assert.equal(second.remainingCount, 1)
  order.rider_id = null
  await assert.rejects(urge(user), { code: 'ORDER_RIDER_NOT_ASSIGNED' })
}

testUrgeRoute().then(() => {
  console.log('rider urge tests passed')
}).catch(error => {
  console.error(error)
  process.exitCode = 1
})
