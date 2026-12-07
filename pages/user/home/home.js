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

function settingsContext(user = store.getUser()) {
  return user ? JSON.stringify([store.getAccountRevision?.() || 0, user.id || '', user.campus || 'nanhai']) : ''
}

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
    settingsPending: false, settingsUnavailable: false, settingsHint: false,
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
  onUnload() { this.homeEntry = null; this.homeRefreshTask = null },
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
      this.$setDataChanged({ entryPending: false, entryUnavailable: false, entryHint: false, settingsPending: false, settingsUnavailable: false, settingsHint: false, guest: true, user: {}, activeOrder: null, showCouponGift: false, couponGifts: [],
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
    const campus = user.campus || 'nanhai'
    const context = settingsContext(user)
    const confirmed = !wechatDirectPay || this.confirmedSettingsContext === context
    const currentTask = this.homeRefreshTask
    const matchingTask = currentTask?.context === context
    const fresh = this.homeFreshContext === context && Date.now() - this.homeRefreshedAt < HOME_FRESH_MS
    const settings = store.getSettings(campus)
    const cached = store.getOrders().filter(item => !item.campus || item.campus === campus)
    this.$setDataChanged({
      entryPending: false, entryUnavailable: false, entryHint: false, guest: false, user,
      settingsPending: !confirmed,
      settingsUnavailable: false,
      settingsHint: matchingTask && this.data.settingsHint,
      activeOrder: cached.find(item => !['completed','cancelled'].includes(item.status)) || null,
      settings,
      showFoodEntry: canShowFoodEntry(user),
      serviceClosed: confirmed && settings.serviceStatus === 'closed',
      serviceNotice: settings.serviceNotice || ''
    })
    if (matchingTask) return currentTask.promise
    if (fresh) return Promise.resolve()
    const task = { context }
    this.homeRefreshTask = task
    const isCurrent = () => this.homeRefreshTask === task && !this.__pageUnloaded && settingsContext() === context
    if (!cached.some(item => !['completed','cancelled'].includes(item.status))) this.setData({ homeLoading: true })
    if (!confirmed) this.$setTimeout(() => {
      if (isCurrent() && this.data.settingsPending) this.$setDataChanged({ settingsHint: true })
    }, ENTRY_HINT_DELAY_MS)
    // 新版已注册首页只使用 /mini/home 的权威设置，不把离线缓存当成服务确认。
    task.promise = orderApi.getHomeOverview(() => {
      if (!isCurrent()) throw new Error('HOME_CONTEXT_CHANGED')
    }).then(overview => {
      if (!isCurrent()) return
      if (!overview.settings || !['open', 'closed'].includes(overview.settings.serviceStatus)) throw new Error('HOME_SETTINGS_MISSING')
      const orders = overview.orders
      const nextSettings = store.setSettings(overview.settings, campus)
      store.saveOrders(orders)
      this.confirmedSettingsContext = context
      this.homeFreshContext = context
      this.homeRefreshedAt = Date.now()
      const activeOrder = orders.find(item => !['completed','cancelled'].includes(item.status)) || null
      this.$setDataChanged({
        activeOrder, settings: nextSettings, settingsPending: false, settingsUnavailable: false, settingsHint: false,
        serviceClosed: nextSettings.serviceStatus === 'closed', serviceNotice: nextSettings.serviceNotice || ''
      })
      return this.checkCouponGifts(overview.coupons)
    }).catch(() => {
      if (isCurrent() && !confirmed) this.$setDataChanged({ settingsPending: false, settingsUnavailable: true, settingsHint: false })
    }).finally(() => {
      if (isCurrent()) this.setData({ homeLoading: false })
      if (this.homeRefreshTask === task) this.homeRefreshTask = null
    })
    return task.promise
  },
  retryEntry() {
    if (this.data.settingsUnavailable) return this.refreshHome()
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
    if (this.data.settingsPending) { this.$setDataChanged({ settingsHint: true }); return }
    if (this.data.settingsUnavailable) return this.retryEntry()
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
    if (this.data.settingsPending || this.data.settingsUnavailable || this.data.entryPending || this.data.entryUnavailable || this.data.serviceClosed) return this.goCreate()
    if (this.data.guest) {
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
