const store = require('./utils/store')
const state = require('./utils/state')
const storage = require('./utils/storage')
const network = require('./utils/network')
const preload = require('./utils/preload')
const miniAuth = require('./utils/mini-auth')
const orderApi = require('./utils/order-api')
const { reportError } = require('./utils/errors')
const { ROUTES, DORM_BUILDINGS } = require('./config/constants')
const theme = require('./utils/theme')
const { wechatDirectPay } = require('./config/index')
const GUEST_PAGES = new Set([ROUTES.home, ROUTES.orders, ROUTES.profile, ROUTES.welcome, ROUTES.samplePickup, ROUTES.sizeGuide, ROUTES.service])

App({
  onLaunch() {
    try {
      theme.init()
      store.ensureDemoData()
      const user = store.getUser()
      const settings = store.getSettings()
      state.setState({ user, settings })
      preload.primeSettings(settings)
      storage.set('dorm_buildings', DORM_BUILDINGS, { level: 'dictionary' })
      storage.clearExpired()
      network.initNetworkMonitoring()
      const localUser = store.isRegistrationComplete() ? user : null
      if (!wechatDirectPay) this.refreshSettings(true).catch(() => {})
      this.authReady = miniAuth.bootstrap(wechatDirectPay ? null : localUser).then(result => {
        if (result && result.registered && result.user) {
          const synchronizedUser = store.completeRegistration(result.user)
          state.setState({ user: synchronizedUser })
          // 启动期若有匿名设置请求留下的节流时间戳，登录后允许首次按真实校区刷新。
          this.markAccountReady()
        } else if (wechatDirectPay && result && result.registered === false) {
          store.clearAccountData()
        }
        return result
      }).catch(error => {
        reportError(error, 'app:miniAuthBootstrap', { silent: true })
        return null
      })
    } catch (error) {
      reportError(error, 'app:onLaunch', { userMessage: '初始化失败，请重新打开小程序' })
    }
  },
  onShow() {
    network.initNetworkMonitoring()
    if (wechatDirectPay) this.refreshGuestEntry()
    else this.refreshSettings(false).catch(() => {})
    if (this.routeGuardTimer) clearTimeout(this.routeGuardTimer)
    const guard = () => {
      try {
        const pages = getCurrentPages()
        const current = pages.length ? pages[pages.length - 1].route : ''
        const welcomeRoute = ROUTES.welcome.replace(/^\//, '')
        const ordersRoute = ROUTES.orders.replace(/^\//, '')
        if (!current || current === welcomeRoute || store.isRegistrationComplete()) return
        if (wechatDirectPay && current === ROUTES.home.slice(1)) return
        if (wechatDirectPay && this.guestBrowseEnabled) {
          if (!GUEST_PAGES.has('/' + current)) wx.switchTab({ url: ROUTES.home })
        } else if (current !== ordersRoute) wx.reLaunch({ url: ROUTES.welcome })
      } catch (error) {
        reportError(error, 'app:routeGuard', { silent: true })
      }
    }
    Promise.resolve(wechatDirectPay ? this.entryReady : this.authReady).catch(() => null).finally(() => {
      if (this.routeGuardTimer) clearTimeout(this.routeGuardTimer)
      this.routeGuardTimer = setTimeout(guard, 0)
    })
  },
  refreshGuestEntry() {
    if (this.guestEntryTask) return this.guestEntryTask
    // Public settings: visitors have no campus assignment. Never infer someone's campus from this flag.
    const task = Promise.resolve(this.authReady).then(async auth => {
      if (store.isRegistrationComplete()) {
        // 已注册用户：设置由首页的 /mini/home 随订单一起刷新（工程优化方案 P1），
        // 这里只做身份判断，不再串行等待一次独立的 /mini/settings。
        this.guestBrowseEnabled = false
        this.guestEntryUnavailable = false
        return 'home-will-refresh'
      }
      if (auth?.registered !== false) {
        this.guestBrowseEnabled = false
        this.guestEntryUnavailable = false
        return 'guest-disabled'
      }
      const settings = await orderApi.getMiniSettings('nanhai').catch(() => null)
      this.guestEntryUnavailable = !settings
      this.guestBrowseEnabled = !!(settings && settings.newAppGuestBrowse === true)
      if (settings) store.setSettings(settings, 'nanhai')
      return 'guest-checked'
    }).finally(() => { this.guestEntryTask = null })
    this.guestEntryTask = this.entryReady = task
    return task
  },
  refreshSettings(force) {
    const user = store.getUser()
    const campus = user?.campus || 'nanhai'
    const getKey = current => JSON.stringify([store.getAccountRevision?.() || 0, current?.id || '', current?.campus || 'nanhai'])
    const key = getKey(user)
    if (this.settingsRefreshTask && this.settingsRefreshKey === key) return this.settingsRefreshTask
    if (!force && this.settingsFreshKey === key && Date.now() - this.settingsRefreshedAt < 60 * 1000) {
      return Promise.resolve(store.getSettings(campus))
    }
    this.settingsRefreshKey = key
    const task = orderApi.getMiniSettings(campus).then(settings => {
      if (getKey(store.getUser()) !== key) return null
      const saved = store.setSettings(settings, campus)
      this.settingsFreshKey = key
      this.settingsRefreshedAt = Date.now()
      return saved
    }).finally(() => { if (this.settingsRefreshTask === task) this.settingsRefreshTask = null })
    this.settingsRefreshTask = task
    return task
  },
  markAccountReady() {
    this.settingsFreshKey = null
  },
  onHide() {
    if (this.routeGuardTimer) clearTimeout(this.routeGuardTimer)
    this.routeGuardTimer = null
    network.stopNetworkMonitoring()
  },
  onError(error) {
    reportError(error, 'app:onError', { userMessage: '页面出现异常，请稍后重试' })
  },
  onUnhandledRejection(event) {
    reportError(event && event.reason ? event.reason : event, 'app:unhandledRejection')
  },
  onMemoryWarning() {
    storage.clearExpired()
  },
  onPageNotFound() {
    if (store.isRegistrationComplete() || (wechatDirectPay && this.guestBrowseEnabled)) wx.switchTab({ url: ROUTES.home })
    else wx.reLaunch({ url: ROUTES.welcome })
  }
})
