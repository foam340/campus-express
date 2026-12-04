const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const root = path.resolve(__dirname, '..')
const constants = require('../config/constants')
const { ROUTES } = constants
const approved = { id: '2', name: 'Rider', campus: 'gqg', riderStatus: 'approved', riderApproved: true }
const pending = { ...approved, riderStatus: 'pending', riderApproved: false }

function harness(file, initial, direct = true) {
  let page, user = initial, resolve, calls = 0, mode = 'user'
  const nav = []
  const store = { getUser: () => user, setUser: data => (user = data), isRegistrationComplete: () => !!user, getSettings: () => ({}) }
  const deps = {
    page: spec => { page = spec; page.setData = page.$setDataChanged = data => Object.assign(page.data, data) },
    store, constants, index: { wechatDirectPay: direct }, 'rider-rules': {}, validators: {},
    permissions: require('../utils/permissions'), 'rider-level': require('../utils/rider-level'),
    theme: { getPreference: () => 'system' }, mode: { getMode: () => mode, setMode: next => { mode = next } },
    'order-api': { listCoupons: async () => [], getCurrentUser: () => { calls++; return new Promise(r => { resolve = r }) } }
  }
  const context = { require: id => deps[id.split('/').at(-1)], getApp: () => ({}), wx: {
    navigateTo: ({ url }) => nav.push(url), switchTab: ({ url }) => nav.push(url)
  } }
  vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file })
  return { page, store, nav, calls: () => calls, reply: data => resolve(data) }
}

async function main() {
  const profile = 'pages/user/profile/profile.js'
  const h = harness(profile, pending)
  const view = h.page.refreshProfile()
  const tap = h.page.switchRider()
  assert.equal(h.calls(), 1, 'Opening the view and tapping while the query is in flight share a request')
  h.reply(approved)
  await Promise.all([view, tap])
  assert.equal(h.page.data.user.riderApproved, true)
  assert.deepEqual(h.nav, [ROUTES.riderHall])
  const stale = h.page.switchRider()
  h.reply({ ...approved, riderApproved: false, riderStatus: 'suspended' })
  await stale
  assert.deepEqual(h.nav, [ROUTES.riderHall, ROUTES.riderApply])

  const apply = harness('packages/account/rider-apply/rider-apply.js', pending)
  apply.page.onLoad()
  const refresh = apply.page.onShow()
  apply.reply(approved)
  await refresh
  assert.equal(apply.page.data.user.riderApproved, true)
  const switched = apply.page.onShow()
  const other = { ...pending, id: '3' }
  apply.store.setUser(other)
  apply.reply(approved)
  await switched
  assert.equal(apply.store.getUser(), other)

  for (const [user, direct] of [[null, true], [pending, false]]) {
    const h = harness(profile, user, direct)
    await h.page.refreshProfile()
    assert.equal(h.calls(), 0)
  }
  console.log('Rider status refresh checks passed: approval, suspension, shared pending request, stale account responses, guest and old client.')
}
main().catch(e => { console.error(e); process.exitCode = 1 })
