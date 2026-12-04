const createPage = require('../../../utils/page')
const store = require('../../../utils/store')
const orderApi = require('../../../utils/order-api')
const { createShareMessage } = require('../../../utils/share')
const { formatExpiryDate } = require('../../../utils/format')
const { ROUTES } = require('../../../config/constants')
const modeStore = require('../../../utils/mode')
const { wechatDirectPay } = require('../../../config/index')

const HOME_FRESH_MS = 5 * 1000
const ENTRY_HINT_DELAY_MS = 300

function getHomeShareOptions() {
  return {
    title: '快递到宿舍，少跑一趟路',
    imageUrl: '/assets/share-cover-refined.jpg'
  }
}

function getLastCouponSeenAt() {
  try { return Number(wx.getStorageSync('campus_last_coupon_seen')) || 0 } catch (_) { return 0 }
}

function setLastCouponSeenAt(value) {
  wx.setStorageSync('campus_last_coupon_seen', value)
}

// 外卖代取入口：仅华师南海展示（方案 §2/§4.1）。
function canShowFoodEntry(user) {
  return Boolean(user && user.campus === 'nanhai')
}

createPage({
  data: {
    user: {}, activeOrder: null, settings: {}, serviceClosed: false, serviceNotice: '',
    showFoodEntry: false,
    showCouponGift: false, couponGifts: [],
    guest: false, guestSmallPrice: '', homeLoading: false, entryPending: !!wechatDirectPay, entryUnavailable: false, entryHint: false
  },
  onShow() {
    const app = getApp()
    const authentication = app && (wechatDirectPay ? (app.entryReady || app.refreshGuestEntry()) : app.authReady)
    if (!wechatDirectPay) modeStore.setMode('user')
    return this.waitForEntry(authentication)
  },
  waitForEntry(authentication) {
    // Keep the public homepage shell visible. A short request need not show loading text.
    const entry = {}
    this.homeEntry = entry
    if (this.data.entryPending && !this.data.entryHint) {
      this.$setTimeout(() => {
        if (this.homeEntry === entry && this.data.entryPending) this.$setDataChanged({ entryHint: true })
      }, ENTRY_HINT_DELAY_MS)
    }
    return Promise.resolve(authentication).catch(() => null).then(() => {
      if (this.homeEntry !== entry) return
      this.homeEntry = null
      return this.refreshHome()
    })
  },
  onHide() { this.homeEntry = null },
  onUnload() { this.homeEntry = null },
  refreshHome() {
    const app = getApp()
    if (!store.isRegistrationComplete()) {
      if (wechatDirectPay && app && app.guestEntryUnavailable) {
        this.$setDataChanged({ entryPending: false, entryUnavailable: true, entryHint: false })
        return
      }
      if (!wechatDirectPay || !app || !app.guestBrowseEnabled) { wx.reLaunch({ url: ROUTES.welcome }); return }
      app.newHomeInitialized = true
      modeStore.setMode('user')
      const settings = store.getSettings('nanhai')
      const price = Number(settings.itemPricing?.small?.campus)
      this.$setDataChanged({ entryPending: false, entryUnavailable: false, entryHint: false, guest: true, user: {}, activeOrder: null, showCouponGift: false, couponGifts: [],
        settings, showFoodEntry: true, serviceClosed: settings.serviceStatus === 'closed', serviceNotice: settings.serviceNotice || '',
        homeLoading: false, guestSmallPrice: Number.isFinite(price) && price > 0 ? price.toFixed(2) : '' })
      return
    }
    if (wechatDirectPay && app && !app.newHomeInitialized) {
      app.newHomeInitialized = true
      if (modeStore.getMode() === 'rider' && store.getUser()?.riderApproved) { wx.switchTab({ url: ROUTES.riderHall }); return }
    }
    modeStore.setMode('user')
    const user = store.getUser()
    if (!user) { wx.reLaunch({ url:ROUTES.welcome }); return }
    const settings = store.getSettings()
    const cached = store.getOrders()
    this.$setDataChanged({
      entryPending: false, entryUnavailable: false, entryHint: false, guest: false, user,
      activeOrder: cached.find(item => !['completed','cancelled'].includes(item.status)) || null,
      settings,
      showFoodEntry: canShowFoodEntry(user),
      serviceClosed: settings.serviceStatus === 'closed',
      serviceNotice: settings.serviceNotice || ''
    })
    if (this.homeRefreshedAt && Date.now() - this.homeRefreshedAt < HOME_FRESH_MS) return Promise.resolve()
    if (this.homeRefreshTask) return this.homeRefreshTask
    if (!cached.some(item => !['completed','cancelled'].includes(item.status))) this.setData({ homeLoading: true })
    this.homeRefreshTask = orderApi.getHomeOverview().then(overview => {
      const orders = overview.orders
      const nextSettings = store.setSettings(overview.settings)
      store.saveOrders(orders)
      const activeOrder = orders.find(item => !['completed','cancelled'].includes(item.status)) || null
      this.$setDataChanged({
        activeOrder,
        settings: nextSettings,
        showFoodEntry: canShowFoodEntry(user),
        serviceClosed: nextSettings.serviceStatus === 'closed',
        serviceNotice: nextSettings.serviceNotice || ''
      })
      this.homeRefreshedAt = Date.now()
      return this.checkCouponGifts(overview.coupons)
    }).catch(() => {}).finally(() => { this.homeRefreshTask = null; this.setData({ homeLoading: false }) })
    return this.homeRefreshTask
  },
  retryEntry() {
    const app = getApp()
    if (this.data.entryPending) return
    this.$setDataChanged({ entryPending: true, entryUnavailable: false, entryHint: true })
    return this.waitForEntry(app.refreshGuestEntry())
  },
  checkCouponGifts(coupons) {
    const source = Array.isArray(coupons) ? Promise.resolve(coupons) : orderApi.listCoupons()
    return source.then(items => {
      const lastSeen = getLastCouponSeenAt()
      const fresh = items.filter(item => {
        return item.status === 'available' && item.campaignId && item.createdAtMs > lastSeen
      })
      if (fresh.length) {
        const maxCreated = Math.max(...fresh.map(item => item.createdAtMs))
        setLastCouponSeenAt(maxCreated)
        const couponGifts = fresh.slice(0, 5).map(item => Object.assign({}, item, {
          expireText: item.expiresAtMs ? '有效期至 ' + formatExpiryDate(item.expiresAtMs) : ''
        }))
        this.setData({ showCouponGift: true, couponGifts })
      }
    }).catch(() => {})
  },
  dismissCouponGift() {
    this.setData({ showCouponGift: false, couponGifts: [] })
  },
  noop() {},
  goCreate() {
    if (this.data.entryPending) {
      this.$setDataChanged({ entryHint: true })
      return
    }
    if (this.data.entryUnavailable) return this.retryEntry()
    if (this.data.serviceClosed) {
      wx.showModal({ title: '暂停服务', content: this.data.serviceNotice || '节假日小程序暂停服务，恢复时间另行通知', showCancel: false })
      return
    }
    if (this.data.guest) return this.goRegister('express')
    // 下单页已按校区配置合一（校内/校外开关、驿站、自由地址均由下单页按 campus 渲染）。
    wx.navigateTo({ url: ROUTES.createOrder })
  },
  goFoodCreate() {
    if (this.data.entryPending || this.data.entryUnavailable) return this.goCreate()
    if (this.data.guest) {
      if (this.data.serviceClosed) return this.goCreate()
      return this.goRegister('food')
    }
    wx.navigateTo({ url: ROUTES.foodCreate })
  },
  goRegister(next) { wx.navigateTo({ url: ROUTES.welcome + '?next=' + next }) },
  goSample() { wx.navigateTo({ url: ROUTES.samplePickup }) },
  goSizeGuide() { wx.navigateTo({ url: ROUTES.sizeGuide }) },
  goOrder() { if (this.data.activeOrder) wx.navigateTo({ url:`${ROUTES.orderDetail}?id=${encodeURIComponent(this.data.activeOrder.id)}&role=user` }) },
  goOrders() { wx.switchTab({ url:ROUTES.orders }) },
  goProfile() { wx.switchTab({ url:ROUTES.profile }) },
  onShareAppMessage() { return createShareMessage(getHomeShareOptions()) },
  onShareTimeline() { return getHomeShareOptions() }
})
