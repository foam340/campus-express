const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/

function beijingDate(timestamp) {
  return new Date(timestamp + BEIJING_OFFSET_MS)
}

function beijingDay(date) {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

function formatBeijingDeadline(timestamp, now = Date.now()) {
  const ms = Number(timestamp)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const deadline = beijingDate(ms)
  if (Number.isNaN(deadline.getTime())) return ''
  const pad = n => String(n).padStart(2, '0')
  const clock = `${pad(deadline.getUTCHours())}:${pad(deadline.getUTCMinutes())}`
  const today = beijingDate(Number(now))
  if (beijingDay(deadline) === beijingDay(today)) return clock
  const year = deadline.getUTCFullYear() === today.getUTCFullYear() ? '' : `${deadline.getUTCFullYear()}年`
  return `${year}${deadline.getUTCMonth() + 1}月${deadline.getUTCDate()}日 ${clock}`
}

function formatDeliveryDeadline(order, now = Date.now()) {
  if (!order) return ''
  const deadline = formatBeijingDeadline(order.deadlineAt, now)
  if (deadline) return `${deadline} 前送达`
  // 旧记录缺少时间戳时可提示计时规则，但不虚构截止时间或沿用「今天／明天」。
  if (order.orderType === 'food') return '下单后 30 分钟内送达（具体时间未记录）'
  if (order.urgency === 'urgent') return '下单后 1 小时内送达（具体时间未记录）'
  if (order.urgency === 'soon') return '下单后 4 小时内送达（具体时间未记录）'
  return '未记录具体送达时间'
}

function getExpressDeliveryCloseTime(settings) {
  const time = settings && settings.expressDeliveryCloseTime
  return TIME_PATTERN.test(time || '') ? time : ''
}

function getAvailability(settings, now = new Date()) {
  const safeSettings = settings && typeof settings === 'object' ? settings : {}
  const safeNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()
  const local = beijingDate(safeNow.getTime())
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes()
  const openTime = TIME_PATTERN.test(safeSettings.openTime || '') ? safeSettings.openTime : '07:30'
  const [openHour, openMinute] = openTime.split(':').map(Number)
  const opens = openHour * 60 + openMinute
  const cutoffHour = Number(safeSettings.cutoffHour) || 20
  const cut = cutoffHour * 60
  const withinWindow = minutes >= opens && minutes < cut
  return {
    urgent: withinWindow,
    today: withinWindow,
    reason: minutes >= cut ? `${cutoffHour}:00后今日已停止接单` : minutes < opens ? `每日 ${openTime} 开始接单` : ''
  }
}

function getDeadline(type, settings, now = new Date()) {
  const timestamp = now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now()
  const hours = type === 'urgent' ? 1 : type === 'soon' ? 4 : 0
  if (hours) return { text: `下单后 ${hours} 小时内`, timestamp: timestamp + hours * 60 * 60 * 1000 }
  const closeTime = getExpressDeliveryCloseTime(settings)
  if (!closeTime) return { text: '今天送达，具体时间见订单', timestamp: 0 }
  const [hour, minute] = closeTime.split(':').map(Number)
  return { text: `今天 ${closeTime} 前`, timestamp: beijingDay(beijingDate(timestamp)) + (hour * 60 + minute) * 60 * 1000 - BEIJING_OFFSET_MS }
}

module.exports = { formatBeijingDeadline, formatDeliveryDeadline, getExpressDeliveryCloseTime, getAvailability, getDeadline }
