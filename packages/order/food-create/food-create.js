// 外卖代取下单页。已接后端：上传取餐凭证 → POST /mini/orders（orderType=food）→ 支付/进详情。
// 前端按校区门控（仅华师南海）；服务端报价、取餐点/楼栋映射、营业时段校验在后端兜底。
const createPage = require('../../../utils/page')
const store = require('../../../utils/store')
const orderApi = require('../../../utils/order-api')
const { offerCashier, offerWechatPayment, resumeCashier, suspendCashier } = require('../../../utils/xorpay-cashier')
const { checkImages } = require('../../../utils/content-security')
const { ROUTES } = require('../../../config/constants')
const { FOOD_PICKUP_POINTS, FOOD_BUILDING_9_FEE, FOOD_DORM_DOWNSTAIRS_DOOR_FEE, FOOD_DELIVERY_MINUTES, FOOD_MAX_PICKUP_IMAGES, isFoodBuilding9, resolveFoodPickupLocation, getFoodDoorFee, isSameBuildingPickupLocation } = require('../../../config/food')

const SAME_DOWNSTAIRS_MESSAGE = '宿舍楼下取餐仅支持送到宿舍门口'

function isSameDownstairs(pickup, noUpstairs) {
  return pickup === 'dorm_downstairs' && noUpstairs
}

function money(value) {
  return (Math.max(0, Number(value) || 0)).toFixed(2)
}

function areaText(area) {
  if (area === 'outside') return '校外'
  if (area === 'dorm') return '按楼栋'
  return '校内'
}

function couponExpiry(item) {
  const expiresAt = Number(item && item.expiresAtMs) || 0
  return expiresAt > 0 ? expiresAt : Number.MAX_SAFE_INTEGER
}

function couponEffectiveDiscount(item, total) {
  return Math.min(Math.max(0, Number(total) || 0), Math.max(0, Number(item && item.amount) || 0))
}

function usableCoupon(item, total, now) {
  return Boolean(item && total > 0 && item.status === 'available' && couponExpiry(item) > now && Number(item.minSpend || 0) <= total)
}

function bestCoupon(coupons, total) {
  return coupons.filter(item => usableCoupon(item, total, Date.now())).sort((left, right) => {
    const discountDifference = couponEffectiveDiscount(right, total) - couponEffectiveDiscount(left, total)
    return discountDifference || couponExpiry(left) - couponExpiry(right)
  })[0] || null
}

createPage({
  data: {
    notAvailable: false,
    user: {},
    pickupPoints: [],
    pickup: '',
    pickupLocation: '',
    pickupLocationOptions: [],
    selectedPickupLocation: '',
    pickupImages: [],
    maxPickupImages: FOOD_MAX_PICKUP_IMAGES,
    pickupInfo: '',
    merchantName: '',
    noUpstairs: false,
    baseFeeText: '0.00',
    buildingFeeText: '0.00',
    buildingFeeVisible: false,
    doorOptionFeeText: money(FOOD_DORM_DOWNSTAIRS_DOOR_FEE),
    doorFeeVisible: false,
    totalText: '0.00',
    canSubmit: false,
    submitting: false,
    showPayQr: false,
    payQrImage: '',
    orderPayableText: '0.00',
    coupons: [],
    couponOptions: [],
    couponsLoaded: false,
    couponRowText: '正在加载',
    couponDiscountText: '0.00',
    couponDiscountVisible: false,
    selectedCouponId: '',
    selectedCouponName: '',
    showCouponSheet: false,
    scrollPct: 0,
    pageScrollRange: 0,
    deliveryText: `下单成功后 ${FOOD_DELIVERY_MINUTES} 分钟内送达。`
  },
  onLoad() {
    const user = store.getUser() || {}
    if (String(user.campus || '') !== 'nanhai') {
      this.setData({ notAvailable: true, user })
      return
    }
    const pickupPoints = FOOD_PICKUP_POINTS.map(item => ({
      value: item.value,
      label: item.label,
      area: item.area,
      areaText: areaText(item.area),
      outside: item.area === 'outside',
      fee: item.fee,
      feeText: money(item.fee)
    }))
    this.couponMode = 'auto'
    this.manualCouponId = ''
    this.setData({ user, pickupPoints })
    this.recompute()
    this.refreshCoupons(true)
  },
  onHide() { suspendCashier(this) },
  onUnload() { if (this.uploadForm) orderApi.closeUploadSession(this.uploadForm) },
  onShow() {
    if (!this.data.notAvailable) {
      this.setData({ user: store.getUser() || {} })
      this.recompute()
      this.refreshCoupons(false)
      this.resumePaymentCheck()
      resumeCashier(this, orderApi.getOrder, order => this.finishPayment(order), id => this.openOrderDetail(id))
    }
  },
  onReady() {
    this.measureScrollRange()
  },
  onPageScroll(event) {
    const range = Number(this.data.pageScrollRange) || 0
    const raw = range > 0 ? Number(event.scrollTop) / range : 0
    const pct = Math.round(Math.min(1, Math.max(0, raw)) * 100) / 100
    if (pct !== this.data.scrollPct) this.setData({ scrollPct: pct })
  },
  measureScrollRange() {
    try {
      const info = wx.getSystemInfoSync() || {}
      const windowHeight = Number(info.windowHeight) || 0
      if (!windowHeight) return
      wx.createSelectorQuery().in(this).select('.food-page').boundingClientRect(rect => {
        if (!rect) return
        const range = Math.max(0, Math.round(rect.height - windowHeight))
        if (Math.abs(range - (Number(this.data.pageScrollRange) || 0)) > 1) this.setData({ pageScrollRange: range })
      }).exec()
    } catch (err) {}
  },
  recompute() {
    const user = this.data.user || {}
    const point = this.data.pickupPoints.find(item => item.value === this.data.pickup)
    const baseFee = point ? point.fee : 0
    const buildingFee = point && point.value !== 'dorm_downstairs' && isFoodBuilding9(user.building) ? FOOD_BUILDING_9_FEE : 0
    let pickupLocation = ''
    let pickupLocationOptions = []
    let selectedPickupLocation = ''
    if (this.data.pickup === 'dorm_downstairs') {
      pickupLocation = resolveFoodPickupLocation(user.building)
      const ownDownstairs = `${user.building}楼下`
      pickupLocationOptions = pickupLocation && isSameBuildingPickupLocation(user.building, pickupLocation)
        ? [{ value: pickupLocation, label: pickupLocation }]
        : [{ value: pickupLocation, label: pickupLocation }, { value: ownDownstairs, label: ownDownstairs }]
      selectedPickupLocation = pickupLocationOptions.some(item => item.value === this.data.selectedPickupLocation)
        ? this.data.selectedPickupLocation
        : pickupLocation
      pickupLocation = selectedPickupLocation
    }
const doorOptionFee = point ? getFoodDoorFee(point.value, user.building, user.room) : FOOD_DORM_DOWNSTAIRS_DOOR_FEE
    const doorFee = point && !this.data.noUpstairs ? doorOptionFee : 0
    const beforeCoupon = baseFee + buildingFee + doorFee
    const now = Date.now()
    const coupons = this.data.coupons || []
    const eligibleCoupons = coupons.filter(item => usableCoupon(item, beforeCoupon, now))
    let selectedCoupon = null
    if (this.couponMode === 'manual') {
      selectedCoupon = eligibleCoupons.find(item => String(item.id) === String(this.manualCouponId)) || null
      if (!selectedCoupon) this.couponMode = 'auto'
    }
    if (this.couponMode === 'auto') selectedCoupon = bestCoupon(eligibleCoupons, beforeCoupon)
    const couponDiscount = selectedCoupon ? couponEffectiveDiscount(selectedCoupon, beforeCoupon) : 0
    const total = Math.max(0, beforeCoupon - couponDiscount)
    const canSubmit = !isSameDownstairs(this.data.pickup, this.data.noUpstairs) && Boolean(this.data.pickup && this.data.pickupImages.length && user.building && user.room)
    const couponOptions = coupons.filter(item => item.status === 'available' && couponExpiry(item) > now).map(item => {
      const eligible = usableCoupon(item, beforeCoupon, now)
      return Object.assign({}, item, {
        amountText: money(item.amount),
        ruleText: Number(item.minSpend) > 0 ? `满¥${money(item.minSpend)}可用` : '无门槛',
        eligibilityText: eligible ? `可抵¥${money(couponEffectiveDiscount(item, beforeCoupon))}` : `还差¥${money(Number(item.minSpend) - beforeCoupon)}`,
        eligible,
        selected: Boolean(selectedCoupon && String(selectedCoupon.id) === String(item.id))
      })
    }).sort((left, right) => Number(right.eligible) - Number(left.eligible) || couponExpiry(left) - couponExpiry(right))
    this.setData({
      baseFeeText: money(baseFee),
      buildingFeeText: money(buildingFee),
      buildingFeeVisible: buildingFee > 0,
      doorOptionFeeText: money(doorOptionFee),
      doorFeeVisible: doorFee > 0,
      totalText: money(total),
      couponDiscountText: money(couponDiscount),
      couponDiscountVisible: couponDiscount > 0,
      selectedCouponId: selectedCoupon ? String(selectedCoupon.id) : '',
      selectedCouponName: selectedCoupon ? selectedCoupon.name : '',
      couponRowText: selectedCoupon ? `已优惠 ¥${money(couponDiscount)}` : (eligibleCoupons.length ? `${eligibleCoupons.length}张可用` : (this.data.couponsLoaded ? '暂无可用' : '正在加载')),
      couponOptions,
      pickupLocation,
      pickupLocationOptions,
      selectedPickupLocation,
      canSubmit
    })
    this.measureScrollRange()
  },
  refreshCoupons(force) {
    if (this.couponRefreshTask) return this.couponRefreshTask
    if (!force && this.couponsRefreshedAt && Date.now() - this.couponsRefreshedAt < 30 * 1000) return Promise.resolve(this.data.coupons)
    this.couponRefreshTask = orderApi.listCoupons().then(items => {
      this.couponsRefreshedAt = Date.now()
      const coupons = items.map(item => Object.assign({}, item, {
        id: String(item.id || ''),
        amount: Math.max(0, Number(item.amount) || 0),
        minSpend: Math.max(0, Number(item.minSpend) || 0),
        expiresAtMs: Number(item.expiresAtMs) || 0
      }))
      this.setData({ coupons, couponsLoaded: true })
      this.recompute()
      return coupons
    }).catch(() => {
      this.setData({ couponsLoaded: true, couponRowText: '暂时无法加载' })
      return []
    }).finally(() => { this.couponRefreshTask = null })
    return this.couponRefreshTask
  },
  openCouponSheet() { this.setData({ showCouponSheet: true }) },
  closeCouponSheet() { this.setData({ showCouponSheet: false }) },
  selectCoupon(event) {
    const couponId = String(event.currentTarget.dataset.id || '')
    if (couponId === 'none') {
      this.couponMode = 'none'
      this.manualCouponId = ''
    } else {
      const target = this.data.couponOptions.find(item => String(item.id) === couponId)
      if (!target || !target.eligible) return
      this.couponMode = 'manual'
      this.manualCouponId = couponId
    }
    this.setData({ showCouponSheet: false })
    this.recompute()
  },
  selectPickup(event) {
    if (this.data.submitting) return
    const value = String(event.currentTarget.dataset.value || '')
    if (!this.data.pickupPoints.some(item => item.value === value)) return
    if (isSameDownstairs(value, this.data.noUpstairs)) {
      this.setData({ pickup: value, noUpstairs: false })
      wx.showToast({ title: SAME_DOWNSTAIRS_MESSAGE, icon: 'none' })
    } else {
      this.setData({ pickup: value })
    }
    this.recompute()
  },
  selectPickupLocation(event) {
    if (this.data.submitting) return
    const value = String(event.currentTarget.dataset.value || '')
    if (!this.data.pickupLocationOptions.some(item => item.value === value)) return
    this.setData({ selectedPickupLocation: value })
    this.recompute()
  },
  choosePickupImage() {
    const remaining = FOOD_MAX_PICKUP_IMAGES - this.data.pickupImages.length
    if (remaining <= 0 || this.pickingPickupImages || this.data.submitting) return
    this.pickingPickupImages = true
    wx.chooseMedia({
      count: remaining,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      fail: () => { this.pickingPickupImages = false },
      success: async result => {
        try {
          if (this.__pageUnloaded) return
          const existing = this.data.pickupImages
          const selected = (result?.tempFiles || []).map(file => file.tempFilePath).filter(path => path && !existing.includes(path))
          const paths = [...new Set(selected)].slice(0, remaining)
          if (!paths.length) return
          const { passed } = await checkImages(paths)
          if (!passed.length || this.__pageUnloaded) return
          this.setData({ pickupImages: [...this.data.pickupImages, ...passed].slice(0, FOOD_MAX_PICKUP_IMAGES) })
          this.recompute()
        } catch (_) {
          if (!this.__pageUnloaded) wx.showToast({ title: '图片检查失败，请重试', icon: 'none' })
        } finally {
          this.pickingPickupImages = false
        }
      }
    })
  },
  previewPickupImage(event) {
    const urls = this.data.pickupImages
    const current = urls[Number(event.currentTarget.dataset.index)]
    if (current) wx.previewImage({ current, urls })
  },
  clearPickupImage(event) {
    if (this.pickingPickupImages || this.data.submitting) return
    const index = Number(event.currentTarget.dataset.index)
    if (!Number.isInteger(index) || index < 0 || index >= this.data.pickupImages.length) return
    this.setData({ pickupImages: this.data.pickupImages.filter((_, i) => i !== index) })
    this.recompute()
  },
  inputPickupInfo(event) { this.setData({ pickupInfo: String(event.detail.value || '').slice(0, 50) }) },
  inputMerchantName(event) { this.setData({ merchantName: String(event.detail.value || '').slice(0, 30) }) },
  inputNote(event) { this.note = String(event.detail.value || '').slice(0, 100) },
  selectDeliveryMode(event) {
    if (this.data.submitting) return
    const mode = event.currentTarget.dataset.mode
    if (mode !== 'door' && mode !== 'downstairs') return
    if (this.rejectSameDownstairs(mode === 'downstairs')) return
    this.setData({ noUpstairs: mode === 'downstairs' })
    this.recompute()
  },
  rejectSameDownstairs(noUpstairs = this.data.noUpstairs) {
    if (!isSameDownstairs(this.data.pickup, noUpstairs)) return false
    wx.showToast({ title: SAME_DOWNSTAIRS_MESSAGE, icon: 'none' })
    return true
  },
  editAddress() { wx.navigateTo({ url: `${ROUTES.editProfile}?from=create` }) },
  submit() {
    if (this.data.submitting || this.pickingPickupImages || this.rejectSameDownstairs()) return
    const user = this.data.user || {}
    if (!this.data.pickup) { wx.showToast({ title: '请选择取餐地点', icon: 'none' }); return }
    if (!this.data.pickupImages.length) { wx.showToast({ title: '请上传取餐凭证截图', icon: 'none' }); return }
    if (!user.building || !user.room) { wx.showToast({ title: '请先完善收货地址', icon: 'none' }); return }
    const point = this.data.pickupPoints.find(item => item.value === this.data.pickup)
    const locationLine = this.data.pickup === 'dorm_downstairs'
      ? `\n取餐位置：${this.data.pickupLocation || '未配置'}`
      : ''
    const destination = this.data.noUpstairs ? `${user.building}楼下` : `${user.building}${user.room}（宿舍门口）`
    wx.showModal({
      title: '确认下单',
      content: `取餐点：${point.label}${locationLine}\n送达：${destination}\n预计应付 ¥${this.data.totalText}`,
      confirmText: '确认提交',
      success: result => {
        if (!result.confirm) return
        this.createOrder()
      }
    })
  },
  createOrder() {
    if (this.data.submitting || this.pickingPickupImages || this.__pageUnloaded || !this.data.pickupImages.length) return
    if (this.pendingPayOrderId) return this.openOrderDetail(this.pendingPayOrderId)
    if (this.rejectSameDownstairs()) return
    this.setData({ submitting: true })
    if (!this.uploadForm) this.uploadForm = orderApi.openUploadSession(orderApi.UPLOAD_SCOPES.pickup)
    return orderApi.createFoodOrder({
      pickupPoint: this.data.pickup,
      pickupImages: this.data.pickupImages,
      pickupCode: this.data.pickupInfo,
      merchantName: this.data.merchantName,
      noUpstairs: this.data.noUpstairs,
      note: this.note || '',
      couponId: this.data.selectedCouponId,
      quotedTotal: this.data.totalText
    }, this.uploadForm).then(order => {
      if (this.__pageUnloaded) return
      if (!order) throw new Error('提交失败')
      store.saveOrders([order].concat(store.getOrders().filter(item => item.id !== order.id)))
      this.pendingPayOrderId = order.id
      const payable = Math.max(0, Number(order.originalPrice) - Number(order.discountAmount))
      this.setData({ orderPayableText: money(payable) })
      if (order.status !== 'unpaid' || payable <= 0) {
        this.openOrderDetail(order.id, '提交成功')
        return
      }
      return this.requestPaymentSign(order.id)
    }).catch(error => {
      if (this.__pageUnloaded) return
      this.setData({ submitting: false })
      if (error?.code === 'PICKUP_REVIEW_REQUIRED' || error?.code === 'SUBMISSION_RESULT_UNKNOWN') {
        const canReplay = error.code === 'SUBMISSION_RESULT_UNKNOWN' && this.uploadForm?.pending && !this.uploadForm.pending.blocked &&
          Date.now() < this.uploadForm.pending.replayUntil
        wx.showModal({ title: '请核对上次提交', content: canReplay
          ? '请先查看订单。若继续留在当前页面，可用原提交重试。'
          : '请到订单列表核对上次提交结果，避免重复下单。', confirmText: '查看订单',
          success: result => { if (result.confirm) wx.switchTab({ url: ROUTES.orders }) } })
        return
      }
      const message = String(error && error.message || '提交失败')
      wx.showToast({ title: message.slice(0, 20), icon: 'none' })
    })
  },
  requestPaymentSign(orderId) {
    wx.showLoading({ title: '获取支付信息…' })
    return orderApi.getPaymentSign(orderId).then(params => {
      const app = typeof getApp === 'function' ? getApp() : null
      return Promise.resolve(app && app.settingsRefreshTask).catch(() => {}).then(() => params)
    }).then(params => {
      wx.hideLoading()
      if (params && (params.jsapi || params.paymentConfirmed)) {
        this.setData({ submitting: false })
        offerWechatPayment(this, params, orderId, {
          refresh: orderApi.getOrder, confirm: orderApi.confirmWechatPayment,
          onSettled: paid => this.finishPayment(paid), onPending: id => this.openOrderDetail(id)
        })
        return
      }
      if (params && params.cashier) {
        this.setData({ submitting: false })
        offerCashier(this, params, orderId, () => this.openOrderDetail(orderId))
        return
      }
      const qrImage = params && (params.qrImageUrl || params.qrImage)
      if (!qrImage) throw new Error('支付服务暂不可用')
      this.setData({ payQrImage: qrImage, showPayQr: true, submitting: false })
      this.startPaymentPolling()
    }).catch(() => {
      wx.hideLoading()
      this.setData({ submitting: false })
      wx.showModal({
        title: '订单已创建',
        content: '暂时未能获取支付信息，请前往订单详情继续支付。',
        showCancel: false,
        success: () => this.openOrderDetail(orderId)
      })
      return null
    })
  },
  closePayQr() {
    this.paymentPollToken = (this.paymentPollToken || 0) + 1
    this.setData({ showPayQr: false, payQrImage: '' })
    if (this.pendingPayOrderId) this.openOrderDetail(this.pendingPayOrderId)
  },
  previewPayQr() {
    if (this.data.payQrImage) wx.previewImage({ urls: [this.data.payQrImage] })
  },
  startPaymentPolling() {
    const orderId = this.pendingPayOrderId
    if (!orderId || !this.data.showPayQr) return
    const token = (this.paymentPollToken || 0) + 1
    this.paymentPollToken = token
    let polls = 0
    const tick = () => {
      if (token !== this.paymentPollToken || !this.data.showPayQr || ++polls > 200) return
      orderApi.getOrder(orderId).then(result => {
        const order = result && result.order
        if (order && order.status && order.status !== 'unpaid') this.finishPayment(order)
        else if (token === this.paymentPollToken) this.$setTimeout(tick, 3000)
      }).catch(() => {
        if (token === this.paymentPollToken) this.$setTimeout(tick, 3000)
      })
    }
    this.$setTimeout(tick, 3000)
  },
  resumePaymentCheck() {
    if (!this.data.showPayQr || !this.pendingPayOrderId) return
    orderApi.getOrder(this.pendingPayOrderId).then(result => {
      const order = result && result.order
      if (order && order.status && order.status !== 'unpaid') this.finishPayment(order)
      else this.startPaymentPolling()
    }).catch(() => this.startPaymentPolling())
  },
  finishPayment(order) {
    this.paymentPollToken = (this.paymentPollToken || 0) + 1
    this.setData({ showPayQr: false, payQrImage: '' })
    this.openOrderDetail(order.id, order.status === 'cancelled' ? '订单已取消' : '支付成功')
  },
  openOrderDetail(orderId, toastTitle) {
    if (toastTitle) wx.showToast({ title: toastTitle, icon: toastTitle === '支付成功' || toastTitle === '提交成功' ? 'success' : 'none' })
    this.$setTimeout(() => {
      wx.redirectTo({ url: `${ROUTES.orderDetail}?id=${encodeURIComponent(orderId)}&role=user` })
    }, toastTitle ? 120 : 0)
  },
  noop() {}
})
