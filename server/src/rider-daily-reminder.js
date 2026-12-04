// 每晚北京时间 21:00 提醒仍有未送达任务的骑手；每日每骑手一次，记录跨进程重启保留。
const { pool } = require('./db')
const config = require('./config')
const { sendRiderDailyReminderEmail } = require('./urgent-email')

const DAILY_REMINDER_SCAN_INTERVAL_MS = 60 * 1000
const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

function buildDailyReminderEmail(day, orders) {
  const foodCount = orders.filter(order => order.order_type === 'food').length
  const expressCount = orders.length - foodCount
  return {
    subject: `[校园递小帮] 晚间提醒：你还有 ${orders.length} 笔订单未送达`,
    text: [
      `这是 ${day} 北京时间 21:00 的配送提醒。`,
      `你手上还有 ${orders.length} 笔订单未送达（快递 ${expressCount} 笔、外卖 ${foodCount} 笔）。`,
      '',
      '请打开小程序「我的任务」查看，及时完成配送并上传送达凭证。',
      '如遇到无法继续配送等问题，请及时联系用户或客服处理。',
      '已送达但尚待用户确认的订单不计入本次提醒。',
      '',
      '订单情况以小程序最新状态为准；如你刚刚完成配送，请忽略此提醒。'
    ].join('\n')
  }
}

function safeErrorCode(error) {
  return String(error && (error.code || error.name) || 'EMAIL_ERROR').replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 80)
}

async function finishReminder(riderId, day, status, code, count = 0) {
  await pool.execute(
    `UPDATE rider_daily_reminders
        SET status = ?, order_count = ?, result_code = ?,
            sent_at = CASE WHEN ? = 'sent' THEN UTC_TIMESTAMP() ELSE NULL END,
            updated_at = UTC_TIMESTAMP()
      WHERE rider_id = ? AND reminder_date = ? AND status = 'processing'`,
    [status, count, String(code || '').slice(0, 80), status, riderId, day]
  )
}

async function processRiderDailyReminders() {
  if (!config.urgentEmail.enabled) return { disabled: true, processed: 0 }
  // SMTP 已被接受但进程中断时结果无法确定，不自动重发。
  await pool.execute(
    `UPDATE rider_daily_reminders SET status = 'unknown', result_code = 'PROCESS_INTERRUPTED', updated_at = UTC_TIMESTAMP()
      WHERE status = 'processing' AND created_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 15 MINUTE)`
  )
  // 时间由数据库统一给出，避免服务器 TZ、mysql2 DATETIME 解析和多实例时钟差异。
  const [clockRows] = await pool.query(
    `SELECT DATE_FORMAT(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR), '%Y-%m-%d') AS reminder_date,
            HOUR(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR)) * 60
              + MINUTE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR)) AS cn_minutes`
  )
  const clock = clockRows[0]
  if (!clock || Number(clock.cn_minutes) < 21 * 60 || Number(clock.cn_minutes) >= 21 * 60 + 10) {
    return { disabled: false, processed: 0 }
  }
  const day = clock.reminder_date
  // 不限制下单日期：之前遗留的未送达单也需要提醒。暂停接新单不影响已有配送任务。
  // suspended 骑手若仍持有任务也需提醒，不能因暂停接单资格而漏掉履约提醒。
  const [riders] = await pool.execute(
    `SELECT DISTINCT r.id
       FROM riders r
       JOIN orders o ON o.rider_id = r.id AND o.campus = r.campus
      WHERE o.status IN ('accepted', 'picked', 'delivering')
        AND o.accepted_at <= CONCAT(?, ' 13:00:00')
        AND r.email IS NOT NULL AND TRIM(r.email) <> ''
        AND NOT EXISTS (SELECT 1 FROM rider_daily_reminders n WHERE n.rider_id = r.id AND n.reminder_date = ?)
      ORDER BY r.id`,
    [day, day]
  )
  let processed = 0
  for (const rider of riders) {
    try {
      // 唯一键先占位再发送：并行扫描/进程重启也不能重复领取。同日不重试发送。
      const [claim] = await pool.execute(
        `INSERT IGNORE INTO rider_daily_reminders (rider_id, reminder_date, status, created_at, updated_at)
         SELECT ?, ?, 'processing', UTC_TIMESTAMP(), UTC_TIMESTAMP()
          WHERE UTC_TIMESTAMP() >= CONCAT(?, ' 13:00:00') AND UTC_TIMESTAMP() < CONCAT(?, ' 13:10:00')`,
        [rider.id, day, day, day]
      )
      if (Number(claim.affectedRows) !== 1) continue
      // 逐人发送前重新读取：已送达、取消、转出的任务不再计入。
      const [orders] = await pool.execute(
        `SELECT o.id, o.order_type, r.email
           FROM orders o
           JOIN riders r ON r.id = o.rider_id AND r.campus = o.campus
          WHERE r.id = ? AND o.status IN ('accepted', 'picked', 'delivering')
            AND o.accepted_at <= CONCAT(?, ' 13:00:00')
            AND UTC_TIMESTAMP() >= CONCAT(?, ' 13:00:00') AND UTC_TIMESTAMP() < CONCAT(?, ' 13:10:00')
          ORDER BY o.id`,
        [rider.id, day, day, day]
      )
      const email = String(orders[0] && orders[0].email || '').trim()
      if (!orders.length || email.length > 254 || !EMAIL_PATTERN.test(email)) {
        await finishReminder(rider.id, day, 'skipped', orders.length ? 'INVALID_EMAIL' : 'NO_ELIGIBLE_ORDERS')
        continue
      }
      let result
      try {
        result = await sendRiderDailyReminderEmail(email, buildDailyReminderEmail(day, orders))
      } catch (error) {
        // 超时/连接断开不能证明未投递；不自动重试，以免骑手重复收到。
        await finishReminder(rider.id, day, 'unknown', safeErrorCode(error), orders.length)
        console.error(JSON.stringify({ level: 'error', message: 'daily rider reminder result unknown', rider_id: rider.id, day, error_code: safeErrorCode(error) }))
        processed += 1
        continue
      }
      await finishReminder(rider.id, day, result.ok ? 'sent' : 'failed', result.code, orders.length)
      console.log(JSON.stringify({ level: result.ok ? 'info' : 'warn', message: 'daily rider reminder finished', rider_id: rider.id, day, order_count: orders.length, provider_code: result.code }))
      processed += 1
    } catch (error) {
      // 单个骑手或结果落库失败不阻塞后续骑手；已经占位的任务不再次发送。
      console.error(JSON.stringify({ level: 'error', message: 'daily rider reminder failed', rider_id: rider.id, day, error_code: safeErrorCode(error) }))
    }
  }
  return { disabled: false, processed }
}

function scheduleRiderDailyReminders() {
  if (!config.urgentEmail.enabled) return
  const run = async () => {
    try {
      await processRiderDailyReminders()
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', message: 'daily rider reminder sweep failed', error_code: safeErrorCode(error) }))
    }
    // 对齐下一分钟，避免固定 24 小时计时的漂移；启动时也检查一次补发窗口。
    const timer = setTimeout(run, DAILY_REMINDER_SCAN_INTERVAL_MS - Date.now() % DAILY_REMINDER_SCAN_INTERVAL_MS)
    timer.unref()
  }
  void run()
}

module.exports = { DAILY_REMINDER_SCAN_INTERVAL_MS, buildDailyReminderEmail, processRiderDailyReminders, scheduleRiderDailyReminders }
