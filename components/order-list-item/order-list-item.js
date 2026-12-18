const useThreeStepDelivery = require('../../config/index').wechatDirectPay === true
const { formatDeliveryDeadline } = require('../../utils/time')
const SIZE_LABEL = { small: '小件', medium: '中件', large: '大件' }
const SIZE_ORDER = ['small', 'medium', 'large']

// 把订单每件快递的尺寸聚合成「小件×2 · 中件×1 · 大件×1」；无尺寸明细（老单）回退成「N件快递」
function summarizeSize(order) {
  const items = (order && order.items) || []
  if (!items.length) return (order && order.pieces) ? `${order.pieces}件快递` : ''
  const counts = { small: 0, medium: 0, large: 0 }
  let valid = 0
  items.forEach(item => {
    if (item && SIZE_LABEL[item.size]) { counts[item.size]++; valid++ }
  })
  if (!valid) return (order && order.pieces) ? `${order.pieces}件快递` : ''
  const parts = []
  SIZE_ORDER.forEach(size => { if (counts[size]) parts.push(`${SIZE_LABEL[size]}×${counts[size]}`) })
  return parts.join(' · ')
}

/* 订单状态 → 视觉分组，只决定卡片状态标签的配色，不参与任何业务判断。
   进行中(running) 橙 / 已完成(done) 绿 / 待支付(pending) 紫 / 已取消(off) 灰 / 客服处理中(alert) 红 */
const STATUS_TYPE = {
  unpaid: 'pending',
  waiting: 'running', accepted: 'running', picked: 'running', delivering: 'running', delivered: 'running',
  completed: 'done',
  cancelled: 'off',
  disputed: 'alert'
}
function statusType(order) {
  return STATUS_TYPE[(order && order.status) || ''] || 'running'
}

// 外卖单卡片文案：标签取餐点名（您宿舍楼下），明细取实际取餐位置并带楼栋上下文（教师公寓A/B座）。
function foodPickupTag(order) {
  const food = (order && order.food) || {}
  return food.pickupPointLabel || ''
}

function foodMeta(order) {
  const food = (order && order.food) || {}
  let pickup = food.pickupLocation || food.pickupPointLabel || ''
  if (pickup === '您宿舍楼下' && order && order.building) pickup = `${pickup}（${order.building}）`
  const parts = [`取餐 ${pickup || '—'}`]
  if (food.merchantName) parts.push(food.merchantName)
  return parts.join(' · ')
}

Component({
  properties: {
    order: { type: Object, value: {} },
    variant: { type: String, value: 'user' },
    taskCount: { type: Number, value: 0 },
    maxTaskCount: { type: Number, value: 3 }
  },
  data: {
    sizeSummary: '',
    statusType: 'running',
    isFood: false,
    useThreeStepDelivery,
    foodPickupTag: '',
    foodMeta: '',
    deliveryDeadlineText: ''
  },
  observers: {
    order(order) {
      const isFood = Boolean(order && order.orderType === 'food')
      this.setData({
        sizeSummary: summarizeSize(order),
        statusType: statusType(order),
        isFood,
        foodPickupTag: isFood ? foodPickupTag(order) : '',
        foodMeta: isFood ? foodMeta(order) : '',
        deliveryDeadlineText: formatDeliveryDeadline(order)
      })
    }
  },
  methods: {
    handleOpen() { this.triggerEvent('open', { id: this.data.order.id }) },
    handleGrab() { this.triggerEvent('grab', { id: this.data.order.id }) }
  }
})
