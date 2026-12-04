const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.resolve(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')

async function main() {
  const orderId = 'ORDER-RETENTION-FIXTURE'
  const calls = []
  const untouched = new Set(['rider_experience_events', 'riders'])
  const db = {
    async query() { return [[{ id: orderId }]] },
    async execute(sql, [id]) {
      assert.equal(id, orderId)
      const table = sql.match(/DELETE FROM (\w+)/)?.[1]
      assert(!untouched.has(table), `Order cleanup must not change ${table}`)
      calls.push(table || 'read attachments')
      return [[]]
    }
  }
  const moduleStub = { exports: {} }
  vm.runInNewContext(read('server/src/order-cleanup.js'), {
    module: moduleStub,
    console: { log() {}, error: console.error },
    require(name) {
      if (name === './db') return { pool: db, transaction: fn => fn(db) }
      if (name === './uploads') return { deleteUpload: () => assert.fail('No upload in fixture') }
      throw new Error(`Unexpected dependency ${name}`)
    }
  })
  await moduleStub.exports.cleanupCancelledOrders()
  assert.equal(calls.at(-1), 'orders', 'Cleanup must still delete the order')

  const schema = read('server/sql/schema.sql').split('CREATE TABLE IF NOT EXISTS rider_experience_events (')[1].split('ENGINE=')[0]
  assert.match(schema, /UNIQUE KEY \w+ \(order_id, event_type\)/)
  assert.match(schema, /FOREIGN KEY \(rider_id\) REFERENCES riders\(id\)/)
  assert.doesNotMatch(schema, /REFERENCES orders/)
  const migration = read('server/sql/migrations/20261204_04_rider_experience_retention.sql')
  assert.match(migration, /DROP FOREIGN KEY fk_rider_experience_order/)
  console.log('Rider experience retention checks passed: order cleanup preserves earned events and schema preserves award uniqueness.')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
