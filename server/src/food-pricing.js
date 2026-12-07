/**
 * 外卖代取（food）计价。
 *
 * 独立于 item-pricing.js：food 无数量/尺寸/大单/加急/满减，只有「取餐点基础费 + 9栋附加费（宿舍楼下取餐除外）」。
 * 金额统一「分算元存」，复用 item-pricing.js 的 moneyToCents/centsToMoney。
 */

const { FOOD_BUILDING_9_FEE, isFoodBuilding9 } = require('./food-config')
const { moneyToCents, centsToMoney } = require('./item-pricing')

/**
 * @param {object} pickupPoint food-config 里的取餐点对象 { value, label, area, fee }
 * @param {string} building 收货楼栋（归一化库存键，如 '7'）
 * @param {object} settings platform_settings 行（含 commission_rate）
 */
function calculateFoodPrice(pickupPoint, building, settings) {
  if (!pickupPoint) throw new Error('FOOD_PICKUP_POINT_REQUIRED')
  const baseFeeCents = moneyToCents(pickupPoint.fee)
  const buildingFeeCents = pickupPoint.value !== 'dorm_downstairs' && isFoodBuilding9(building) ? moneyToCents(FOOD_BUILDING_9_FEE) : 0
  const totalCents = baseFeeCents + buildingFeeCents
  const commissionRate = Number(settings && settings.commission_rate) || 0
  return {
    pricingVersion: 2, // 历史单继续按订单内的计价快照处理。
    pickupPoint: pickupPoint.value,
    baseFee: centsToMoney(baseFeeCents),
    buildingFee: centsToMoney(buildingFeeCents),
    total: centsToMoney(totalCents),
    commissionRate
  }
}

module.exports = { calculateFoodPrice }
