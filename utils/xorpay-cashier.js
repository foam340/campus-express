function visible(page) {
  return !page.__pageUnloaded
}

function offerCashier(page, params, orderId, onExit) {
  if (!params || !params.cashier) return false
  if (!visible(page) || page.cashierPrompt || page.cashierAttempt) return true
  const { appId, path, extraData } = params.cashier
  const expiresAt = Number(params.expiresAt)
  const exit = () => { if (visible(page) && onExit) onExit() }
  const error = title => { if (visible(page)) wx.showToast({ title, icon: 'none' }); exit() }
  if (params.order_id !== orderId || !/^wx[a-z0-9]{16}$/i.test(appId) || !/^pages\/[\w/-]+$/.test(path) ||
      !extraData || extraData.order_id !== orderId || !/^\d+\.\d{2}$/.test(extraData.price) ||
      typeof wx.navigateToMiniProgram !== 'function') {
    error('当前无法打开收银台')
    return true
  }
  page.cashierPrompt = true
  wx.showModal({
    title: '微信支付', content: `应付 ¥${extraData.price}，是否前往收银台？`, confirmText: '去支付',
    success(result) {
      page.cashierPrompt = false
      if (!visible(page)) return
      if (!result.confirm) { exit(); return }
      if (!(expiresAt > Date.now())) { error('支付已过期，请刷新订单'); return }
      // 在用户按下确认时同步发起跳转。保存订单号供页面重新显示时查单。
      const attempt = { orderId }
      page.cashierAttempt = attempt
      wx.navigateToMiniProgram({
        appId, path, extraData, envVersion: 'release',
        fail() {
          if (page.cashierAttempt === attempt) {
            page.cashierAttempt = null
            error('未打开收银台，可在订单详情重试')
          }
        }
      })
    },
    fail() { page.cashierPrompt = false; error('未打开支付确认') }
  })
  return true
}

function offerWechatPayment(page, params, orderId, { refresh, confirm, onSettled, onPending }) {
  if (!params || (!params.jsapi && !params.paymentConfirmed)) return false
  if (!visible(page) || page.cashierAttempt) return true
  if (params.order_id !== orderId) throw new Error('支付订单不匹配')
  const attempt = { orderId, confirm }
  if (params.paymentConfirmed) {
    page.cashierAttempt = attempt
    resumeCashier(page, refresh, onSettled, onPending)
    return true
  }
  const { timeStamp, nonceStr, package: packageValue, signType, paySign } = params.jsapi
  if (typeof wx.requestPayment !== 'function' || !/^\d{10}$/.test(timeStamp || '') || !nonceStr ||
      !/^prepay_id=[\w-]+$/.test(packageValue || '') || signType !== 'RSA' || !paySign || !(Number(params.expiresAt) > Date.now())) {
    throw new Error('微信支付参数无效')
  }
  page.cashierAttempt = attempt
  attempt.opening = true
  try {
    wx.requestPayment({ timeStamp, nonceStr, package: packageValue, signType, paySign,
      // A client success callback is not proof of payment. Check signed server state.
      complete() {
        attempt.opening = false
        if (page.cashierAttempt === attempt && visible(page)) resumeCashier(page, refresh, onSettled, onPending)
      }
    })
  } catch (error) { page.cashierAttempt = null; throw error }
  return true
}

function resumeCashier(page, getOrder, onSettled, onPending) {
  const attempt = page.cashierAttempt
  if (!attempt || attempt.opening || !visible(page)) return
  // 每次回到页面重新启动有限查单；旧请求晚到不能覆盖新结果。
  const token = {}
  attempt.token = token
  let remaining = 6
  const current = () => visible(page) && page.cashierAttempt === attempt && attempt.token === token
  function retry() {
    if (!current()) return
    if (--remaining > 0) page.$setTimeout(check, 2000)
    else {
      page.cashierAttempt = null
      wx.showToast({ title: '暂未确认支付，请查看订单', icon: 'none' })
      if (onPending) onPending(attempt.orderId)
    }
  }
  function check() {
    if (!current()) return
    Promise.resolve().then(() => getOrder(attempt.orderId)).then(result => {
      if (!current()) return
      const order = result && result.order
      // 跳转回传数据不参加判断，确认到账以服务端记录为准。
      if (order && order.id === attempt.orderId && (order.status === 'cancelled' ||
          (order.status && order.status !== 'unpaid' && Number(order.paidAmount) > 0))) {
        page.cashierAttempt = null
        onSettled(order)
      } else if (attempt.confirm && !attempt.checkedProvider) {
        attempt.checkedProvider = true
        Promise.resolve().then(() => attempt.confirm(attempt.orderId)).then(result => {
          if (result && result.paid && current()) check()
          else retry()
        }, retry)
      } else retry()
    }, retry)
  }
  check()
}

function suspendCashier(page) {
  if (page.cashierAttempt) page.cashierAttempt.token = null
}

module.exports = { offerCashier, offerWechatPayment, resumeCashier, suspendCashier }
