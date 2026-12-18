const assert = require('assert/strict')
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const { calculateItemizedPrice } = require('../server/src/item-pricing')
const { getCampusConfig } = require('../server/src/campus-config')

const root = path.resolve(__dirname, '..')
const baseSettings = {
  item_pricing_version: 2,
  item_small_campus_price: 1, item_small_off_campus_price: 2,
  item_medium_campus_price: 3, item_medium_off_campus_price: 4,
  item_large_campus_price: 5, item_large_off_campus_price: 6,
  item_urgent_fee: 4, item_door_fee: 1, item_upper_floor_door_fee: 1.5,
  item_building_9_fee: 0.5,
  bundle_tier0_threshold: 5, bundle_tier0_discount: 0.5,
  bundle_tier1_threshold: 10, bundle_tier1_discount: 1,
  bundle_tier2_threshold: 20, bundle_tier2_discount: 3,
  commission_rate: 10, close_time: '23:00:00', observation_hours: 24,
  service_status: 'open'
}

function settingsFor(campus) {
  // Different campus prices expose accidental fallback to Nanhai defaults.
  return { ...baseSettings, ...(campus === 'shipai' ? {
    item_small_campus_price: 3, item_small_off_campus_price: 3,
    item_medium_campus_price: 5, item_medium_off_campus_price: 5,
    item_large_campus_price: 8, item_large_off_campus_price: 8,
    item_door_fee: 2, item_upper_floor_door_fee: 2
  } : campus === 'gqg' ? { item_door_fee: 0.5, item_upper_floor_door_fee: 1 } : {}), campus }
}

function clientPricing(settings) {
  return {
    version: settings.item_pricing_version,
    ...Object.fromEntries(['small', 'medium', 'large'].map(size => [size, {
      campus: settings[`item_${size}_campus_price`], off_campus: settings[`item_${size}_off_campus_price`]
    }])),
    urgentFee: settings.item_urgent_fee, doorFee: settings.item_door_fee,
    upperFloorDoorFee: settings.item_upper_floor_door_fee, building9Fee: settings.item_building_9_fee,
    bundleTiers: [0, 1, 2].map(index => ({
      threshold: settings[`bundle_tier${index}_threshold`], amount: settings[`bundle_tier${index}_discount`]
    }))
  }
}

function loadPage() {
  let definition, modal
  const module = { exports: {} }
  const store = { saveOrders() {}, getOrders: () => [], isRegistrationComplete: () => true, getSettings: () => ({}) }
  let submitted
  vm.runInNewContext(fs.readFileSync(path.join(root, 'packages/order/create/create.js'), 'utf8') + '\nmodule.exports = { normalizePricing }', {
    module, console, wx: { showModal(value) { modal = value } },
    require(name) {
      if (name === '../../../utils/page') return value => { definition = value }
      if (name === '../../../utils/store') return store
      if (name === '../../../utils/content-security') return {}
      if (name === '../../../utils/order-api') return { UPLOAD_SCOPES: { pickup: 'pickup' }, openUploadSession: () => ({}), createOrder(input) { submitted = input; return Promise.resolve({ id: 'new', status: 'waiting' }) } }
      return require(path.resolve(root, 'packages/order/create', name))
    }
  })
  const page = {
    ...definition, data: JSON.parse(JSON.stringify(definition.data)), couponMode: 'auto',
    setData(patch) { Object.assign(this.data, patch) }, measureScrollRange() {}, openOrderDetail() {}
  }
  return { page, normalizePricing: module.exports.normalizePricing, submitted: () => submitted, get modal() { return modal } }
}

function discountFor(total) { return total >= 20 ? 3 : total >= 10 ? 1 : total >= 5 ? 0.5 : 0 }

function testParity() {
  const { page, normalizePricing } = loadPage()
  let cases = 0
  for (const campus of ['nanhai', 'shipai', 'gqg']) {
    const settings = settingsFor(campus)
    const cfg = getCampusConfig(campus)
    for (const cachedVersion of [2, 3]) for (const size of ['small', 'medium', 'large']) {
      for (const scope of ['campus', 'off_campus']) for (const count of [1, 2, 4, 8]) {
        for (const urgency of ['today', 'soon', 'urgent']) for (const toDoor of [false, true]) {
          for (const building of campus === 'shipai' ? ['东2栋'] : ['7', '9']) for (const room of ['321', '421']) {
            const items = Array.from({ length: count }, (_, index) => ({ scope, size, uploadId: String(index).padStart(16, '0'), image: 'local' }))
            const user = { campus, building, room }
            const server = calculateItemizedPrice(items, urgency, !toDoor, { ...settings, item_pricing_version: 3 }, user, cfg.building9Fee)
            const before = Math.round((server.itemSubtotal + server.urgencyFee + server.doorFee + server.buildingFee) * 100) / 100
            assert.equal(server.bundleDiscount, discountFor(before))
            assert.equal(server.total, Number((before - discountFor(before)).toFixed(2)))
            page.refresh(items, {
              pricing: normalizePricing({ ...clientPricing(settings), version: cachedVersion }),
              user, urgency, deliveryMode: toDoor ? 'door' : 'downstairs',
              scopeStations: [{ value: scope, priceScope: scope, title: scope }], coupons: []
            })
            assert.equal(Number(page.data.totalText), server.total, JSON.stringify({ campus, cachedVersion, size, scope, count, urgency, toDoor, building, room }))
            assert.equal(Number(page.data.discountText), server.bundleDiscount)
            if (before < 20) {
              const nextThreshold = before < 5 ? 5 : before < 10 ? 10 : 20
              assert(page.data.nextDiscountText.includes((nextThreshold - before).toFixed(2)), 'Next tier hint must include service fees')
            } else assert.equal(page.data.nextDiscountText, '已享受最高档多件优惠')
            cases++
          }
        }
      }
    }
  }
  return cases
}

function testGqgAlignedPricing() {
  const { page, normalizePricing } = loadPage()
  const settings = settingsFor('gqg')
  let cases = 0
  for (const building of ['1栋', '9栋', '东一栋', '东1栋']) {
    for (const room of ['121', '321', '421']) for (const toDoor of [false, true]) {
      for (const size of ['small', 'medium', 'large']) for (const scope of ['campus', 'off_campus']) {
        for (const count of [1, 4]) for (const urgency of ['today', 'soon', 'urgent']) {
          const items = Array.from({ length: count }, () => ({ scope, size, image: 'local' }))
          const user = { campus: 'gqg', building, room }
          const doorFee = toDoor ? (Number(room[0]) >= 4 ? 1 : 0.5) : 0
          const buildingFee = ['东一栋', '东1栋'].includes(building) ? 0.5 : 0
          const before = count * settings[`item_${size}_${scope}_price`] + doorFee + buildingFee + (urgency === 'urgent' ? 4 : urgency === 'soon' ? 2 : 0)
          const expected = before - discountFor(before)
          page.refresh(items, { pricing: normalizePricing(clientPricing(settings)), user, urgency,
            deliveryMode: toDoor ? 'door' : 'downstairs', coupons: [] })
          assert.equal(Number(page.data.deliveryFeeText), doorFee)
          assert.equal(Number(page.data.buildingFeeText), buildingFee)
          assert.equal(Number(page.data.totalText), expected)
          const server = calculateItemizedPrice(items, urgency, !toDoor, { ...settings, item_pricing_version: 3 }, user, false)
          assert.equal(server.buildingFee, buildingFee)
          assert.equal(server.doorFee, doorFee)
          assert.equal(server.total, expected, 'Approved frontend and backend new prices must agree')
          cases++
        }
      }
    }
  }
  console.log(`GQG pricing checks passed: ${cases} frontend/backend new-price cases including East dorm aliases and floor boundaries.`)
}

function testBoundariesAndCoupons() {
  const { page, normalizePricing } = loadPage()
  const item = { scope: 'campus', size: 'small', uploadId: 'a'.repeat(16), image: 'local' }
  for (const threshold of [5, 10, 20]) for (const delta of [-0.01, 0, 0.01]) {
    for (const feeKind of ['urgent', 'door', 'building', 'all']) {
      const urgent = ['urgent', 'all'].includes(feeKind)
      const door = ['door', 'all'].includes(feeKind)
      const building = ['building', 'all'].includes(feeKind)
      const fees = (urgent ? 4 : 0) + (door ? 1 : 0) + (building ? 0.5 : 0)
      // At the first threshold the combined fees can exceed the target; test other combinations there.
      if (threshold + delta <= fees) continue
      const settings = { ...baseSettings, item_pricing_version: 3, item_small_campus_price: Number((threshold + delta - fees).toFixed(2)) }
      const user = { campus: 'nanhai', building: building ? '9' : '7', room: '321' }
      const result = calculateItemizedPrice([item], urgent ? 'urgent' : 'today', !door, settings, user)
      assert.equal(result.bundleDiscount, discountFor(threshold + delta))
      assert.equal(result.total, Number((threshold + delta - discountFor(threshold + delta)).toFixed(2)))
      page.refresh([item], { pricing: normalizePricing(clientPricing(settings)), user, urgency: urgent ? 'urgent' : 'today', deliveryMode: door ? 'door' : 'downstairs', coupons: [] })
      assert.equal(Number(page.data.totalText), result.total)
    }
  }
  const settings = { ...baseSettings, item_pricing_version: 3 }
  const user = { campus: 'nanhai', building: '7', room: '321' }
  const coupon = { id: 'coupon', amount: 2, status: 'available', expiresAtMs: Date.now() + 60000 }
  for (const [minSpend, expected] of [[5, 4.5], [4.5, 2.5]]) {
    page.refresh([item], { pricing: normalizePricing(clientPricing(settings)), user, urgency: 'urgent', deliveryMode: 'downstairs', coupons: [{ ...coupon, minSpend }] })
    assert.equal(Number(page.data.totalText), expected, 'Coupon eligibility must use the total after bundle discount')
  }
  page.refresh([item], { coupons: [{ ...coupon, amount: 99, minSpend: 0 }] })
  assert.equal(Number(page.data.totalText), 0, 'Coupon cannot make payment negative')
  const largeDiscount = { ...settings, bundle_tier0_discount: 99 }
  assert.equal(calculateItemizedPrice([item], 'urgent', true, largeDiscount, user).total, 0)
  page.refresh([item], { pricing: normalizePricing(clientPricing(largeDiscount)), coupons: [] })
  assert.equal(Number(page.data.totalText), 0, 'Frontend and backend cap bundle discounts at the eligible total')
}

function routeHarness(campus, version, quote, coupon, now = '2026-10-20T04:00:00Z') {
  const settings = settingsFor(campus)
  const rows = []
  const uploads = [{ id: 'a'.repeat(16) }]
  const user = { id: 123, campus, nickname: 'fixture', phone: '13800000000', building: campus === 'shipai' ? '东2栋' : '9', room: '421' }
  const rider = { id: 456, campus, gender: 'female', experience_points: 0 }
  const db = { async execute(sql, values) {
    if (sql.includes('FROM riders') && sql.includes('WHERE user_id = ?')) return [[rider]]
    if (sql.startsWith('SELECT COUNT(*) AS total FROM orders WHERE rider_id')) return [[{ total: 0 }]]
    if (sql.startsWith("UPDATE orders SET rider_id = ?, status = 'accepted'")) {
      Object.assign(rows.find(row => row.id === values[1]), { rider_id: values[0], status: 'accepted' })
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('WHERE o.id = ?')) return [rows.map(row => ({ ...row, close_time: settings.close_time }))]
    if (sql.includes('FROM platform_settings')) {
      if (sql.includes('commission_rate')) assert.equal(values[0], campus, 'Read authenticated campus pricing')
      return [[settings]]
    }
    if (sql.startsWith('SELECT id FROM order_uploads')) return [uploads.filter(upload => values.slice(1).includes(upload.id))]
    if (sql.includes('FROM user_coupons')) return [[coupon]]
    if (sql.startsWith('INSERT INTO orders')) {
      const columns = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')')).split(',').map(value => value.trim())
      rows.push(Object.fromEntries(columns.slice(0, values.length).map((column, index) => [column, values[index]])))
      return [{ affectedRows: 1 }]
    }
    if (/^(UPDATE|INSERT INTO order_attachments)/.test(sql)) return [{ affectedRows: 1 }]
    throw new Error('Unexpected SQL: ' + sql)
  } }
  const routes = new Map()
  const router = {}
  for (const method of ['get', 'post', 'put']) router[method] = (route, ...handlers) => routes.set(method + ':' + route, handlers.at(-1))
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return Date.parse(now) }
  }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'server/src/routes/mini.js'), 'utf8'), {
    module: { exports: {} }, console, Date: FixedDate, Buffer,
    require(name) {
      if (name === 'express') return { Router: () => router }
      if (name === 'express-rate-limit') return () => () => {}
      if (name === 'crypto') return require('crypto')
      if (name === '../config') return { newAppOnlyRiderAcceptCampuses: [] }
      if (name === '../db') return { pool: db, transaction: callback => callback(db) }
      if (name === '../idempotency') return { sendIdempotent: (request, response, data) => response.json(data) }
      if (name === '../campus-change') return { lockCampusUser: async () => user }
      if (['../urgent-alert-queue', '../rider-notify'].includes(name)) return { queueUrgentOrderAlert: async () => {}, queueNewOrderRiderEmail: async () => {}, skipUrgentOrderAlert: async () => {}, skipNewOrderRiderEmail: async () => {} }
      if (['../http', '../validation', '../business-rules', '../campus-config', '../item-pricing', '../order-privacy', '../rider-level'].includes(name)) return require(path.resolve(root, 'server/src/routes', name))
      return {}
    }
  })
  const body = {
    items: [{ scope: 'campus', size: 'small', uploadId: uploads[0].id }],
    urgency: 'urgent', noUpstairs: false, pricingVersion: version, quotedTotal: quote,
    building: user.building, room: user.room, pickupStation: getCampusConfig(campus).stations?.[0]?.value,
    couponId: coupon ? coupon.id : ''
  }
  function invoke(route, request) {
    return new Promise((resolve, reject) => routes.get(route)(request, { json: resolve, status() { return this } }, reject))
  }
  return {
    settings, rows, user, body, rider, uploads,
    order: () => invoke('post:/orders', { body, miniUser: user }),
    accept: orderId => invoke('post:/rider/orders/:id/accept', { params: { id: orderId }, miniUser: { ...user, id: 456 } }),
    readSettings: () => invoke('get:/settings', { query: { campus } })
  }
}

async function testRoutes() {
  // Validate the real creation route passes authenticated campus into pricing,
  // persists East-dorm fees and calculates GQG's existing 20% commission after bundle discount.
  for (const building of ['东一', '东1']) for (const room of ['321', '421']) {
    for (const noUpstairs of [false, true]) for (const couponAmount of [0, 2]) {
      const coupon = couponAmount ? { id: 'gqg-coupon', amount: couponAmount, min_spend: 0, campus: 'gqg' } : null
      const fixture = routeHarness('gqg', 3, 0, coupon)
      fixture.settings.commission_rate = 20
      Object.assign(fixture.user, { building, room })
      Object.assign(fixture.body, { building, room, noUpstairs })
      const doorFee = noUpstairs ? 0 : room === '421' ? 1 : 0.5
      const before = 1 + 4 + 0.5 + doorFee
      const total = before - discountFor(before)
      fixture.body.quotedTotal = total - couponAmount
      await fixture.order()
      const row = fixture.rows[0]
      assert.equal(row.building_fee, 0.5)
      assert.equal(row.door_fee, doorFee)
      assert.equal(row.original_price, total)
      assert.equal(row.coupon_discount, couponAmount)
      assert.equal(row.rider_income, Number((total * 0.8).toFixed(2)))
      fixture.body.quotedTotal += 1
      await assert.rejects(fixture.order, error => error.code === 'PRICE_QUOTE_CHANGED')
      assert.equal(fixture.rows.length, 1, 'Mismatched quote must not create another order')
    }
  }
  for (const building of ['东2', '东二', '东2栋', '东二栋']) {
    const retired = routeHarness('gqg', 3, 0)
    retired.user.building = building
    // An old client still uses the saved address even when it does not send a building in this request.
    delete retired.body.building
    await assert.rejects(retired.order, error => error.code === 'PROFILE_ADDRESS_REQUIRED')
    assert.equal(retired.rows.length, 0)
    delete retired.body.items
    Object.assign(retired.body, { scope: 'campus', pieces: 1, uploadIds: ['a'.repeat(16)] })
    await assert.rejects(retired.order, error => error.code === 'PROFILE_ADDRESS_REQUIRED')
    assert.equal(retired.rows.length, 0)
  }
  const clientConfig = require('../config/constants')
  const { formatDormBuilding } = require('../server/src/business-rules')
  assert.equal(formatDormBuilding('东2', 'gqg'), '东2栋', 'Historical orders retain their address')
  for (const name of ['东1栋', '东一栋']) {
    assert.equal(clientConfig.buildingGender(name, '401A', clientConfig.getCampusConfig('gqg').buildingGender), 'female')
  }
  for (const [building, gender, downstairs, allowed] of [
    ['东一', 'male', false, false], ['东1', 'male', false, false],
    ['东一', 'female', false, true], ['东一', 'male', true, true], ['1', 'male', false, true]
  ]) {
    const fixture = routeHarness('gqg', 3, 0)
    fixture.rider.gender = gender
    fixture.rows.push({ id: 'GQG-GRAB', building, room: '401A', campus: 'gqg', user_id: 999,
      status: 'waiting', original_price: 5, paid_amount: 5, no_upstairs: downstairs ? 1 : 0 })
    if (allowed) {
      const { order } = await fixture.accept('GQG-GRAB')
      assert.equal(order.status, 'accepted')
      assert.equal(order.buildingGender, building === '1' ? 'male' : 'female')
    } else {
      await assert.rejects(fixture.accept('GQG-GRAB'), error => error.status === 409 && error.code === 'NANHAI_GENDER_MISMATCH')
      assert.equal(fixture.rows[0].status, 'waiting')
    }
  }
  for (const campus of ['nanhai', 'shipai', 'gqg']) for (const version of [2, 3]) {
    const fixture = routeHarness(campus, version, 0)
    const settingsSnapshot = JSON.stringify(fixture.settings)
    const expected = calculateItemizedPrice(fixture.body.items, 'urgent', false, { ...fixture.settings, item_pricing_version: version }, fixture.user, getCampusConfig(campus).building9Fee)
    fixture.body.quotedTotal = expected.total
    const response = await fixture.readSettings()
    assert.equal(response.data.itemPricing.version, 3, 'Settings advertise the new protocol without rewriting database prices')
    await fixture.order()
    assert.equal(fixture.rows.length, 1)
    const row = fixture.rows[0]
    assert.equal(row.pricing_version, version)
    assert.equal(row.bundle_discount, expected.bundleDiscount)
    assert.equal(row.original_price, expected.total)
    assert.equal(row.rider_income, Number((expected.total * 0.9).toFixed(2)), 'Commission uses the discounted order snapshot')
    assert.equal(JSON.stringify(fixture.settings), settingsSnapshot, 'Negotiation must not mutate shared tariff settings')
    fixture.body.quotedTotal = expected.total + 1
    await assert.rejects(fixture.order, error => error.code === 'PRICE_QUOTE_CHANGED')
    assert.equal(fixture.rows.length, 1, 'Reject mismatched old and new quotes before insertion')
  }
  for (const version of [undefined, 1, 4]) {
    const fixture = routeHarness('nanhai', version, 0)
    if (version === undefined) delete fixture.body.pricingVersion
    await assert.rejects(fixture.order, error => error.code === 'PRICING_VERSION_MISMATCH')
    assert.equal(fixture.rows.length, 0)
  }
  const coupon = { id: 'coupon', amount: 2, min_spend: 6, campus: 'nanhai' }
  const fixture = routeHarness('nanhai', 3, 4, coupon)
  await fixture.order() // 1 + 4 + 1 + 0.5 - 0.5 - 2 = 4
  assert.equal(fixture.rows[0].original_price, 6)
  assert.equal(fixture.rows[0].coupon_discount, 2)
  coupon.min_spend = 6.5
  await assert.rejects(fixture.order, error => error.code === 'COUPON_MIN_SPEND_NOT_MET')
  assert.equal(fixture.rows.length, 1)
  const client = loadPage()
  client.page.data.cards = []
  client.page.createOrder()
  assert.equal(client.submitted().pricingVersion, 3)
  await Promise.resolve()
}

async function testNanhaiNorthGate() {
  const { getCampusConfig: clientCampus } = require('../config/constants')
  const { filterOrders } = require('../utils/order-filters')
  const north = 'campus_north_gate'
  const clientStations = clientCampus('nanhai').scopeStations
  assert.deepEqual(clientStations, getCampusConfig('nanhai').scopeStations)
  const { page, normalizePricing } = loadPage()
  page.data.scopeStations = clientStations
  page.data.user = { campus: 'nanhai', building: '7', room: '321' }
  page.data.pricing = normalizePricing(clientPricing(settingsFor('nanhai')))
  for (const size of ['small', 'medium', 'large']) {
    const prices = []
    for (const scope of ['campus', 'campus_7', north]) {
      page.refresh([{ id: 1, scope: 'campus', size, image: 'fixture' }], { urgency: 'today', deliveryMode: 'downstairs' })
      page.selectScope({ currentTarget: { dataset: { id: 1, value: scope } } })
      assert.equal(page.data.cards[0].scope, scope)
      prices.push(page.data.cards[0].price)
      const fixture = routeHarness('nanhai', 3, Number(page.data.totalText))
      Object.assign(fixture.user, page.data.user)
      Object.assign(fixture.body, { urgency: 'today', noUpstairs: true })
      Object.assign(fixture.body.items[0], { scope, size })
      const { order } = await fixture.order()
      assert.equal(order.items[0].unitPrice, prices.at(-1))
      assert.equal(order.pickupScope, 'campus')
      if (scope === north) {
        assert.equal(order.items[0].scopeLabel, '校内 北门')
        assert.equal(JSON.parse(fixture.rows[0].item_details_json)[0].scope, north)
      }
    }
    assert.deepEqual(prices, Array(3).fill(settingsFor('nanhai')[`item_${size}_campus_price`]))
  }
  for (const [other, group, scopes, total] of [['campus_7', 'campus', ['campus'], 2], ['off_campus', 'mixed', ['campus', 'off_campus'], 3]]) {
    const fixture = routeHarness('nanhai', 3, total)
    fixture.user.building = '7'
    Object.assign(fixture.body, { urgency: 'today', noUpstairs: true })
    fixture.body.items[0].scope = north
    const second = { id: 'b'.repeat(16) }
    fixture.uploads.push(second)
    fixture.body.items.push({ scope: other, size: 'small', uploadId: second.id })
    const { order } = await fixture.order()
    assert.equal(order.pickupScope, group)
    assert.deepEqual(Array.from(order.pickupScopes), scopes)
    assert.equal(filterOrders([order], { scope: 'campus' }).length, 1)
    assert.equal(filterOrders([order], { scope: 'off_campus' }).length, group === 'mixed' ? 1 : 0)
  }
  for (const campus of ['shipai', 'gqg']) {
    assert(!clientCampus(campus).scopeStations?.some(station => station.value === north))
    const fixture = routeHarness(campus, 3, 0)
    fixture.body.items[0].scope = north
    await assert.rejects(fixture.order, { status: 400, code: 'INVALID_INPUT' })
    assert.equal(fixture.rows.length, 0)
  }
}

async function testDeliveryOptions() {
  const { buildFilterGroups, filterOrders } = require('../utils/order-filters')
  for (const campus of ['nanhai', 'shipai', 'gqg']) {
    assert.deepEqual(buildFilterGroups(campus).find(group => group.key === 'urgency').options.map(option => option.value), ['urgent', 'soon', 'today'])
    const cutoffUtcHour = campus === 'shipai' ? 11 : 12
    const atCutoff = '2026-10-20T' + cutoffUtcHour + ':00:00Z'
    const beforeCutoff = new Date(Date.parse(atCutoff) - 1000).toISOString()
    for (const now of ['2026-10-20T00:00:00Z', beforeCutoff]) {
      for (const [urgency, hours, fee] of [['today', 0, 0], ['soon', 4, 2], ['urgent', 1, 4]]) {
        const fixture = routeHarness(campus, 3, 0, null, now)
        if (campus === 'shipai') fixture.settings.close_time = '22:30:00'
        fixture.body.urgency = urgency
        const expected = calculateItemizedPrice(fixture.body.items, urgency, false, { ...fixture.settings, item_pricing_version: 3 }, fixture.user, getCampusConfig(campus).building9Fee)
        fixture.body.quotedTotal = expected.total
        const result = await fixture.order()
        const row = fixture.rows[0]
        assert.equal(row.urgency_fee, fee)
        const deadline = hours ? new Date(Date.parse(now) + hours * 3600000).toISOString().slice(0, 19).replace('T', ' ') : (campus === 'shipai' ? '2026-10-20 14:30:00' : '2026-10-20 15:00:00')
        assert.equal(row.deadline_at, deadline, 'Deadline starts at order creation and is not reset by acceptance or payment')
        assert.equal(result.order.deadlineAt, Date.parse(deadline.replace(' ', 'T') + 'Z'))
        assert.equal(result.order.urgencyText, urgency === 'soon' ? '稍急' : urgency === 'urgent' ? '很急' : '今天')
        assert.equal(result.order.deliveryDeadline, hours ? `下单后 ${hours} 小时` : `今天 ${fixture.settings.close_time.slice(0, 5)}`)
        if (urgency === 'urgent') assert.equal(result.order.deadline, '下单后 1 小时', 'Old clients must not imply the clock starts on acceptance')
        const settings = await fixture.readSettings()
        assert.equal(settings.data.itemPricing.soonFee, 2)
        assert.equal(settings.data.expressDeliveryCloseTime, fixture.settings.close_time.slice(0, 5))
      }
    }
    for (const urgency of ['today', 'soon', 'urgent']) {
      const closed = routeHarness(campus, 3, 0, null, atCutoff)
      closed.body.urgency = urgency
      closed.body.campus = campus === 'shipai' ? 'nanhai' : 'shipai'
      await assert.rejects(closed.order, error => error.code === 'ORDER_WINDOW_CLOSED' && error.message.includes(campus === 'shipai' ? '19:00' : '20:00'))
      assert.equal(closed.rows.length, 0)
    }
  }
  for (const version of [1, 2]) {
    const old = routeHarness('nanhai', version, 0)
    old.body.urgency = 'soon'
    await assert.rejects(old.order, error => error.code === 'INVALID_URGENCY')
    assert.equal(old.rows.length, 0)
  }
  const legacy = routeHarness('nanhai', 3, 0)
  delete legacy.body.items
  Object.assign(legacy.body, { urgency: 'soon', scope: 'campus', pieces: 1, uploadIds: ['a'.repeat(16)] })
  await assert.rejects(legacy.order, error => error.code === 'INVALID_URGENCY')
  assert.throws(() => calculateItemizedPrice([{ scope: 'campus', size: 'small' }], 'soon', true, baseSettings), /INVALID_URGENCY/)
  const client = loadPage()
  client.page.data.cards = [{ scope: 'campus', size: 'medium', image: 'local' }]
  client.page.selectUrgency({ currentTarget: { dataset: { value: 'soon' } } })
  assert.equal(client.page.data.urgency, 'soon')
  assert.equal(client.page.data.urgencyFeeText, '2.00')
  assert.equal(client.page.data.discountText, '0.50', 'Slightly urgent service fee participates in bundle threshold')
  assert.equal(client.page.data.totalText, '4.50')
  const { getDeadline } = require('../utils/time')
  client.page.selectUrgency({ currentTarget: { dataset: { value: 'today' } } })
  client.page.submit()
  assert.match(client.modal.content, /具体时间见订单/)
  client.page.setData({ todayDeadlineText: getDeadline('today', { expressDeliveryCloseTime: '22:30' }).text })
  client.page.submit()
  assert.match(client.modal.content, /今天 22:30 前/)
  assert.doesNotMatch(client.modal.content, /23:00/)
  assert.deepEqual(filterOrders([{ id: 1, urgency: 'soon' }, { id: 2, urgency: 'urgent' }], { urgency: 'soon' }).map(order => order.id), [1])
  const beforeSchema = fs.readFileSync(path.join(root, 'server/sql/schema.sql'), 'utf8')
  assert(beforeSchema.includes("urgency ENUM('urgent','today','tomorrow','soon') NOT NULL"))
}

async function main() {
  const cases = testParity()
  testGqgAlignedPricing()
  testBoundariesAndCoupons()
  await testRoutes()
  await testNanhaiNorthGate()
  await testDeliveryOptions()
  console.log(`Itemized bundle checks passed: ${cases} frontend/backend cases, three delivery options, creation-based deadlines, fee thresholds, coupons, V2 compatibility, V3 snapshots, quote validation, and Nanhai North Gate.`)
}
main().catch(error => { console.error(error); process.exitCode = 1 })
