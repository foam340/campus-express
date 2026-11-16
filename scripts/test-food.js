const assert = require('assert')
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

function testFoodConfig() {
  // 5 个取餐点及基础费（方案书 §3.1）
  assert.strictEqual(FOOD_PICKUP_POINTS.length, 5)
  const byValue = Object.fromEntries(FOOD_PICKUP_POINTS.map(p => [p.value, p]))
  assert.strictEqual(byValue.north_gate.fee, 1)
  assert.strictEqual(byValue.southeast_gate.fee, 1)
  assert.strictEqual(byValue.sunshine.fee, 1.5)
  assert.strictEqual(byValue.commercial_street.fee, 0.5)
  assert.strictEqual(byValue.dorm_downstairs.fee, 0.5)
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
  const settings = { commission_rate: 10 }
  // 商业街 0.5，非9栋：无附加费
  let r = calculateFoodPrice(getFoodPickupPoint('commercial_street'), '7', settings)
  assert.strictEqual(r.baseFee, 0.5)
  assert.strictEqual(r.buildingFee, 0)
  assert.strictEqual(r.total, 0.5)
  assert.strictEqual(r.commissionRate, 10)
  // 商业街 0.5 + 9栋 0.5 = 1
  r = calculateFoodPrice(getFoodPickupPoint('commercial_street'), '9', settings)
  assert.strictEqual(r.baseFee, 0.5)
  assert.strictEqual(r.buildingFee, 0.5)
  assert.strictEqual(r.total, 1)
  // 阳光（校外）1.5 + 9栋 0.5 = 2
  r = calculateFoodPrice(getFoodPickupPoint('sunshine'), '9', settings)
  assert.strictEqual(r.total, 2)
  // 北门 1 + 非9栋 = 1
  r = calculateFoodPrice(getFoodPickupPoint('north_gate'), '7', settings)
  assert.strictEqual(r.total, 1)
  // 缺取餐点抛错
  assert.throws(() => calculateFoodPrice(null, '7', settings), /FOOD_PICKUP_POINT_REQUIRED/)
  // 抽成不参与 total（骑手收入另行按 total×(1-rate) 计算）
  r = calculateFoodPrice(getFoodPickupPoint('commercial_street'), '9', { commission_rate: 0 })
  assert.strictEqual(r.total, 1)
  assert.strictEqual(r.commissionRate, 0)
}

testFoodConfig()
testFoodPricing()
console.log('Food checks passed: pickup points, dorm mapping, building normalization, food pricing and commission.')
