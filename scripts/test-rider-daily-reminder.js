const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const root = path.resolve(__dirname, '..')

function load(file, dependencies, globals = {}) {
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), {
    module, exports: module.exports, console, ...globals,
    require(name) {
      if (Object.prototype.hasOwnProperty.call(dependencies, name)) return dependencies[name]
      throw new Error(`Unexpected dependency: ${name}`)
    }
  }, { filename: file })
  return module.exports
}

function harness(options = {}) {
  const data = {
    minute: options.minute === undefined ? 1260 : options.minute,
    day: options.day || '2026-11-20',
    riders: options.riders || [
      { id: 1, campus: 'nanhai', email: 'one@example.com', status: 'approved' },
      { id: 2, campus: 'shipai', email: 'two@example.com', status: 'suspended' },
      { id: 3, campus: 'gqg', email: 'three@example.com', status: 'approved' }
    ],
    orders: options.orders || [
      { id: 'a', rider_id: 1, campus: 'nanhai', order_type: 'express', status: 'accepted', accepted_at: '2026-11-19 11:00:00' },
      { id: 'b', rider_id: 1, campus: 'nanhai', order_type: 'food', status: 'picked', accepted_at: '2026-11-20 12:59:59' },
      { id: 'c', rider_id: 2, campus: 'shipai', order_type: 'express', status: 'delivering', accepted_at: '2026-11-20 13:00:00' },
      { id: 'd', rider_id: 3, campus: 'gqg', order_type: 'express', status: 'accepted', accepted_at: '2026-11-20 12:00:00' }
    ]
  }
  const records = new Map(), mails = [], logs = [], reads = [], timers = []
  const inWindow = () => data.minute >= 1260 && data.minute < 1270
  const key = (id, day) => `${id}:${day}`
  const eligible = rider => data.orders.filter(order =>
    order.rider_id === rider.id && order.campus === rider.campus &&
    ['accepted', 'picked', 'delivering'].includes(order.status) && order.accepted_at <= `${data.day} 13:00:00`
  )
  function verifyOrderQuery(sql) {
    assert.match(sql, /o\.status IN \('accepted', 'picked', 'delivering'\)/)
    assert.match(sql, /o\.accepted_at <= CONCAT\(\?, ' 13:00:00'\)/)
    assert(!sql.includes('service_status'), 'Stopping new orders must not suppress existing delivery reminders')
    assert(!sql.includes('o.created_at'), 'Old undelivered orders must also be counted')
    assert(!sql.includes("r.status = 'approved'"), 'Suspended riders can still have undelivered orders')
    assert(!sql.includes('o.room') && !sql.includes('o.phone'), 'Do not read private user details for this reminder')
  }
  const db = { pool: {
    async query(sql) {
      reads.push(sql)
      assert.match(sql, /DATE_ADD\(UTC_TIMESTAMP\(\), INTERVAL 8 HOUR\)/)
      return [[{ reminder_date: data.day, cn_minutes: data.minute }]]
    },
    async execute(sql, params = []) {
      reads.push(sql)
      if (sql.includes("result_code = 'PROCESS_INTERRUPTED'")) return [{ affectedRows: 0 }]
      if (sql.includes('SELECT DISTINCT r.id')) {
        verifyOrderQuery(sql)
        assert.match(sql, /o\.campus = r\.campus/)
        return [data.riders.filter(rider => eligible(rider).length && rider.email && rider.email.trim() && !records.has(key(rider.id, params[1]))).map(({ id }) => ({ id }))]
      }
      if (sql.includes('INSERT IGNORE INTO rider_daily_reminders')) {
        assert.match(sql, /UTC_TIMESTAMP\(\) < CONCAT\(\?, ' 13:10:00'\)/)
        const k = key(params[0], params[1])
        if (records.has(k) || !inWindow()) return [{ affectedRows: 0 }]
        records.set(k, { status: 'processing' })
        if (options.afterClaim) options.afterClaim(data, params[0])
        return [{ affectedRows: 1 }]
      }
      if (sql.includes('SELECT o.id, o.order_type, r.email')) {
        verifyOrderQuery(sql)
        assert.match(sql, /r\.campus = o\.campus/)
        const rider = data.riders.find(r => r.id === params[0])
        return [inWindow() ? eligible(rider).map(o => ({ ...o, email: rider.email })) : []]
      }
      if (sql.includes('UPDATE rider_daily_reminders')) {
        if (options.finishError) throw Object.assign(new Error('private database details'), { code: 'DB_UNAVAILABLE' })
        const row = records.get(key(params[4], params[5]))
        assert(row && row.status === 'processing')
        Object.assign(row, { status: params[0], count: params[1], code: params[2] })
        return [{ affectedRows: 1 }]
      }
      throw new Error(`Unexpected SQL: ${sql}`)
    }
  } }
  const notifier = load('server/src/rider-daily-reminder.js', {
    './db': db,
    './config': { urgentEmail: { enabled: options.enabled !== false } },
    './urgent-email': { async sendRiderDailyReminderEmail(to, message) {
      mails.push({ to, ...message })
      if (options.send) return options.send(to, data)
      return { ok: true, code: 'ACCEPTED' }
    } }
  }, {
    console: { log: line => logs.push(line), error: line => logs.push(line) },
    setTimeout(callback, ms) { timers.push({ callback, ms }); return { unref() {} } }
  })
  return { notifier, data, records, mails, logs, reads, timers }
}

async function testSweep() {
  const h = harness()
  assert.equal((await h.notifier.processRiderDailyReminders()).processed, 3)
  assert.equal(h.mails.length, 3, 'One separate email per rider in each campus')
  assert.match(h.mails[0].text, /快递 1 笔、外卖 1 笔/)
  assert.match(h.mails[0].subject, /2 笔/)
  assert(!h.mails[0].text.includes('one@example.com'))
  await h.notifier.processRiderDailyReminders()
  assert.equal(h.mails.length, 3, 'Repeated scan / restart using same records must not resend')
  h.data.day = '2026-11-21'
  await h.notifier.processRiderDailyReminders()
  assert.equal(h.mails.length, 6, 'Still-undelivered orders are reminded again the next day')

  for (const minute of [0, 1259, 1270, 1439]) {
    const outside = harness({ minute })
    await outside.notifier.processRiderDailyReminders()
    assert.equal(outside.mails.length, 0)
  }
  const late = harness({ minute: 1269 })
  await late.notifier.processRiderDailyReminders()
  assert.equal(late.mails.length, 3)
  const disabled = harness({ enabled: false })
  await disabled.notifier.processRiderDailyReminders()
  assert.equal(disabled.reads.length, 0)
  disabled.notifier.scheduleRiderDailyReminders()
  assert.equal(disabled.timers.length, 0)

  for (const status of ['unpaid', 'waiting', 'delivered', 'completed', 'cancelled', 'disputed']) {
    const excluded = harness()
    excluded.data.orders.forEach(order => { order.status = status })
    await excluded.notifier.processRiderDailyReminders()
    assert.equal(excluded.mails.length, 0, status)
  }
  const guards = harness()
  guards.data.riders[0].email = ''
  guards.data.riders[1].email = ''
  guards.data.orders[3].campus = 'nanhai'
  await guards.notifier.processRiderDailyReminders()
  assert.equal(guards.mails.length, 0, 'No email and cross-campus order mismatch')

  const afterNine = harness()
  afterNine.data.orders.forEach(order => { order.accepted_at = '2026-11-20 13:00:01' })
  await afterNine.notifier.processRiderDailyReminders()
  assert.equal(afterNine.mails.length, 0, 'Exclude orders picked up after the 21:00 check')
  const concurrent = harness()
  await Promise.all([concurrent.notifier.processRiderDailyReminders(), concurrent.notifier.processRiderDailyReminders()])
  assert.equal(concurrent.mails.length, 3, 'Atomic daily claim excludes parallel workers')
}

async function testRecheckAndFailures() {
  for (const afterClaim of [
    (data, id) => data.orders.filter(o => o.rider_id === id).forEach(o => { o.status = 'delivered' }),
    (data, id) => data.orders.filter(o => o.rider_id === id).forEach(o => { o.rider_id = null }),
    (data, id) => { data.riders.find(r => r.id === id).email = 'invalid\r\naddress' },
    data => { data.minute = 1270 }
  ]) {
    const h = harness({ afterClaim })
    await h.notifier.processRiderDailyReminders()
    assert.equal(h.mails.length, 0, 'Recheck immediately before SMTP')
  }
  for (const [status, send] of [
    ['failed', async () => ({ ok: false, code: 'SMTP_550' })],
    ['unknown', async () => { throw Object.assign(new Error('secret SMTP details'), { code: 'ETIMEDOUT' }) }]
  ]) {
    const h = harness({ send })
    await h.notifier.processRiderDailyReminders()
    assert.equal(h.mails.length, 3, 'One failed rider does not block the others')
    assert([...h.records.values()].every(row => row.status === status))
    await h.notifier.processRiderDailyReminders()
    assert.equal(h.mails.length, 3, 'SMTP failure / ambiguous delivery must not resend')
    assert(!h.logs.join('').includes('secret SMTP details'))
  }
  const failedSave = harness({ finishError: true })
  await failedSave.notifier.processRiderDailyReminders()
  await failedSave.notifier.processRiderDailyReminders()
  assert.equal(failedSave.mails.length, 3, 'SMTP accepted but result write failed must not resend')
  assert(!failedSave.logs.join('').includes('private database details'))
  const slow = harness({ send: async (to, data) => { data.minute = 1270; return { ok: true, code: 'ACCEPTED' } } })
  await slow.notifier.processRiderDailyReminders()
  assert.equal(slow.mails.length, 1, 'No new sends after catch-up window expires')
}

async function testTransport() {
  const calls = []
  let behavior = async () => ({ accepted: ['one@example.com'], response: '250 OK', messageId: 'test' })
  const transport = load('server/src/urgent-email.js', {
    './config': { urgentEmail: { enabled: true, from: 'sender@example.com' } },
    nodemailer: { createTransport: () => ({ sendMail: options => { calls.push(options); return behavior() } }) }
  })
  assert.equal((await transport.sendRiderDailyReminderEmail('one@example.com', { subject: '提醒', text: '任务' })).ok, true)
  assert.equal(calls[0].to, 'one@example.com')
  assert(!calls[0].cc && !calls[0].bcc, 'Do not leak or broadcast private reminders')
  assert.equal(calls[0].headers['X-Campus-Notification'], 'rider-daily-undelivered-email')
  const n = calls.length
  assert.equal((await transport.sendRiderDailyReminderEmail('bad\r\nrecipient', {})).ok, false)
  assert.equal(calls.length, n)
  behavior = async () => { throw Object.assign(new Error('SMTP reject'), { responseCode: 550 }) }
  assert.equal((await transport.sendRiderDailyReminderEmail('one@example.com', {})).code, 'SMTP_550')
  behavior = async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) }
  await assert.rejects(transport.sendRiderDailyReminderEmail('one@example.com', {}), { code: 'ETIMEDOUT' })
  behavior = async () => ({ accepted: [] })
  assert.equal((await transport.sendRiderDailyReminderEmail('one@example.com', {})).ok, false)
}

async function testSchedulerAndSchema() {
  const h = harness()
  h.notifier.scheduleRiderDailyReminders()
  for (let i = 0; i < 30 && !h.timers.length; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.mails.length, 3, 'Startup in catch-up window runs immediately')
  assert.equal(h.timers.length, 1)
  assert(h.timers[0].ms > 0 && h.timers[0].ms <= 60000)
  await h.timers[0].callback()
  assert.equal(h.mails.length, 3)
  assert.equal(h.timers.length, 2)
  const migration = fs.readFileSync(path.join(root, 'server/sql/migrations/20261120_01_rider_daily_reminders.sql'), 'utf8')
  const schema = fs.readFileSync(path.join(root, 'server/sql/schema.sql'), 'utf8')
  const ddl = value => value.match(/CREATE TABLE IF NOT EXISTS rider_daily_reminders \([\s\S]*?;\s*/)[0].trim().replace(/\r\n/g, '\n')
  assert.equal(ddl(migration), ddl(schema), 'Fresh schema and migration must match')
  assert.match(migration, /UNIQUE KEY uk_rider_daily_reminder \(rider_id, reminder_date\)/)
  assert(fs.readFileSync(path.join(root, 'server/scripts/reset-data.js'), 'utf8').includes("'rider_daily_reminders'"))
  assert.match(fs.readFileSync(path.join(root, 'server/src/app.js'), 'utf8'), /\nscheduleRiderDailyReminders\(\)/)
}

async function main() {
  await testSweep()
  await testRecheckAndFailures()
  await testTransport()
  await testSchedulerAndSchema()
  console.log('Daily rider reminder checks passed: Beijing 21:00 window, three campuses, express/food aggregation, status and privacy guards, daily/concurrent deduplication, recheck, SMTP failures, startup scheduling and schema alignment.')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
