// 南海外卖代取前端报价；后端计价在前端提审后同步。
// 仅华师南海试行；已接后端（orderType=food 下单，服务端计价/校验为准，本文件仅用于前端展示与预填报价）。
// 取餐点、基础费、9栋附加费、营业时段、30分钟送达时限、12项宿舍楼下映射均为负责人已确认项
// （方案 §2 / §3.1 / §3.3 / §4.2.1）；满减不参与、抽成 10%、券按校区通用已确认。

const FOOD_OPEN_TIME = '08:00'
const FOOD_CLOSE_TIME = '20:00'
const FOOD_DELIVERY_MINUTES = 30
const FOOD_MAX_PICKUP_IMAGES = 3
const FOOD_BUILDING_9_FEE = 0.5
const FOOD_LOW_FLOOR_DOOR_FEE = 0.5
const FOOD_HIGH_FLOOR_DOOR_FEE = 1
const FOOD_DORM_DOWNSTAIRS_DOOR_FEE = 1

// 取餐点：value 为稳定标识；area inside/outside/dorm（dorm = 按收货楼栋映射）；fee 为取餐后送到普通楼栋楼下的每单基础费（元）。
const FOOD_PICKUP_POINTS = [
  { value: 'north_gate', label: '北门', area: 'inside', fee: 3 },
  { value: 'southeast_gate', label: '东南门', area: 'inside', fee: 3 },
  { value: 'sunshine', label: '阳光', area: 'outside', fee: 5.5 },
  { value: 'commercial_street', label: '商业街', area: 'inside', fee: 2.5 },
  { value: 'zijinghu_market', label: '紫荆湖市集', area: 'outside', fee: 3.5 },
  { value: 'dorm_downstairs', label: '您宿舍楼下', area: 'dorm', fee: 0 }
]

// 「您宿舍楼下」取餐选项：按用户收货楼栋映射到实际取餐位置（南海 12 项，方案 §4.2.1）。
// 教师公寓A/B座映射值保留「您宿舍楼下」，含义为该用户本单收货公寓楼下（用户侧显示此文案）。
const FOOD_DORM_PICKUP_MAP = {
  '1栋': '1栋正面侧边二层小平台',
  '2栋': '4栋侧门',
  '3栋': '4栋侧门',
  '4栋': '4栋侧门',
  '5栋': '4栋侧门',
  '6栋': '4栋侧门',
  '7栋': '8栋侧门',
  '8栋': '8栋侧门',
  '9栋': '9栋楼下停车场',
  '25号楼': '8栋侧门',
  '教师公寓A座': '您宿舍楼下',
  '教师公寓B座': '您宿舍楼下'
}

// 送达 9 栋每单加 0.5 元，宿舍楼下取餐除外。
function isFoodBuilding9(building) {
  return String(building || '').trim().replace(/栋$/, '') === '9'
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
  const normalized = String(building || '').trim().replace(/(?:号楼|号栋|栋)$/u, '')
  return String(location || '').includes(`${normalized}栋`)
}

// 「您宿舍楼下」按楼栋解析后的实际取餐位置；未命中映射返回空串。
function resolveFoodPickupLocation(building) {
  const key = String(building || '').trim()
  return FOOD_DORM_PICKUP_MAP[key] || ''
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
  FOOD_PICKUP_POINTS,
  FOOD_DORM_PICKUP_MAP,
  isFoodBuilding9,
  resolveFoodPickupLocation,
  foodRoomFloor,
  getFoodDoorFee,
  isSameBuildingPickupLocation
}
