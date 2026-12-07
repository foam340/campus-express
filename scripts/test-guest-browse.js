const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const constants = require('../config/constants')
const { ROUTES } = constants
const root = path.resolve(__dirname, '..')
const flush = () => new Promise(resolve => setImmediate(resolve))

async function visit({ direct = true, enabled = true, campus, staleCampus, authUnknown = false, unavailable = false, rider = false, closed = false, beforeReady } = {}) {
  const calls = [], routes = [], settings = new Map()
  let user = staleCampus ? { id: 'cached', campus: staleCampus } : null
  let mode = rider ? 'rider' : 'user'
  let app, home, elapsed = 0
  const timers = []
  const advance = ms => {
    elapsed += ms
    for (const timer of timers) {
      if (timer.at > elapsed || timer.fired) continue
      timer.fired = true
      timer.callback()
    }
  }
  const store = {
    ensureDemoData() {}, getUser: () => user, isRegistrationComplete: () => !!user,
    getSettings: id => settings.get(id || user?.campus || 'nanhai') || {},
    setSettings(data, id) { settings.set(id || user?.campus || 'nanhai', data); return data },
    completeRegistration(data) { user = data; return data },
    clearAccountData() { user = null }, getOrders: () => [], saveOrders() {}
  }
  const api = {
    getMiniSettings: async id => {
      calls.push(['settings', id]); if (unavailable) throw new Error('offline')
      return { newAppGuestBrowse: enabled, serviceStatus: closed ? 'closed' : 'open', itemPricing: { small: { campus: 1.25 } } }
    },
    getHomeOverview: async () => { calls.push(['private-home', user?.campus]); return { orders: [], settings: { serviceStatus: closed ? 'closed' : 'open', itemPricing: { small: { campus: 1.25 } } }, coupons: [] } }
  }
  const wx = Object.fromEntries(['reLaunch', 'switchTab', 'navigateTo', 'showModal'].map(k => [k, args => routes.push([k, args.url || args.title])]))
  wx.getStorageSync = () => 0
  const globals = { wx, getApp: () => app, getCurrentPages: () => [{ route: ROUTES.home.slice(1) }], clearTimeout, setTimeout, App: spec => { app = spec } }
  function load(file, dependencies) {
    vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), { ...globals, require(name) {
      assert(Object.hasOwn(dependencies, name), `Unexpected dependency ${name}`); return dependencies[name]
    } }, { filename: file })
  }
  const build = { wechatDirectPay: direct }
  load('app.js', {
    './utils/store': store, './utils/state': { setState() {} }, './utils/storage': { set() {}, clearExpired() {} },
    './utils/network': { initNetworkMonitoring() {}, stopNetworkMonitoring() {} }, './utils/preload': { primeSettings() {} },
    './utils/mini-auth': { bootstrap: async data => {
      calls.push(['bootstrap', data?.campus || null])
      if (beforeReady) await beforeReady({ home, routes, calls, advance })
      if (authUnknown) return null
      return campus ? { registered: true, user: { id: 'actual', campus, name: '同学', riderApproved: rider } } : { registered: false }
    } }, './utils/order-api': api, './utils/errors': { reportError: () => assert.fail('Unexpected app error') },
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
    '../../../config/constants': constants, '../../../utils/mode': { getMode: () => mode, setMode: next => { mode = next } }, '../../../config/index': build
  })
  app.onLaunch(); app.onShow(); home.onShow()
  await (app.entryReady || app.authReady); await flush(); await home.homeRefreshTask?.promise; await flush(); app.onHide()
  return { calls, routes, home, user, advance, restoreSettings: () => { unavailable = false } }
}

async function main() {
  const fast = await visit({ campus: 'shipai' })
  fast.advance(500)
  assert.equal(fast.home.data.entryHint, false, 'A finished request never displays a late hint')
  const slow = await visit({ campus: 'shipai', staleCampus: 'nanhai', beforeReady: async ({ home, routes, calls, advance }) => {
    await flush()
    assert.equal(home.data.entryPending, true)
    assert.equal(home.data.user.id, undefined, 'The initial shell must not expose cached account data')
    advance(299)
    assert.equal(home.data.entryHint, false)
    advance(1)
    assert.equal(home.data.entryHint, true)
    home.goCreate(); home.goFoodCreate()
    assert.deepEqual(routes, [], 'Pending taps must not start an order or registration')
    assert(!calls.some(([kind]) => kind === 'private-home'))
  } })
  assert.equal(slow.home.data.entryPending, false)
  assert.equal(slow.home.data.entryHint, false)
  assert.equal(slow.home.data.user.campus, 'shipai')
  slow.home.goCreate()
  assert.deepEqual(slow.routes, [['navigateTo', ROUTES.createOrder]])

  const guest = await visit({ staleCampus: 'shipai' })
  assert.deepEqual(guest.calls, [['bootstrap', null], ['settings', 'nanhai']])
  assert.equal(guest.home.data.guest, true)
  assert.equal(guest.home.data.guestSmallPrice, '1.25')
  assert.equal(guest.user, null, 'Browsing does not register or assign a campus')
  assert.deepEqual(guest.routes, [])
  guest.home.goSample(); guest.home.goCreate(); guest.home.goFoodCreate()
  assert.deepEqual(guest.routes, [['navigateTo', ROUTES.samplePickup], ['navigateTo', ROUTES.welcome + '?next=express'], ['navigateTo', ROUTES.welcome + '?next=food']])
  for (const campus of constants.CAMPUSES) {
    const old = await visit({ campus, staleCampus: 'nanhai' })
    assert.equal(old.user.campus, campus)
    assert.equal(old.home.data.guest, false)
    // P1：已注册用户不再先串行读 /mini/settings，设置随 /mini/home 一起刷新。
    assert.deepEqual(old.calls, [['bootstrap', null], ['private-home', campus]])
    assert.deepEqual(old.routes, [])
  }
  const rider = await visit({ campus: 'shipai', rider: true })
  assert.deepEqual(rider.routes, [['switchTab', ROUTES.riderHall]])
  const stopped = await visit({ closed: true }); stopped.home.goCreate()
  assert.deepEqual(stopped.routes, [['showModal', '暂停服务']])
  const offline = await visit({ unavailable: true })
  assert.equal(offline.home.data.entryUnavailable, true)
  assert.deepEqual(offline.routes, [])
  offline.restoreSettings()
  await offline.home.goCreate()
  assert.equal(offline.home.data.entryUnavailable, false)
  assert.equal(offline.home.data.entryPending, false)
  assert.equal(offline.home.data.guest, true)
  assert.deepEqual(offline.routes, [], 'Retry must not start an order automatically')
  for (const variants of [{ enabled: false }, { direct: false }, { authUnknown: true }]) {
    const disabled = await visit(variants)
    assert.equal(disabled.home.data.guest, false)
    assert(disabled.routes.some(([action, page]) => action === 'reLaunch' && page === ROUTES.welcome))
    assert(!disabled.calls.some(([kind]) => kind === 'private-home'))
  }
  console.log('Guest browsing checks passed: new visitors default to Nanhai, existing campus and rider entry are preserved, private data stays gated.')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
