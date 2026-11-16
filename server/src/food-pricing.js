/**
 * 外卖代取（food）计价。
 *
 * 独立于 item-pricing.js：food 无数量/尺寸/大单/加急/满减，只有「取餐点基础费 + 9栋附加费」。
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
  const buildingFeeCents = isFoodBuilding9(building) ? moneyToCents(FOOD_BUILDING_9_FEE) : 0
  const totalCents = baseFeeCents + buildingFeeCents
  const commissionRate = Number(settings && settings.commission_rate) || 0
  return {
    pricingVersion: 1, // food 配置版本；后续调整取餐点/映射/价格时递增，历史单按快照不重算
    pickupPoint: pickupPoint.value,
    baseFee: centsToMoney(baseFeeCents),
    buildingFee: centsToMoney(buildingFeeCents),
    total: centsToMoney(totalCents),
    commissionRate
  }
}

module.exports = { calculateFoodPrice }
