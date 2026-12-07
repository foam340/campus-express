const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.resolve(process.argv[2] || path.join(__dirname, '..'))
const food = require(path.join(root, 'config/food.js'))
const pageSource = fs.readFileSync(path.join(root, 'packages/order/food-create/food-create.js'), 'utf8')

async function run() {
  const routes = {
    north_gate: ['2.00', '2.50'],
    southeast_gate: ['2.00', '2.50'],
    sunshine: ['3.00', '3.50'],
    commercial_street: ['1.00', '1.50'],
    dorm_downstairs: ['0.50', '0.50']
  }
  for (const [index, building] of ['7栋', '9栋'].entries()) {
    let definition, submitted, modal
    const orders = []
    const dependencies = {
      '../../../utils/page': value => { definition = value },
      '../../../utils/store': {
        getUser: () => ({ campus: 'nanhai', building, room: '101' }),
        getOrders: () => orders, saveOrders() {}
      },
      '../../../utils/order-api': {
        listCoupons: async () => [], UPLOAD_SCOPES: { pickup: 'pickup' }, openUploadSession: () => ({}),
        createFoodOrder: async payload => { submitted = payload; return { id: 'fixture', status: 'waiting' } }
      },
      '../../../utils/xorpay-cashier': {}, '../../../utils/content-security': {}, '../../../config/constants': {},
      '../../../config/food': food
    }
    vm.runInNewContext(pageSource, {
      require(id) { assert(Object.hasOwn(dependencies, id), id); return dependencies[id] },
      wx: { showModal: value => { modal = value } }
    })
    const page = { ...definition, data: { ...definition.data }, setData(patch) { Object.assign(this.data, patch) }, openOrderDetail() {} }
    page.onLoad()
    await page.couponRefreshTask
    assert.equal(page.data.pickupPoints.length, 5)
    for (const [point, [base, ninthBuilding]] of Object.entries(routes)) {
      const expected = index === 0 ? base : ninthBuilding
      assert.equal(page.data.pickupPoints.find(item => item.value === point).feeText, base)
      page.setData({ pickupImage: 'fixture-image' })
      page.selectPickup({ currentTarget: { dataset: { value: point } } })
      assert.equal(page.data.totalText, expected, `${building} ${point}`)
      assert.equal(page.data.buildingFeeVisible, index === 1 && point !== 'dorm_downstairs')
    }
    page.submit()
    assert.match(modal.content, /¥0\.50/)
    modal.success({ confirm: true })
    assert.equal(submitted.quotedTotal, '0.50')
  }
  console.log('Food frontend pricing: immediate pickup fees, ten delivery totals, and submitted dorm quote passed.')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
