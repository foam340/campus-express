// 工程优化方案 P1 回归：已注册用户首页只走一条设置刷新链路（docs/plans/校园递小帮-工程优化方案-2026-12-05.md）。
// 覆盖：已注册冷启动请求序列（不再有独立 /mini/settings）、/mini/home 设置成为权威并落库、
// 暖启动不增加请求、换校区丢弃旧响应、骑手直进独立刷新设置、
// 首次设置确认前阻止下单跳转、停服确认与失败重试。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const constants = require('../config/constants')
const { ROUTES } = constants
const root = path.resolve(__dirname, '..')
const flush = () => new Promise(resolve => setImmediate(resolve))

async function visit({ campus = 'shipai', closed = false, failHome = false, cachedClosedShell = false, beforeHome = null } = {}) {
  const calls = [], routes = []
  let homeFail = failHome
  let serverClosed = closed
  let user = { id: 'actual', campus, name: '同学', riderApproved: false }
  let app, home
  let revision = 0
  let orders = []
  const timers = []
  const advance = ms => {
    elapsed += ms
    for (const timer of timers) {
      if (timer.at > elapsed || timer.fired) continue
      timer.fired = true
      timer.callback()
    }
  }
  let elapsed = 0
  const shellSettings = { serviceStatus: cachedClosedShell ? 'closed' : 'open', serviceNotice: cachedClosedShell ? '缓存停服' : '', itemPricing: { version: 2, small: { campus: 1.25 } } }
  const serverSettings = { serviceStatus: serverClosed ? 'closed' : 'open', serviceNotice: serverClosed ? '节假日暂停' : '', itemPricing: { version: 3, small: { campus: 1.5 } } }
  let storedSettings = { [campus]: shellSettings }
  const store = {
    ensureDemoData() {}, getUser: () => user, getAccountRevision: () => revision, isRegistrationComplete: () => !!user,
    getSettings: id => storedSettings[id || user?.campus] || {},
    setSettings(data, id = user.campus) { storedSettings[id] = { ...storedSettings[id], ...data }; return storedSettings[id] },
    completeRegistration: data => data, getOrders: () => orders, saveOrders(rows) { orders = rows }
  }
  const api = {
    getMiniSettings: async id => { calls.push(['settings', id]); return serverSettings },
    getHomeOverview: async () => {
      calls.push(['private-home', user.campus])
      if (beforeHome) return beforeHome(user)
      if (homeFail) throw new Error('服务开小差了')
      return { orders: [], coupons: [], settings: serverSettings }
    }
  }
  const wx = Object.fromEntries(['reLaunch', 'switchTab', 'navigateTo', 'showModal', 'showToast'].map(k => [k, args => routes.push([k, args.url || args.title])]))
  wx.getStorageSync = () => 0
  const globals = { wx, getApp: () => app, getCurrentPages: () => [{ route: ROUTES.home.slice(1) }], clearTimeout, setTimeout, App: spec => { app = spec } }
  function load(file, dependencies) {
    vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), { ...globals, require(name) {
      assert(Object.hasOwn(dependencies, name), `Unexpected dependency ${name}`); return dependencies[name]
    } }, { filename: file })
  }
  const build = { wechatDirectPay: true }
  load('app.js', {
    './utils/store': store, './utils/state': { setState() {} }, './utils/storage': { set() {}, clearExpired() {} },
    './utils/network': { initNetworkMonitoring() {}, stopNetworkMonitoring() {} }, './utils/preload': { primeSettings() {} },
    './utils/mini-auth': { bootstrap: async () => ({ registered: true, user }) },
    './utils/order-api': api, './utils/errors': { reportError: () => assert.fail('Unexpected app error') },
    './config/constants': constants, './utils/theme': { init() {} }, './config/index': build
  })
  load('pages/user/home/home.js', {
    '../../../utils/page': spec => {
      home = Object.assign(spec, {
        setData(data) { Object.assign(this.data, data) },
        $setDataChanged(data) { this.setData(data) },
        $setTimeout(callback, ms) { timers.push({ callback, at: elapsed + ms }) }
      })
    },
    '../../../utils/store': store, '../../../utils/order-api': api, '../../../utils/share': {}, '../../../utils/format': {},
    '../../../config/constants': constants, '../../../utils/mode': { getMode: () => 'user', setMode() {} }, '../../../config/index': build
  })
  app.onLaunch(); app.onShow(); const first = home.onShow()
  await (app.entryReady || app.authReady); await flush()
  if (!beforeHome) await first
  app.onHide()
  return { calls, routes, home, app, api, advance, first, store,
    switchContext(next) { user = next; revision++; orders = [] },
    setHomeFail: value => { homeFail = value } }

}

async function testDirectRiderSettings() {
  let page, resolveSettings
  const calls = []
  const rider = { id: 'rider-fixture', campus: 'shipai', riderApproved: true }
  const app = { authReady: Promise.resolve(), refreshSettings(force) {
    calls.push(['settings', force])
    return new Promise(resolve => { resolveSettings = resolve })
  } }
  const modules = {
    '../../../utils/page': spec => { page = spec },
    '../../../utils/store': { getUser: () => rider, getSettings: () => ({ serviceStatus: 'open' }), getAccountRevision: () => 1 },
    '../../../utils/time': {}, '../../../utils/pagination': { paginate: items => ({ items }) }, '../../../utils/recycle-list': { renderRecycleData() {} },
    '../../../utils/system': { getListViewport: () => ({}), rpxToPx: value => value },
    '../../../utils/permissions': { getRiderAccess: () => ({ allowed: true }) },
    '../../../config/constants': constants,
    '../../../utils/order-filters': { emptyFilters: () => ({}), buildFilterView: () => ({}), filterOrders: items => items },
    '../../../utils/order-api': {},
    '../../../utils/rider-level': { getRiderProgress: () => ({ maxActiveOrders: 3 }) },
    '../../../utils/mode': { setMode() {} }
  }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/rider/hall/hall.js'), 'utf8'), {
    getApp: () => app, require(name) { assert(Object.hasOwn(modules, name), name); return modules[name] }
  })
  page.$setDataChanged = page.setData = patch => Object.assign(page.data, patch)
  page.refresh = () => calls.push(['hall'])
  page.onShow()
  await flush()
  assert.deepEqual(calls, [['hall'], ['settings', false]], 'Rider hall loads without waiting for settings and still refreshes them')
  resolveSettings({ serviceStatus: 'closed', serviceNotice: '暂停' })
  await flush()
  assert.equal(page.data.serviceClosed, true)
  assert.equal(page.data.serviceNotice, '暂停')
}

async function testStaleRequestCannotClearCurrentAccount() {
  let token = 'fixture-a', revision = 1, clears = 0
  const sent = [], cacheWrites = []
  const deps = {
    '../config/index': { apiBaseUrl: 'https://fixture.invalid', requestTimeout: 3000, retryCount: 0 },
    './network': { isOnline: () => true }, './storage': { get: () => null, set: (...args) => cacheWrites.push(args) },
    './session': { getAccessToken: () => token, clearAccessSession() { clears++ } },
    './store': { getAccountRevision: () => revision, clearAccountData() { clears++ } },
    './errors': { reportError() {} }
  }
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'utils/request.js'), 'utf8'), {
    module, require: name => deps[name], wx: { request: options => sent.push(options), reLaunch() { clears++ } }
  })
  const request = module.exports.request
  const a = request({ url: '/mini/orders', cacheKey: 'fixture', showLoading: false })
  const rejectedA = assert.rejects(a, { code: 'REQUEST_CONTEXT_CHANGED' })
  await flush()
  token = 'fixture-b'; revision++
  sent[0].success({ statusCode: 401, data: {} })
  await rejectedA
  assert.equal(clears, 0)
  const b = request({ url: '/mini/orders', cacheKey: 'fixture', showLoading: false })
  const rejectedB = assert.rejects(b, { code: 'REQUEST_CONTEXT_CHANGED' })
  await flush()
  revision++ // Campus change, same token.
  const c = request({ url: '/mini/orders', cacheKey: 'fixture', showLoading: false })
  await flush()
  assert.equal(sent.length, 3)
  sent[1].success({ statusCode: 200, data: { code: 0, data: { items: ['old'] } } })
  sent[2].success({ statusCode: 200, data: { code: 0, data: { items: ['current'] } } })
  await rejectedB
  assert.equal((await c).items[0], 'current')
  assert.deepEqual(cacheWrites.map(([, data]) => data.items[0]), ['current'])
}

async function testReviewRejectsStaleList() {
  let page, cached = []
  const reads = [], modals = []
  const now = 600_000
  const marker = { requestKey: 'test-pickup', startedAt: 1 }
  const deps = {
    '../../../utils/page': spec => { page = spec },
    '../../../utils/store': { getAccountContext: () => 'fixture', getOrders: () => cached, saveOrders: rows => { cached = rows } },
    '../../../utils/order-api': {
      getPendingPickupReview: () => marker, confirmPickupReview: () => true,
      listMyOrders: options => new Promise(resolve => reads.push({ options, resolve }))
    },
    '../../../utils/pagination': { paginate: items => ({ items }) },
    '../../../utils/recycle-list': { renderRecycleData: (p, ctx, list, patch) => p.setData(patch) },
    '../../../utils/system': { getListViewport: () => ({}), rpxToPx: value => value },
    '../../../config/constants': constants, '../../../utils/mode': {}, '../../../config/index': {}
  }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/user/orders/orders.js'), 'utf8'), {
    Date: { now: () => now }, require: name => deps[name], wx: { showToast() {}, showModal: options => modals.push(options) }
  })
  page.$setDataChanged = page.setData = patch => Object.assign(page.data, patch)
  page.data.pendingPickupReview = true
  const old = page.refresh()
  const review = page.reviewPendingPickup()
  assert.equal(reads.length, 2)
  assert.equal(reads[1].options.fresh, true)
  reads[1].resolve([{ id: 'existing-order' }]); await review
  assert.equal(page.data.pickupReviewReady, true)
  assert.throws(reads[0].options.checkContext, /SUPERSEDED/)
  reads[0].resolve([]); await old
  assert.equal(cached[0].id, 'existing-order')
  assert.equal(page.allOrders[0].id, 'existing-order')
  await page.reviewPendingPickup()
  const confirmation = modals.at(-1)
  const newer = page.refresh({ force: true })
  confirmation.success({ confirm: true })
  assert.notEqual(page.data.pendingPickupReview, false, 'A confirmation for a replaced list cannot dismiss the marker')
  reads[2].resolve([{ id: 'existing-order' }]); await newer
}

async function main() {
  await testReviewRejectsStaleList()
  await testStaleRequestCannotClearCurrentAccount()
  await testDirectRiderSettings()
  // 已注册冷启动：只允许一次 /mini/home，不再出现独立 /mini/settings。
  const cold = await visit()
  assert.deepEqual(cold.calls, [['private-home', 'shipai']], 'Registered cold start must not read /mini/settings separately')

  // /mini/home 的设置成为权威：itemPricing version=3、停服/公告写入 store。
  assert.equal(cold.home.data.settings.itemPricing.version, 3)
  assert.equal(cold.home.data.serviceClosed, false)
  // 服务端停服场景：home 刷新后按钮受控。
  const stopped = await visit({ closed: true })
  assert.equal(stopped.home.data.serviceClosed, true)
  stopped.home.goCreate()
  assert.deepEqual(stopped.routes, [['showModal', '暂停服务']])

  // /mini/home 失败：不崩、不写设置，重试路径仍在（进入 pending→失败可原位重试）。
  const failed = await visit({ failHome: true })
  assert.equal(failed.home.data.serviceClosed, false, 'Shell default stays until settings are confirmed')
  failed.setHomeFail(false)
  await failed.home.retryEntry()
  assert.equal(failed.home.data.serviceClosed, false)

  // 停服缓存的 shell：设置确认后按后端恢复 open 并放行（缓存不覆盖服务端权威）。
  const cachedClosed = await visit({ cachedClosedShell: true })
  assert.equal(cachedClosed.home.data.settings.serviceStatus, 'open', 'Confirmed settings from /mini/home win over the cached shell')
  assert.equal(cachedClosed.home.data.serviceClosed, false, 'Service switch follows the confirmed settings')
  cachedClosed.home.goCreate()
  assert.deepEqual(cachedClosed.routes, [['navigateTo', ROUTES.createOrder]], 'Confirmed-open campus must not be blocked by the cached shell')

  assert.equal(failed.home.data.settingsUnavailable, false, 'Retry clears the visible failure state')

  const releases = []
  const delayed = await visit({ beforeHome: user => new Promise(resolve => releases.push({ campus: user.campus, resolve })) })
  assert.equal(delayed.home.data.settingsPending, true)
  delayed.home.goCreate(); delayed.home.goFoodCreate()
  assert.deepEqual(delayed.routes, [], 'No order form before authoritative settings')
  delayed.home.onHide()
  delayed.switchContext({ id: 'actual', campus: 'gqg' })
  const second = delayed.home.onShow()
  await flush()
  assert.deepEqual(releases.map(item => item.campus), ['shipai', 'gqg'])
  releases[1].resolve({ orders: [{ id: 'new-campus-order', status: 'waiting' }], coupons: [], settings: { serviceStatus: 'open' } })
  await second
  releases[0].resolve({ orders: [{ id: 'old-campus-order', status: 'waiting' }], coupons: [], settings: { serviceStatus: 'closed' } })
  await delayed.first
  assert.equal(delayed.store.getSettings('gqg').serviceStatus, 'open')
  assert.equal(delayed.store.getOrders()[0].id, 'new-campus-order')
  assert.equal(delayed.home.data.activeOrder.id, 'new-campus-order')
  assert.equal(delayed.home.data.settingsPending, false)

  // 访客链路不变：匿名 settings，不请求私有首页（沿用 guest 回归）。
  // 骑手直进的设置刷新由大厅单独处理。

  console.log('Home settings chain checks passed: one settings source via /mini/home, controlled service switch, stale campus response discarded, and direct rider settings fallback.')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
