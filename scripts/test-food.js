const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const root = path.resolve(process.argv[2] || path.join(__dirname, '../server/src'))
const {
  FOOD_PICKUP_POINTS,
  FOOD_BUILDING_9_FEE,
  FOOD_LOW_FLOOR_DOOR_FEE,
  FOOD_HIGH_FLOOR_DOOR_FEE,
  FOOD_DORM_DOWNSTAIRS_DOOR_FEE,
  FOOD_OPEN_TIME,
  FOOD_CLOSE_TIME,
  FOOD_DELIVERY_MINUTES,
  normalizedBuilding,
  isFoodBuilding9,
  resolveFoodPickupLocation,
  getFoodDoorFee,
  getFoodPickupLocationOptions,
  isFoodCampus,
  getFoodPickupPoint
} = require(path.join(root, 'food-config'))
const { calculateFoodPrice } = require(path.join(root, 'food-pricing'))

const expected = {
  // Base fee, followed by ordinary low/high-floor door and building 9 downstairs/door.
  north_gate: [3, 3.5, 4, 3.5, 4], southeast_gate: [3, 3.5, 4, 3.5, 4], sunshine: [5.5, 6, 6.5, 6, 6.5],
  commercial_street: [2.5, 3, 3.5, 3, 3.5], zijinghu_market: [3.5, 4, 4.5, 4, 4.5], dorm_downstairs: [0, 1, 1, null, 1]
}

function testFoodConfig() {
  // 六个取餐点的基础费。
  assert.strictEqual(FOOD_PICKUP_POINTS.length, 6)
  const byValue = Object.fromEntries(FOOD_PICKUP_POINTS.map(p => [p.value, p]))
  for (const [key, [base]] of Object.entries(expected)) assert.equal(byValue[key].fee, base)
  assert.strictEqual(byValue.sunshine.area, 'outside')
  assert.strictEqual(byValue.zijinghu_market.label, '紫荆湖市集')
  assert.strictEqual(byValue.dorm_downstairs.area, 'dorm')
  // 营业时段 / 送达时限
  assert.strictEqual(FOOD_OPEN_TIME, '08:00')
  assert.strictEqual(FOOD_CLOSE_TIME, '20:00')
  assert.strictEqual(FOOD_DELIVERY_MINUTES, 30)
  assert.strictEqual(FOOD_BUILDING_9_FEE, 0.5)
  assert.strictEqual(FOOD_LOW_FLOOR_DOOR_FEE, 0.5)
  assert.strictEqual(FOOD_HIGH_FLOOR_DOOR_FEE, 1)
  assert.strictEqual(FOOD_DORM_DOWNSTAIRS_DOOR_FEE, 1)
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
  assert.deepEqual(getFoodPickupLocationOptions('7'), ['8栋侧门', '7栋楼下'])
  assert.deepEqual(getFoodPickupLocationOptions('9'), ['9栋楼下停车场'])
  assert.equal(getFoodDoorFee('north_gate', '7', '101'), 0.5)
  assert.equal(getFoodDoorFee('north_gate', '7', '421'), 1)
  assert.equal(getFoodDoorFee('north_gate', '9', '421'), 0.5)
  assert.equal(getFoodDoorFee('dorm_downstairs', '9', '421'), 1)
  // 校区门控：仅南海
  assert.strictEqual(isFoodCampus('nanhai'), true)
  assert.strictEqual(isFoodCampus('shipai'), false)
  assert.strictEqual(isFoodCampus('gqg'), false)
  // 取餐点查询
  assert.strictEqual(getFoodPickupPoint('north_gate').label, '北门')
  assert.strictEqual(getFoodPickupPoint('bad'), null)
}

function testFoodPricing() {
  for (const [point, [base, lowDoor, highDoor, ninthDownstairs, ninthDoor]] of Object.entries(expected)) {
    for (const [building, room, downstairs, door] of [
      ['7', '101', point === 'dorm_downstairs' ? null : base, lowDoor],
      ['7', '421', point === 'dorm_downstairs' ? null : base, highDoor],
      ['9', '421', point === 'dorm_downstairs' ? null : ninthDownstairs, ninthDoor],
      ['9栋', '421', point === 'dorm_downstairs' ? null : ninthDownstairs, ninthDoor]
    ]) {
      for (const [noUpstairs, total] of [[true, downstairs], [false, door]]) {
        const quote = () => calculateFoodPrice(getFoodPickupPoint(point), building, { commission_rate: 10 }, room, noUpstairs)
        if (total === null) {
          assert.throws(quote, { code: 'FOOD_SAME_DOWNSTAIRS' })
        } else {
          const doorFee = noUpstairs ? 0 : point === 'dorm_downstairs' ? 1 : building === '9' || building === '9栋' ? 0.5 : room.startsWith('4') ? 1 : 0.5
          assert.deepEqual(quote(), { pricingVersion: 5, pickupPoint: point, baseFee: base, buildingFee: total - base - doorFee, doorFee, total, commissionRate: 10 })
        }
      }
    }
  }
  assert.throws(() => calculateFoodPrice(null, '7', {}), /FOOD_PICKUP_POINT_REQUIRED/)
  assert.equal(calculateFoodPrice(getFoodPickupPoint('commercial_street'), '9', { commission_rate: 0 }).commissionRate, 0)
}

async function testFoodOrderRoute() {
  const router = {}, routes = new Map(), orders = [], writes = [], queued = []
  for (const method of ['get', 'post', 'put']) router[method] = (route, ...handlers) => routes.set(method + ':' + route, handlers.at(-1))
  const user = { id: 1, campus: 'nanhai', nickname: '示例', building: '9', room: '421' }
  const coupon = { id: 'fixture-coupon', amount: 1, min_spend: 3, campus: 'nanhai' }
  const uploadId = 'fixture-upload-0001'
  const secondUploadId = 'fixture-upload-0002'
  const thirdUploadId = 'fixture-upload-0003'
  const attachments = []
  const db = { async execute(sql, params) {
    if (sql.includes('WHERE o.id = ?')) return [orders.filter(order => order.id === params[0])]
    if (sql.includes('FROM platform_settings')) return [[{ service_status: 'open', commission_rate: 10 }]]
    if (sql.includes('FROM order_uploads')) {
      assert.match(sql, /user_id = \? AND kind = 'pickup' AND status = 'uploaded' AND id IN .* FOR UPDATE/)
      return [params[0] === user.id ? params.slice(1).filter(id => [uploadId, secondUploadId, thirdUploadId].includes(id)).map(id => ({ id })) : []]
    }
    if (sql.includes('FROM user_coupons')) return [[coupon]]
    if (/^(INSERT|UPDATE)/.test(sql)) {
      writes.push(sql)
      if (sql.startsWith('INSERT INTO orders')) {
        assert.equal((sql.match(/\?/g) || []).length, params.length)
        const [id, , , , building, room, campus, , no_upstairs, note, pricing_version, food_pickup_point, food_pickup_location, , , food_base_fee, door_fee, building_fee, , original_price, coupon_discount, rider_income, status] = params
        orders.push({ id, building, room, campus, order_type: 'food', no_upstairs, note, pricing_version, food_pickup_point, food_pickup_location, food_base_fee, door_fee, building_fee, original_price, coupon_discount, rider_income, status })
      }
      if (sql.startsWith('INSERT INTO order_attachments')) {
        assert.match(sql, /'pickup'/)
        attachments.push([params[0], params[1]])
        const order = orders.find(order => order.id === params[0])
        order.pickup_attachment_ids = [order.pickup_attachment_ids, params[1]].filter(Boolean).join(',')
      }
      return [{ affectedRows: 1 }]
    }
    throw Error('Unexpected SQL: ' + sql)
  } }
  class FixedDate extends Date { static now() { return Date.parse('2026-12-07T04:00:00Z') } }
  const miniModule = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'routes/mini.js'), 'utf8') + '\nmodule.exports = { mapOrder, evaluateOrderGrab }', {
    module: miniModule, Date: FixedDate, console,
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
  const legacyNinthQuotes = { north_gate: 2.5, southeast_gate: 2.5, sunshine: 3.5, commercial_street: 1.5 }
  for (const [pickupPoint, quotedTotal] of Object.entries(legacyNinthQuotes)) {
    await assert.rejects(create({ quotedTotal, pickupPoint }), { code: 'PRICE_QUOTE_CHANGED' })
  }
  const historic = miniModule.exports.mapOrder({ id: 'legacy-food-fixture', order_type: 'food', campus: 'nanhai', building: '9', status: 'picked', food_pickup_point: 'sunshine', pricing_version: 2, original_price: 3.5, food_base_fee: 3, building_fee: 0.5 })
  assert.equal(historic.pricingVersion, 2)
  assert.equal(historic.originalPrice, 3.5)
  assert.equal(historic.food.baseFee, 3)
  assert.equal(historic.statusText, '骑手已取货')
  assert.equal(historic.noUpstairs, false)
  assert.equal(historic.doorFee, 0)
  const prior = miniModule.exports.mapOrder({ id: 'previous-food-fixture', order_type: 'food', campus: 'nanhai', building: '9', status: 'waiting', food_pickup_point: 'commercial_street', pricing_version: 3, original_price: 3, food_base_fee: 2.5, building_fee: 0.5, door_fee: 0 })
  assert.equal(prior.originalPrice, 3)
  assert.equal(prior.pricingVersion, 3)
  assert.equal(prior.doorFee, 0)
  await assert.rejects(create({ quotedTotal: 6.5, uploadId: 'unowned-upload-0001' }), { code: 'PICKUP_UPLOAD_INVALID' })
  await assert.rejects(create({ quotedTotal: 6.5, uploadIds: [] }), { code: 'INVALID_PICKUP_IMAGES' })
  await assert.rejects(create({ quotedTotal: 6.5, uploadIds: [uploadId, secondUploadId, thirdUploadId, 'fixture-upload-0004'] }), { code: 'INVALID_PICKUP_IMAGES' })
  await assert.rejects(create({ quotedTotal: 6.5, uploadIds: [uploadId, uploadId] }), { code: 'DUPLICATE_PICKUP_UPLOAD' })
  await assert.rejects(create({ quotedTotal: 6.5, uploadIds: [uploadId, 'unowned-upload-0001'] }), { code: 'PICKUP_UPLOAD_INVALID' })
  await assert.rejects(create({ quotedTotal: 6.5 }, 'shipai'), { code: 'FOOD_CAMPUS_CLOSED' })
  await assert.rejects(create({ quotedTotal: 6.5, noUpstairs: 'false' }), { code: 'INVALID_INPUT' })
  await assert.rejects(create({ quotedTotal: 3, pickupPoint: 'commercial_street' }), { code: 'PRICE_QUOTE_CHANGED' })
  await assert.rejects(create({ quotedTotal: 0.5, pickupPoint: 'dorm_downstairs' }), { code: 'PRICE_QUOTE_CHANGED' })
  for (const building of ['7', '9']) {
    user.building = building
    await assert.rejects(create({ quotedTotal: 1, pickupPoint: 'dorm_downstairs', noUpstairs: true, couponId: coupon.id }), { code: 'FOOD_SAME_DOWNSTAIRS' })
  }
  await assert.rejects(create({ quotedTotal: 1, pickupPoint: 'dorm_downstairs', couponId: coupon.id }), { code: 'COUPON_MIN_SPEND_NOT_MET' })
  assert.equal(writes.length, 0, 'Rejected attempts must not create orders or consume uploads/coupons')
  const { order: discounted } = await create({ quotedTotal: 5.5, couponId: coupon.id })
  assert.equal(discounted.pricingVersion, 5)
  assert.equal(discounted.doorFee, 0.5)
  assert.equal(discounted.buildingFee, 0.5)
  assert.equal(discounted.originalPrice, 6.5)
  assert.equal(discounted.discountAmount, 1)
  assert.equal(discounted.status, 'unpaid')
  assert.equal(discounted.noUpstairs, false, 'Old clients default to room delivery')
  assert.equal(orders[0].rider_income, 5.85)
  const { order: dorm } = await create({ quotedTotal: 1, pickupPoint: 'dorm_downstairs', pickupLocation: '9栋楼下停车场', noUpstairs: false })
  assert.equal(dorm.originalPrice, 1)
  assert.equal(dorm.doorFee, 1)
  assert.equal(dorm.food.baseFee, 0)
  assert.equal(dorm.food.pickupLocation, '9栋楼下停车场')
  assert.equal(orders[1].building_fee, 0)
  assert.equal(dorm.noUpstairs, false, 'Picking up downstairs does not change the delivery mode')
  coupon.min_spend = 0
  const { order: free } = await create({ quotedTotal: 0, pickupPoint: 'dorm_downstairs', pickupLocation: '9栋楼下停车场', couponId: coupon.id, noUpstairs: false })
  assert.equal(free.status, 'waiting')
  assert.equal(free.discountAmount, 1)
  assert.deepEqual(queued, [free.id])
  // The multi-image protocol sends only uploadIds; the three successful single-image orders above send only uploadId.
  const { order: multi } = await create({ pickupPoint: 'zijinghu_market', quotedTotal: 4.5, uploadId: undefined, uploadIds: [uploadId, secondUploadId, thirdUploadId] })
  assert.equal(multi.originalPrice, 4.5, 'Additional proofs do not affect price')
  assert.equal(multi.food.pickupPointLabel, '紫荆湖市集')
  assert.equal(multi.status, 'unpaid')
  assert.deepEqual(attachments.filter(([id]) => id === multi.id).map(([, image]) => image), [uploadId, secondUploadId, thirdUploadId])
  assert.deepEqual(Array.from(multi.screenshots), [uploadId, secondUploadId, thirdUploadId].map(image => '/mini/orders/' + multi.id + '/attachments/' + image))
  const { order: downstairs } = await create({ quotedTotal: 6, noUpstairs: true, note: '请放在宿舍楼入口旁' })
  const downstairsRow = orders.find(order => order.id === downstairs.id)
  assert.equal(downstairsRow.no_upstairs, 1)
  assert.equal(downstairs.noUpstairs, true)
  assert.equal(downstairs.doorFee, 0)
  assert.equal(downstairs.originalPrice, 6, 'Downstairs keeps the ninth-building distance surcharge')
  assert.equal(downstairs.note, '请放在宿舍楼入口旁')
  const publicOrder = miniModule.exports.mapOrder(downstairsRow)
  assert.equal(publicOrder.noUpstairs, true, 'Rider hall gets the delivery mode')
  assert.equal(publicOrder.note, '', 'Rider hall does not expose the note')
  const rider = { userId: 2, building: '1', gender: 'male' }
  const paidOrder = { ...downstairsRow, user_id: user.id, building: '1', paid_amount: 6 }
  assert.equal(miniModule.exports.evaluateOrderGrab(rider, { ...paidOrder, no_upstairs: 0 }).code, 'NANHAI_GENDER_MISMATCH')
  assert.equal(miniModule.exports.evaluateOrderGrab(rider, paidOrder).blocked, false, 'A downstairs delivery does not require entering the dorm')
}

async function testOrderEmails() {
  const mails = []
  const orders = [
    { order_type: 'food', no_upstairs: 1, building: '9' },
    { order_type: 'food', no_upstairs: 0, building: '7' },
    { order_type: 'express', no_upstairs: 1, building: '9' }
  ].map((fields, id) => ({
    ...fields, id: `order-${id}`, campus: 'nanhai', status: 'waiting',
    food_pickup_point: 'north_gate', rider_income: '3.50', urgency: 'urgent', paid_amount: '3.00'
  }))
  const connection = { async execute(sql, [id] = []) {
    if (sql.includes('SELECT order_id FROM order_notifications')) return [[{ order_id: id }]]
    if (sql.includes('FROM orders WHERE id = ?')) {
      assert.match(sql, /\border_type\b/, 'The worker must select the saved order type')
      const order = { ...orders.find(order => order.id === id) }
      if (!/\bno_upstairs\b/.test(sql)) delete order.no_upstairs
      return [[order]]
    }
    if (sql.includes('SELECT id, order_id, status, attempts')) return [[{ attempts: 0 }]]
    if (sql.includes('FROM platform_settings')) return [[{ service_status: 'open' }]]
    if (sql.includes('FROM riders')) return [[{ email: 'rider@example.com' }]]
    assert.match(sql, /SET status = 'processing'/)
    return [{ affectedRows: 1 }]
  } }
  const dependencies = {
    './db': {
      transaction: callback => callback(connection),
      pool: {
        query: async () => [orders.map(order => ({ id: order.id }))],
        async execute(sql, params) {
          if (sql.includes('SELECT o.status AS order_status')) {
            const order = orders.find(item => item.id === params[0])
            return [[{ ...order, order_status: order.status, service_status: 'open' }]]
          }
          return [{ affectedRows: 1 }]
        }
      }
    },
    './config': { urgentEmail: { enabled: true }, adminCorsOrigin: 'https://admin.example.com' },
    './urgent-email': { sendRiderNotificationEmail: recordEmail, sendUrgentOrderEmail: recordEmail }
  }
  async function recordEmail(_, message) {
    mails.push(message)
    return { ok: true, code: 'ACCEPTED' }
  }
  function loadWorker(file) {
    const module = { exports: {} }
    vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), {
      module, console: { log() {} },
      require: name => dependencies[name] || require(path.join(root, name))
    }, { filename: file })
    return module.exports
  }
  const riderNotify = loadWorker('rider-notify.js')
  assert.equal((await riderNotify.processNewOrderRiderEmails()).processed, orders.length)
  assert.equal(mails.length, orders.length)
  assert.deepEqual(mails.map(mail => mail.subject), [
    '【校园递小帮-外卖】 华师南海校区新外卖订单待接：order-0',
    '【校园递小帮-外卖】 华师南海校区新外卖订单待接：order-1',
    '【校园递小帮-快递】 华师南海校区新订单待接：order-2'
  ])
  assert.match(mails[0].text, /^配送位置：宿舍楼下$/m)
  assert.match(mails[0].text, /^送达楼栋：9栋$/m)
  assert.match(mails[0].text, /取餐点：北门/)
  assert.match(mails[1].text, /^配送位置：宿舍门口$/m)
  assert.match(mails[2].text, /^送达：9栋$/m)
  assert.doesNotMatch(mails[2].text, /配送位置：/)

  mails.length = 0
  // Exercise the worker's subject for both types without changing actual alert eligibility.
  const urgentAlerts = loadWorker('urgent-alert-sweep.js')
  assert.equal((await urgentAlerts.processUrgentOrderAlerts()).processed, orders.length)
  assert.deepEqual(mails.map(mail => mail.subject), [
    '【校园递小帮-外卖】 很急订单 order-0 等待超时',
    '【校园递小帮-外卖】 很急订单 order-1 等待超时',
    '【校园递小帮-快递】 很急订单 order-2 等待超时'
  ])
}

async function main() {
  testFoodConfig()
  testFoodPricing()
  await testFoodOrderRoute()
  console.log('Food checks passed: 22 valid prices, same-downstairs rejection, actual create route, stored fee snapshot, old-quote rejection, coupons, downstairs delivery and legacy defaults, multi-image attachment binding, cap, duplicate and ownership checks.')
  await testOrderEmails()
  console.log('Order email checks passed: new order and urgent alert subjects by order type, plus saved food delivery mode.')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
