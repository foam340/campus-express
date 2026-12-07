const createPage = require('../../../utils/page')
const store = require('../../../utils/store')
const orderApi = require('../../../utils/order-api')
const { paginate } = require('../../../utils/pagination')
const { createRecycleList, replaceRecycleData, renderRecycleData } = require('../../../utils/recycle-list')
const { getListViewport, rpxToPx } = require('../../../utils/system')
const { ROUTES } = require('../../../config/constants')
const modeStore = require('../../../utils/mode')
const { wechatDirectPay } = require('../../../config/index')

const ORDERS_FRESH_MS = 5 * 1000

// 悬浮导航顶边上移 48rpx，另留 16rpx 间距；JS 高度和 WXSS 必须一起调整。
const viewport = getListViewport(284)
const itemHeight = rpxToPx(310, viewport.windowWidth)
const itemGap = rpxToPx(20, viewport.windowWidth)

createPage({
  data: {
    filter: 'all', recycleOrders: [], listTotal: 0, loading: true, hasMore: false,
    listWidth: viewport.width, listHeight: viewport.height, listItemHeight: itemHeight, listItemGap: itemGap,
    needLogin: false, pendingPickupReview: false, pickupReviewReady: false
  },
  onReady() {
    this.recycleContext = createRecycleList({
      page: this,
      id: 'userOrderRecycle',
      dataKey: 'recycleOrders',
      width: viewport.width,
      itemHeight
    })
    replaceRecycleData(this.recycleContext, this.pendingOrders)
  },
  onShow() {
    modeStore.setMode('user')
    if (wechatDirectPay) {
      const app = getApp()
      return Promise.resolve(app && (app.entryReady || app.authReady)).then(() => this.showOrders())
    }
    return this.showOrders()
  },
  showOrders() {
    if (!store.isRegistrationComplete()) {
      this.allOrders = []
      this.applyFilter(this.data.filter, true)
      this.$setDataChanged({ needLogin: true, loading: false })
      return
    }
    this.pickupReviewSnapshot = null
    this.$setDataChanged({ needLogin: false, pendingPickupReview: !!orderApi.getPendingPickupReview(), pickupReviewReady: false })
    this.refresh()
  },
  refresh(options = {}) {
    const context = store.getAccountContext()
    if (this.listContext !== context) {
      this.listContext = context
      this.ordersRefreshTask = null
      this.ordersRefreshedAt = 0
      this.currentPage = 1
    }
    const current = () => !this.__pageUnloaded && store.getAccountContext() === context

    const resetPage = options.resetPage === true || !this.currentPage
    const orders = store.getOrders()
    this.allOrders = orders
    this.applyFilter(this.data.filter, resetPage)
    if (options.force !== true && this.ordersRefreshedAt && Date.now() - this.ordersRefreshedAt < ORDERS_FRESH_MS) return Promise.resolve()
    if (this.reviewingPickup) return Promise.resolve()
    if (this.ordersRefreshTask) return this.ordersRefreshTask
    const sequence = this.nextOrdersSequence()
    const checkContext = () => { if (!current() || this.ordersSequence !== sequence) throw new Error('ORDERS_LIST_SUPERSEDED') }
    this.pickupReviewSnapshot = null
    this.$setDataChanged({ pickupReviewReady: false })
    const task = orderApi.listMyOrders({ checkContext }).then(items => {
      if (!current() || this.ordersSequence !== sequence) return
      store.saveOrders(items)
      this.allOrders = items
      this.ordersRefreshedAt = Date.now()
      this.applyFilter(this.data.filter, resetPage)
    }).catch(() => {}).finally(() => { if (this.ordersRefreshTask === task) this.ordersRefreshTask = null })
    this.ordersRefreshTask = task
    return task
  },
  nextOrdersSequence() {
    this.ordersSequence = (this.ordersSequence || 0) + 1
    return this.ordersSequence
  },
  async reviewPendingPickup() {
    if (this.reviewingPickup) return
    const pending = orderApi.getPendingPickupReview()
    if (!pending) { this.$setDataChanged({ pendingPickupReview: false, pickupReviewReady: false }); return }
    const context = store.getAccountContext()
    const current = () => !this.__pageUnloaded && store.getAccountContext() === context
    if (this.pickupReviewSnapshot?.context === context && this.pickupReviewSnapshot.requestKey === pending.requestKey &&
        this.pickupReviewSnapshot.sequence === this.ordersSequence) {
      const snapshot = this.pickupReviewSnapshot
      wx.showModal({ title: '确认核对完成', content: '请确认已检查订单列表：已有对应订单就继续处理原单；确实没有时再重新下单。',
        confirmText: '已核对', cancelText: '继续查看', success: result => {
          if (result.confirm && current() && snapshot === this.pickupReviewSnapshot && snapshot.sequence === this.ordersSequence && orderApi.confirmPickupReview(pending.requestKey)) {
            this.pickupReviewSnapshot = null
            this.$setDataChanged({ pendingPickupReview: false, pickupReviewReady: false })
          }
        } })
      return
    }
    const eligibleBeforeRequest = Date.now() - pending.startedAt >= 5 * 60 * 1000
    const sequence = this.nextOrdersSequence()
    this.ordersRefreshTask = null
    this.reviewingPickup = true
    try {
      const items = await orderApi.listMyOrders({ fresh: true })
      if (!current() || this.ordersSequence !== sequence) return
      store.saveOrders(items)
      this.allOrders = items
      this.applyFilter('all', true)
      if (!eligibleBeforeRequest) {
        wx.showModal({ title: '已刷新订单', content: '请核对最新订单。上次请求仍可能在处理中，提交满 5 分钟后可重新核对并解除保护。', showCancel: false })
        return
      }
      this.pickupReviewSnapshot = { context, requestKey: pending.requestKey, sequence }
      this.$setDataChanged({ pickupReviewReady: true })
      wx.showToast({ title: '请先查看订单列表', icon: 'none' })
    } catch (_) {
      if (current()) wx.showToast({ title: '无法刷新订单，请稍后再试', icon: 'none' })
    } finally { this.reviewingPickup = false }
  },
  filterOrders(filter) {
    const orders = Array.isArray(this.allOrders) ? this.allOrders : []
    if (filter === 'active') return orders.filter(item => !['completed', 'cancelled'].includes(item.status))
    if (filter === 'done') return orders.filter(item => item.status === 'completed')
    if (filter === 'after') return orders.filter(item => ['cancelled', 'disputed'].includes(item.status))
    return orders
  },
  applyFilter(filter, resetPage) {
    this.filteredOrders = this.filterOrders(filter)
    this.currentPage = resetPage ? 1 : (this.currentPage || 1)
    const result = paginate(this.filteredOrders, this.currentPage, 20)
    this.pendingOrders = result.items
    renderRecycleData(this, this.recycleContext, result.items, {
      filter, listTotal: result.items.length, hasMore: result.hasMore, loading: false
    })
  },
  setFilter(event) { this.applyFilter(event.currentTarget.dataset.value || 'all', true) },
  loadMore() {
    if (!this.data.hasMore) return
    this.currentPage += 1
    this.applyFilter(this.data.filter, false)
  },
  onPullDownRefresh() {
    if (wechatDirectPay && !store.isRegistrationComplete()) return wx.stopPullDownRefresh()
    this.refresh({ resetPage: true, force: true }).finally(() => wx.stopPullDownRefresh())
  },
  openOrder(event) {
    const id = event.detail && event.detail.id
    if (id) wx.navigateTo({ url: `${ROUTES.orderDetail}?id=${encodeURIComponent(id)}&role=user` })
  },
  goLogin() {
    if (wechatDirectPay) return wx.navigateTo({ url: ROUTES.welcome + '?next=orders' })
    wx.reLaunch({ url: ROUTES.welcome })
  }
})
