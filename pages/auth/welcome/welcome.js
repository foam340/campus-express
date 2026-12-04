const createPage = require('../../../utils/page')
const store = require('../../../utils/store')
const validators = require('../../../utils/validators')
const miniAuth = require('../../../utils/mini-auth')
const modeStore = require('../../../utils/mode')
const { wechatDirectPay } = require('../../../config/index')
const { ROUTES, DORM_BUILDINGS, DORM_BUILDING_LABELS, CAMPUSES, CAMPUS_LABELS, getDormBuildings, getDormBuildingLabels, getCampusConfig } = require('../../../config/constants')

createPage({
  data: {
    name: '',
    phone: '',
    room: '',
    agreed: false,
    submitting: false,
    authenticating: true,
    canBrowse: false,
    buildings: DORM_BUILDINGS,
    buildingLabels: DORM_BUILDING_LABELS,
    buildingIndex: 0,
    campuses: ['', ...CAMPUSES],
    campusLabels: ['请选择校区', ...CAMPUS_LABELS],
    campusIndex: 0,
    campus: '',
    roomRule: 'numeric'
  },
  onLoad(query = {}) {
    this.next = wechatDirectPay ? String(query.next || '') : ''
    const app = getApp()
    this.setData({ canBrowse: !!(wechatDirectPay && app && app.guestBrowseEnabled) })
    this.form = { name:'', phone:'', room:'', address:'' }
    // 预填已缓存用户的校区：老用户重新注册时默认显示自己的校区，避免被默认「南海」误改
    const cachedUser = store.getUser()
    if (cachedUser && cachedUser.campus) {
      const idx = this.data.campuses.indexOf(cachedUser.campus)
      if (idx >= 0) this.setData({
        campusIndex: idx,
        campus: cachedUser.campus,
        buildings: getDormBuildings(cachedUser.campus),
        buildingLabels: getDormBuildingLabels(cachedUser.campus),
        buildingIndex: 0,
        roomRule: getCampusConfig(cachedUser.campus).roomRule
      })
    }
    const authentication = app && app.authReady ? app.authReady : miniAuth.bootstrap(null)
    Promise.resolve(authentication).then(async result => {
      if (result && result.registered && result.user) {
        const user = store.completeRegistration(result.user)
        if (this.next) return this.finishEntry(user)
        // 冷启动落点跟随上次模式：骑手且资格仍有效则直接回骑手大厅，否则回用户首页。
        // result.user 来自 /mini/auth/login，riderApproved 是服务端最新值，被撤资格的骑手此处为 false。
        const resumeRider = modeStore.getMode() === 'rider' && !!(user && user.riderApproved)
        modeStore.setMode(resumeRider ? 'rider' : 'user')
        wx.switchTab({ url: resumeRider ? ROUTES.riderHall : ROUTES.home })
        return
      }
      if (wechatDirectPay && app && result?.registered === false) {
        await app.entryReady
        if (!this.next && app.guestBrowseEnabled) return this.returnToBrowse()
        this.setData({ canBrowse: !!app.guestBrowseEnabled })
      }
      this.setData({ authenticating:false })
    }).catch(() => this.setData({ authenticating:false }))
  },
  finishEntry(user) {
    modeStore.setMode('user')
    const next = this.next
    if (next === 'orders') return wx.switchTab({ url: ROUTES.orders })
    if (next === 'profile') return wx.switchTab({ url: ROUTES.profile })
    if (next === 'express') return wx.redirectTo({ url: ROUTES.createOrder })
    if (next === 'food' && user.campus === 'nanhai') return wx.redirectTo({ url: ROUTES.foodCreate })
    if (next === 'rider') return wx.redirectTo({ url: ROUTES.riderApply })
    return wx.switchTab({ url: ROUTES.home })
  },
  returnToBrowse() { wx.switchTab({ url: ROUTES.home }) },
  inputName(event) { this.form.name = String(event.detail.value || '') },
  inputPhone(event) { this.form.phone = String(event.detail.value || '') },
  inputRoom(event) { this.form.room = String(event.detail.value || '') },
  chooseBuilding(event) { this.setData({ buildingIndex:Number(event.detail.value) || 0 }) },
  inputAddress(event) { this.form.address = String(event.detail.value || '') },
  chooseCampus(event) {
    const index = Number(event.detail.value) || 0
    const campus = this.data.campuses[index] || ''
    this.setData({
      campusIndex: index,
      campus,
      buildings: getDormBuildings(campus),
      buildingLabels: getDormBuildingLabels(campus),
      buildingIndex: 0,
      roomRule: getCampusConfig(campus).roomRule
    })
  },
  promptCampusSelection() {
    if (this.data.submitting || this.data.authenticating) return
    wx.showActionSheet({
      itemList: CAMPUS_LABELS,
      success: result => {
        const index = Number(result.tapIndex)
        if (!Number.isInteger(index) || index < 0 || index >= CAMPUSES.length) return
        this.chooseCampus({ detail: { value: index + 1 } })
        wx.showToast({ title: '已选校区，请核对宿舍楼后再次提交', icon: 'none', duration: 2500 })
      }
    })
  },
  toggleAgree() { this.setData({ agreed:!this.data.agreed }) },
  noop() {},
  showRulesTip() { wx.showToast({ title: '请在「我的」中查看服务规则与隐私说明', icon: 'none', duration: 2000 }) },
  showPrivacy() {
    if (wechatDirectPay && typeof wx.openPrivacyContract === 'function') {
      wx.openPrivacyContract({ fail: () => wx.showToast({ title: '隐私指引暂时无法打开', icon: 'none' }) })
    } else this.showRulesTip()
  },
  enter() {
    if (this.data.submitting || this.data.authenticating) return
    const campus = this.data.campuses[this.data.campusIndex] || ''
    if (!campus) {
      this.promptCampusSelection()
      return
    }
    const profile = {
      name: String(this.form.name || '').trim(),
      phone: String(this.form.phone || '').trim(),
      campus,
      building: this.data.buildings[this.data.buildingIndex] || '',
      room: String(this.form.room || '').trim(),
      address: ''
    }
    const error = validators.validateRegistration(profile)
    if (error) { wx.showToast({ title:error, icon:'none' }); return }
    if (!this.data.agreed) { wx.showToast({ title:'请先同意服务规则和隐私说明', icon:'none' }); return }
    this.setData({ submitting:true })
    miniAuth.register(profile).then(result => {
      const user = store.completeRegistration(result && result.user ? result.user : profile)
      if (!user) throw new Error('registration failed')
      this.setData({ submitting:false })
      this.finishEntry(user)
    }).catch(error => {
      this.setData({ submitting:false })
      wx.showToast({ title:String(error && error.message || '注册失败，请重试').slice(0,20), icon:'none' })
    })
  }
})
