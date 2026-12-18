/**
 * 外卖代取（food）配置（server 侧，单一权威）。
 *
 * 首期仅华师南海试行；取餐点/价格/宿舍映射/营业时段/送达时限均为负责人已确认项
 * （方案书 §2/§3.1/§3.3/§4.2.1）。抽成复用 platform_settings.commission_rate（南海=10%）。
 *
 * 前端镜像：config/food.js（注意：前端用楼栋展示名，服务端用归一化库存键）。
 * 依赖方向：本模块不依赖任何业务模块；campus-config / business-rules / mini / rider-notify 均可依赖本模块。
 */

const FOOD_OPEN_TIME = '08:00'
const FOOD_CLOSE_TIME = '20:00'
const FOOD_DELIVERY_MINUTES = 30
const FOOD_MAX_PICKUP_IMAGES = 3
const FOOD_BUILDING_9_FEE = 0.5
const FOOD_LOW_FLOOR_DOOR_FEE = 0.5
const FOOD_HIGH_FLOOR_DOOR_FEE = 1
const FOOD_DORM_DOWNSTAIRS_DOOR_FEE = 1
// 抽成沿用南海快递 10%；实际以 platform_settings.commission_rate 为准，此处仅作兜底语义记录。
const FOOD_COMMISSION_RATE = 10

// 取餐点：value 稳定标识；area ∈ inside/outside/dorm；fee 为普通楼栋楼下送达的每单基础费（元）。
const FOOD_PICKUP_POINTS = Object.freeze([
  Object.freeze({ value: 'north_gate', label: '北门', area: 'inside', fee: 3 }),
  Object.freeze({ value: 'southeast_gate', label: '东南门', area: 'inside', fee: 3 }),
  Object.freeze({ value: 'sunshine', label: '阳光', area: 'outside', fee: 5.5 }),
  Object.freeze({ value: 'commercial_street', label: '商业街', area: 'inside', fee: 2.5 }),
  Object.freeze({ value: 'zijinghu_market', label: '紫荆湖市集', area: 'outside', fee: 3.5 }),
  Object.freeze({ value: 'dorm_downstairs', label: '您宿舍楼下', area: 'dorm', fee: 0 })
])

// 「您宿舍楼下」取餐选项：按收货楼栋（归一化库存键）映射到实际取餐位置（南海 12 项）。
// key 必须用归一化键（'25' 而非 '25号楼'、'9' 而非 '9栋'），与 users/orders.building 存储形态对齐。
const FOOD_DORM_PICKUP_MAP = Object.freeze({
  '1': '1栋正面侧边二层小平台',
  '2': '4栋侧门',
  '3': '4栋侧门',
  '4': '4栋侧门',
  '5': '4栋侧门',
  '6': '4栋侧门',
  '7': '8栋侧门',
  '8': '8栋侧门',
  '9': '9栋楼下停车场',
  '25': '8栋侧门',
  '教师公寓A座': '您宿舍楼下',
  '教师公寓B座': '您宿舍楼下'
})

/** 与 campus-config.js normalizeBuilding 相同的楼栋归一化（strip 栋/号楼/号栋后缀）。 */
function normalizedBuilding(value) {
  return String(value || '').trim().replace(/(?:号楼|号栋|栋)$/u, '')
}

function isFoodBuilding9(building) {
  return normalizedBuilding(building) === '9'
}

/** 「您宿舍楼下」按楼栋解析后的实际取餐位置；未命中返回空串。 */
function resolveFoodPickupLocation(building) {
  const key = normalizedBuilding(building)
  return FOOD_DORM_PICKUP_MAP[key] || ''
}

function foodRoomFloor(room) {
  const match = String(room || '').trim().match(/^([1-9])/)
  return match ? Number(match[1]) : 0
}

function getFoodDoorFee(pickupPoint, building, room) {
  if (pickupPoint === 'dorm_downstairs') return FOOD_DORM_DOWNSTAIRS_DOOR_FEE
  if (isFoodBuilding9(building)) return FOOD_LOW_FLOOR_DOOR_FEE
  return foodRoomFloor(room) >= 4 ? FOOD_HIGH_FLOOR_DOOR_FEE : FOOD_LOW_FLOOR_DOOR_FEE
}

function isSameBuildingPickupLocation(building, location) {
  const normalized = normalizedBuilding(building)
  return String(location || '').includes(`${normalized}栋`)
}

function getFoodPickupLocationOptions(building) {
  const defaultLocation = resolveFoodPickupLocation(building)
  if (!defaultLocation) return []
  if (isSameBuildingPickupLocation(building, defaultLocation)) return [defaultLocation]
  return [defaultLocation, `${formatFoodBuilding(building)}楼下`]
}

function formatFoodBuilding(building) {
  const normalized = normalizedBuilding(building)
  return normalized === '25' ? '25号楼' : `${normalized}栋`
}

function isFoodCampus(campus) {
  return String(campus || '').trim() === 'nanhai'
}

function getFoodPickupPoint(value) {
  return FOOD_PICKUP_POINTS.find(item => item.value === value) || null
}

module.exports = {
  FOOD_OPEN_TIME,
  FOOD_CLOSE_TIME,
  FOOD_DELIVERY_MINUTES,
  FOOD_MAX_PICKUP_IMAGES,
  FOOD_BUILDING_9_FEE,
  FOOD_LOW_FLOOR_DOOR_FEE,
  FOOD_HIGH_FLOOR_DOOR_FEE,
  FOOD_DORM_DOWNSTAIRS_DOOR_FEE,
  FOOD_COMMISSION_RATE,
  FOOD_PICKUP_POINTS,
  FOOD_DORM_PICKUP_MAP,
  normalizedBuilding,
  isFoodBuilding9,
  resolveFoodPickupLocation,
  foodRoomFloor,
  getFoodDoorFee,
  isSameBuildingPickupLocation,
  getFoodPickupLocationOptions,
  isFoodCampus,
  getFoodPickupPoint
}
