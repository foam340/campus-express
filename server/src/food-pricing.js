/**
 * 外卖代取（food）计价。
 *
 * 独立于 item-pricing.js：food 无数量/尺寸/大单/加急/满减，由取餐点基础费、9栋附加费（楼下取餐除外）与送到门口费组成。
 * 金额统一「分算元存」，复用 item-pricing.js 的 moneyToCents/centsToMoney。
 */

const { FOOD_BUILDING_9_FEE, getFoodDoorFee, isFoodBuilding9 } = require('./food-config')
const { moneyToCents, centsToMoney } = require('./item-pricing')

const { HttpError } = require('./http')

/**
 * @param {object} pickupPoint food-config 里的取餐点对象 { value, label, area, fee }
 * @param {string} building 收货楼栋（归一化库存键，如 '7'）
 * @param {object} settings platform_settings 行（含 commission_rate）
 * @param {string} room 宿舍房间号，用于普通楼栋楼层费
 * @param {boolean} noUpstairs 是否送到楼下；未传时送到宿舍门口
 */
function calculateFoodPrice(pickupPoint, building, settings, room = '', noUpstairs = false) {
  if (!pickupPoint) throw new Error('FOOD_PICKUP_POINT_REQUIRED')
  if (pickupPoint.value === 'dorm_downstairs' && noUpstairs) {
    throw new HttpError(400, '宿舍楼下取餐仅支持送到宿舍门口', 'FOOD_SAME_DOWNSTAIRS')
  }
  const baseFeeCents = moneyToCents(pickupPoint.fee)
  const buildingFeeCents = pickupPoint.value !== 'dorm_downstairs' && isFoodBuilding9(building) ? moneyToCents(FOOD_BUILDING_9_FEE) : 0
  const doorFeeCents = noUpstairs ? 0 : moneyToCents(getFoodDoorFee(pickupPoint.value, building, room))
  const totalCents = baseFeeCents + buildingFeeCents + doorFeeCents
  const commissionRate = Number(settings && settings.commission_rate) || 0
  return {
    pricingVersion: 5, // 历史单继续按订单内的计价快照处理。
    pickupPoint: pickupPoint.value,
    baseFee: centsToMoney(baseFeeCents),
    buildingFee: centsToMoney(buildingFeeCents),
    doorFee: centsToMoney(doorFeeCents),
    total: centsToMoney(totalCents),
    commissionRate
  }
}

module.exports = { calculateFoodPrice }
