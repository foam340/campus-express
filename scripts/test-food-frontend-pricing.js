const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.resolve(process.argv[2] || path.join(__dirname, '..'))
const food = require(path.join(root, 'config/food.js'))
const pageSource = fs.readFileSync(path.join(root, 'packages/order/food-create/food-create.js'), 'utf8')

function testRiderHallConfirmation() {
  let definition, modal
  const account = { id: 1, campus: 'nanhai', riderApproved: true }
  const { formatDeliveryDeadline } = require(path.join(root, 'utils/time'))
  const now = Date.parse('2026-12-14T12:25:00+08:00')
  const dependencies = {
    '../../../utils/page': value => { definition = value },
    '../../../utils/store': { getUser: () => account },
    '../../../utils/system': { getListViewport: () => ({}), rpxToPx: value => value },
    '../../../utils/time': { formatDeliveryDeadline: order => formatDeliveryDeadline(order, now) },
    '../../../utils/permissions': { canGrabOrder: () => true },
    '../../../utils/rider-level': { getRiderProgress: () => ({ maxActiveOrders: 3 }) },
    '../../../utils/order-api': { acceptOrder() { assert.fail('Opening or dismissing the modal must not accept the order') } }
  }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/rider/hall/hall.js'), 'utf8'), {
    require: id => dependencies[id] || {},
    wx: { showModal: value => { modal = value } }
  })
  const page = { ...definition, hallContext: JSON.stringify([account.id, account.campus]) }
  const order = { id: 'fixture', status: 'waiting', building: '9栋', price: 3.5, deadlineAt: Date.parse('2026-12-14T12:30:00+08:00') }
  for (const [orderType, noUpstairs, destination] of [
    ['food', true, '送至9栋（宿舍楼下）'],
    ['food', false, '送至9栋（宿舍门口）'],
    ['food', undefined, '送至9栋（宿舍门口）'],
    ['express', true, '送至9栋']
  ]) {
    page.allOrders = [{ ...order, orderType, noUpstairs, food: { pickupLocation: '北门' }, pieces: 1 }]
    modal = null
    page.grab({ detail: { id: order.id } })
    assert.equal(modal.title, '确认抢单？')
    assert(modal.content.split('\n').includes(destination), modal.content)
    if (orderType === 'food') assert.match(modal.content, /取餐：北门/)
    assert.match(modal.content, /12:30 前送达\n本单收入 ¥3\.50/)
    modal.success({ confirm: false })
  }
}

function testOrderCardDeadline() {
  let definition
  const now = Date.parse('2026-12-14T12:25:00+08:00')
  const deadlineAt = Date.parse('2026-12-13T23:00:00+08:00')
  const { formatDeliveryDeadline } = require(path.join(root, 'utils/time'))
  vm.runInNewContext(fs.readFileSync(path.join(root, 'components/order-list-item/order-list-item.js'), 'utf8'), {
    Component: value => { definition = value },
    require: id => id === '../../utils/time' ? { formatDeliveryDeadline: order => formatDeliveryDeadline(order, now) } : {}
  })
  for (const orderType of ['express', 'food']) {
    const card = { setData(data) { this.data = data } }
    definition.observers.order.call(card, { orderType, deadlineAt, deliveryDeadline: '今天 23:00' })
    assert.equal(card.data.deliveryDeadlineText, '12月13日 23:00 前送达')
  }
}

async function run() {
  const routes = {
    // Ordinary building downstairs/door, then building 9 downstairs/door.
    north_gate: ['3.00', '3.50', '3.50', '4.00'],
    southeast_gate: ['3.00', '3.50', '3.50', '4.00'],
    sunshine: ['5.50', '6.00', '6.00', '6.50'],
    commercial_street: ['2.50', '3.00', '3.00', '3.50'],
    zijinghu_market: ['3.50', '4.00', '4.00', '4.50'],
    dorm_downstairs: [null, '1.00', null, '1.00']
  }
  for (const [index, building] of ['7栋', '9栋'].entries()) {
    let definition, submitted, modal, picker, preview, openedOrder, toast, paymentCalls = 0
    const orders = []
    const dependencies = {
      '../../../utils/page': value => { definition = value },
      '../../../utils/store': {
        getUser: () => ({ campus: 'nanhai', building, room: '101' }),
        getOrders: () => orders, saveOrders() {}
      },
      '../../../utils/order-api': {
        listCoupons: async () => [], UPLOAD_SCOPES: { pickup: 'pickup' }, openUploadSession: () => ({}),
        createFoodOrder: async payload => { submitted = payload; return { id: 'fixture', status: 'waiting', originalPrice: 0, discountAmount: 0 } }
      },
      '../../../utils/xorpay-cashier': {}, '../../../utils/content-security': {
        checkImages: async paths => ({ passed: paths.filter(path => path !== 'blocked-image') })
      }, '../../../config/constants': {},
      '../../../config/food': food
    }
    vm.runInNewContext(pageSource, {
      require(id) { assert(Object.hasOwn(dependencies, id), id); return dependencies[id] },
      wx: { showToast: value => { toast = value }, showModal: value => { modal = value }, chooseMedia: options => { picker = options }, previewImage: options => { preview = options } }
    })
    const page = { ...definition, data: { ...definition.data }, setData(patch) { Object.assign(this.data, patch) }, openOrderDetail(id) { openedOrder = id }, requestPaymentSign() { paymentCalls++ } }
    page.onLoad()
    await page.couponRefreshTask
    assert.equal(page.data.pickupPoints.length, 6)
    assert.equal(page.data.pickupPoints.find(point => point.value === 'zijinghu_market').label, '紫荆湖市集')
    const eventAt = position => ({ currentTarget: { dataset: { index: position } } })
    const selectFiles = (...paths) => picker.success({ tempFiles: paths.map(tempFilePath => ({ tempFilePath })) })
    const plain = value => JSON.parse(JSON.stringify(value))
    page.choosePickupImage()
    assert.equal(picker.count, 3)
    await selectFiles('first-image', 'blocked-image', 'second-image')
    assert.deepEqual(plain(page.data.pickupImages), ['first-image', 'second-image'])
    page.choosePickupImage()
    assert.equal(picker.count, 1)
    await selectFiles('second-image', 'third-image', 'extra-image')
    assert.deepEqual(plain(page.data.pickupImages), ['first-image', 'second-image', 'third-image'])
    picker = null
    page.choosePickupImage()
    assert.equal(picker, null, 'Picker cannot exceed the per-order image cap')
    page.previewPickupImage(eventAt(2))
    assert.equal(preview.current, 'third-image')
    assert.equal(preview.urls.length, 3)
    page.clearPickupImage(eventAt(1))
    assert.deepEqual(plain(page.data.pickupImages), ['first-image', 'third-image'])
    assert.equal(page.data.noUpstairs, false)
    assert.equal(page.data.totalText, '0.00', 'No fee before choosing a pickup point')
    assert.equal(page.data.doorFeeVisible, false)
    assert.equal(page.data.doorOptionFeeText, '1.00')
    const deliveryEvent = mode => ({ currentTarget: { dataset: { mode } } })
    const selectPoint = value => page.selectPickup({ currentTarget: { dataset: { value } } })
    for (const [point, totals] of Object.entries(routes)) {
      assert.equal(page.data.pickupPoints.find(item => item.value === point).feeText, totals[0] ?? '0.00')
      selectPoint(point)
      for (const [offset, mode] of ['downstairs', 'door'].entries()) {
        page.selectDeliveryMode(deliveryEvent(mode))
        const expected = totals[index * 2 + offset]
        if (expected === null) {
          assert.equal(page.data.noUpstairs, false)
          assert.match(toast.title, /仅支持送到宿舍门口/)
        }
        assert.equal(page.data.totalText, expected ?? '1.00', building + ' ' + point + ' ' + mode)
        assert.equal(page.data.buildingFeeVisible, index === 1 && point !== 'dorm_downstairs')
        assert.equal(page.data.doorFeeVisible, expected === null || mode === 'door')
        assert.equal(page.data.doorOptionFeeText, point === 'dorm_downstairs' ? '1.00' : index === 1 ? '0.50' : '0.50')
      }
    }
    page.setData({ user: { campus: 'nanhai', building, room: '401' } })
    page.recompute()
    selectPoint('north_gate')
    page.selectDeliveryMode(deliveryEvent('door'))
    assert.equal(page.data.doorOptionFeeText, index === 1 ? '0.50' : '1.00')
    assert.equal(page.data.totalText, index === 1 ? '4.00' : '4.00')
    selectPoint('dorm_downstairs')
    assert.equal(page.data.doorOptionFeeText, '1.00')
    assert.equal(page.data.totalText, '1.00')
    assert.match(page.data.pickupLocation, /./)
    selectPoint('dorm_downstairs')
    assert.deepEqual(JSON.parse(JSON.stringify(page.data.pickupLocationOptions.map(item => item.label))), index === 1 ? ['9栋楼下停车场'] : ['8栋侧门', `${building}楼下`])
    assert.equal(page.data.pickupLocation, index === 1 ? '9栋楼下停车场' : '8栋侧门')
    if (index === 0) {
      page.selectPickupLocation({ currentTarget: { dataset: { value: `${building}楼下` } } })
      assert.equal(page.data.pickupLocation, '7栋楼下')
      page.selectPickupLocation({ currentTarget: { dataset: { value: '8栋侧门' } } })
      assert.equal(page.data.pickupLocation, '8栋侧门')
    }
    page.setData({ coupons: [{ id: 'minimum', status: 'available', amount: 0.25, minSpend: 0.5 }] })
    page.recompute()
    assert.equal(page.data.selectedCouponId, 'minimum', 'Door fee counts toward coupon minimum')
    assert.equal(page.data.totalText, '0.75')
    page.submit()
    assert.match(modal.content, /401（宿舍门口）/)
    assert.match(modal.content, /¥0\.75/)
    page.setData({ noUpstairs: true })
    page.recompute()
    assert.equal(page.data.canSubmit, false, 'Block a stale invalid selection even with proofs')
    modal = undefined
    page.submit()
    await page.createOrder()
    assert.equal(modal, undefined)
    assert.equal(submitted, undefined)
    selectPoint('north_gate')
    page.selectDeliveryMode(deliveryEvent('downstairs'))
    selectPoint('dorm_downstairs')
    assert.equal(page.data.noUpstairs, false, 'Changing pickup switches back to door delivery')
    assert.match(toast.title, /仅支持送到宿舍门口/)
    selectPoint('north_gate')
    page.selectDeliveryMode(deliveryEvent('downstairs'))
    page.setData({ coupons: [{ id: 'full', status: 'available', amount: 5, minSpend: 0 }] })
    page.recompute()
    assert.equal(page.data.canSubmit, true)
    page.submit()
    assert.match(modal.content, new RegExp('送达：' + building + '楼下'))
    assert.doesNotMatch(modal.content, /101/)
    assert.match(modal.content, /¥0\.00/)
    modal.success({ confirm: true })
    await Promise.resolve()
    assert.equal(submitted.quotedTotal, '0.00')
    assert.equal(submitted.noUpstairs, true)
    assert.equal(submitted.couponId, 'full')
    assert.equal(openedOrder, 'fixture')
    assert.equal(paymentCalls, 0)
    assert.deepEqual(plain(submitted.pickupImages), ['first-image', 'third-image'])
  }
  testRiderHallConfirmation()
  testOrderCardDeadline()
  console.log('Food frontend checks passed: pricing, same-downstairs rejection, image selection, fully discounted submission, and rider hall/card delivery wording.')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
