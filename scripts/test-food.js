const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const {
  FOOD_PICKUP_POINTS,
  FOOD_BUILDING_9_FEE,
  FOOD_OPEN_TIME,
  FOOD_CLOSE_TIME,
  FOOD_DELIVERY_MINUTES,
  normalizedBuilding,
  isFoodBuilding9,
  resolveFoodPickupLocation,
  isFoodCampus,
  getFoodPickupPoint
} = require('../server/src/food-config')
const { calculateFoodPrice } = require('../server/src/food-pricing')

const expected = {
  north_gate: [2, 2.5], southeast_gate: [2, 2.5], sunshine: [3, 3.5],
  commercial_street: [1, 1.5], dorm_downstairs: [0.5, 0.5]
}

function testFoodConfig() {
  // 5 个取餐点及已发布的基础费。
  assert.strictEqual(FOOD_PICKUP_POINTS.length, 5)
  const byValue = Object.fromEntries(FOOD_PICKUP_POINTS.map(p => [p.value, p]))
  for (const [key, [base]] of Object.entries(expected)) assert.equal(byValue[key].fee, base)
  assert.strictEqual(byValue.sunshine.area, 'outside')
  assert.strictEqual(byValue.dorm_downstairs.area, 'dorm')
  // 营业时段 / 送达时限
  assert.strictEqual(FOOD_OPEN_TIME, '08:00')
  assert.strictEqual(FOOD_CLOSE_TIME, '20:00')
  assert.strictEqual(FOOD_DELIVERY_MINUTES, 30)
  assert.strictEqual(FOOD_BUILDING_9_FEE, 0.5)
  // 楼栋归一化（库存键，非展示名）
  assert.strictEqual(normalizedBuilding('9栋'), '9')
  assert.strictEqual(normalizedBuilding('25号楼'), '25')
  assert.strictEqual(normalizedBuilding('教师公寓A座'), '教师公寓A座')
  // 9栋判定
  assert.strictEqual(isFoodBuilding9('9'), true)
  assert.strictEqual(isFoodBuilding9('9栋'), true)
  assert.strictEqual(isFoodBuilding9('7'), false)
  assert.strictEqual(isFoodBuilding9('25'), false)
  // 12 项宿舍楼下映射（用归一化键）
  assert.strictEqual(resolveFoodPickupLocation('7'), '8栋侧门')
  assert.strictEqual(resolveFoodPickupLocation('25'), '8栋侧门')
  assert.strictEqual(resolveFoodPickupLocation('1'), '1栋正面侧边二层小平台')
  assert.strictEqual(resolveFoodPickupLocation('9'), '9栋楼下停车场')
  assert.strictEqual(resolveFoodPickupLocation('教师公寓A座'), '您宿舍楼下')
  assert.strictEqual(resolveFoodPickupLocation('未知'), '')
  // 校区门控：仅南海
  assert.strictEqual(isFoodCampus('nanhai'), true)
  assert.strictEqual(isFoodCampus('shipai'), false)
  assert.strictEqual(isFoodCampus('gqg'), false)
  // 取餐点查询
  assert.strictEqual(getFoodPickupPoint('north_gate').label, '北门')
  assert.strictEqual(getFoodPickupPoint('bad'), null)
}

function testFoodPricing() {
  for (const [point, [base, ninth]] of Object.entries(expected)) {
    for (const [building, total] of [['7', base], ['9', ninth], ['9栋', ninth]]) {
      const price = calculateFoodPrice(getFoodPickupPoint(point), building, { commission_rate: 10 })
      assert.deepEqual(price, { pricingVersion: 2, pickupPoint: point, baseFee: base, buildingFee: total - base, total, commissionRate: 10 })
    }
  }
  assert.throws(() => calculateFoodPrice(null, '7', {}), /FOOD_PICKUP_POINT_REQUIRED/)
  assert.equal(calculateFoodPrice(getFoodPickupPoint('commercial_street'), '9', { commission_rate: 0 }).commissionRate, 0)
}

async function testFoodOrderRoute() {
  const root = path.resolve(__dirname, '../server/src')
  const router = {}, routes = new Map(), orders = [], writes = [], queued = []
  for (const method of ['get', 'post', 'put']) router[method] = (route, ...handlers) => routes.set(method + ':' + route, handlers.at(-1))
  const user = { id: 1, campus: 'nanhai', nickname: '示例', building: '9', room: '421' }
  const coupon = { id: 'fixture-coupon', amount: 1, min_spend: 3, campus: 'nanhai' }
  const uploadId = 'fixture-upload-0001'
  const db = { async execute(sql, params) {
    if (sql.includes('WHERE o.id = ?')) return [orders.filter(order => order.id === params[0])]
    if (sql.includes('FROM platform_settings')) return [[{ service_status: 'open', commission_rate: 10 }]]
    if (sql.includes('FROM order_uploads')) return params[0] === user.id && params[1] === uploadId ? [[{ id: uploadId }]] : [[]]
    if (sql.includes('FROM user_coupons')) return [[coupon]]
    if (/^(INSERT|UPDATE)/.test(sql)) {
      writes.push(sql)
      if (sql.startsWith('INSERT INTO orders')) {
        const [id, , , , building, room, campus, , pricing_version, food_pickup_point, food_pickup_location, , , food_base_fee, building_fee, , original_price, coupon_discount, rider_income, status] = params
        orders.push({ id, building, room, campus, order_type: 'food', pricing_version, food_pickup_point, food_pickup_location, food_base_fee, building_fee, original_price, coupon_discount, rider_income, status })
      }
      return [{ affectedRows: 1 }]
    }
    throw Error('Unexpected SQL: ' + sql)
  } }
  class FixedDate extends Date { static now() { return Date.parse('2026-12-07T04:00:00Z') } }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'routes/mini.js'), 'utf8'), {
    module: { exports: {} }, Date: FixedDate, console,
    require(name) {
      if (name === 'express') return { Router: () => router }
      if (name === 'express-rate-limit') return () => () => {}
      if (name === 'crypto') return require('node:crypto')
      if (name === '../db') return { pool: db, transaction: cb => cb(db) }
      if (name === '../campus-change') return { lockCampusUser: async () => user }
      if (name === '../idempotency') return { sendIdempotent: (_, res, data) => res.json(data) }
      if (name === '../rider-notify') return { queueNewOrderRiderEmail: async (_, orderId) => queued.push(orderId) }
      const supported = ['http','validation','business-rules','campus-config','food-config','food-pricing','item-pricing','order-privacy']
      if (supported.includes(name.slice(3))) return require(path.join(root, name.slice(3)))
      return {}
    }
  }, { filename: 'food-order-route-test.js' })
  const create = (body, campus = 'nanhai') => new Promise((resolve, reject) => {
    routes.get('post:/orders')({ miniUser: { ...user, campus }, body: { orderType: 'food', pickupPoint: 'sunshine', uploadId, ...body } }, { json: resolve }, reject)
  })
  await assert.rejects(create({ quotedTotal: 2 }), { code: 'PRICE_QUOTE_CHANGED' })
  await assert.rejects(create({ quotedTotal: 1.5, pickupPoint: 'north_gate' }), { code: 'PRICE_QUOTE_CHANGED' })
  await assert.rejects(create({ quotedTotal: 1, pickupPoint: 'dorm_downstairs' }), { code: 'PRICE_QUOTE_CHANGED' })
  await assert.rejects(create({ quotedTotal: 3.5, uploadId: 'unowned-upload-0001' }), { code: 'PICKUP_UPLOAD_INVALID' })
  await assert.rejects(create({ quotedTotal: 3.5 }, 'shipai'), { code: 'FOOD_CAMPUS_CLOSED' })
  assert.equal(writes.length, 0, 'Rejected attempts must not create orders or consume uploads/coupons')
  const { order: discounted } = await create({ quotedTotal: 2.5, couponId: coupon.id })
  assert.equal(discounted.pricingVersion, 2)
  assert.equal(discounted.originalPrice, 3.5)
  assert.equal(discounted.discountAmount, 1)
  assert.equal(discounted.status, 'unpaid')
  assert.equal(orders[0].rider_income, 3.15)
  const { order: dorm } = await create({ quotedTotal: 0.5, pickupPoint: 'dorm_downstairs' })
  assert.equal(dorm.originalPrice, 0.5)
  assert.equal(dorm.food.pickupLocation, '9栋楼下停车场')
  assert.equal(orders[1].building_fee, 0)
  coupon.min_spend = 0
  const { order: free } = await create({ quotedTotal: 0, pickupPoint: 'dorm_downstairs', couponId: coupon.id })
  assert.equal(free.status, 'waiting')
  assert.equal(free.discountAmount, 0.5)
  assert.deepEqual(queued, [free.id])
}

async function main() {
  testFoodConfig()
  testFoodPricing()
  await testFoodOrderRoute()
  console.log('Food checks passed: new price table, dorm exception, actual create route, old-quote rejection, coupons and upload ownership.')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
