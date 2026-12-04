-- 每晚 21:00 骑手未送达提醒；仅新增提醒记录表，不更改订单数据。
-- 一次性迁移，执行前按发布流程备份数据库；已执行后勿重跑。
SET NAMES utf8mb4;
SET time_zone = '+00:00';

CREATE TABLE IF NOT EXISTS rider_daily_reminders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  rider_id BIGINT UNSIGNED NOT NULL,
  reminder_date DATE NOT NULL COMMENT '北京时间的提醒日期',
  status ENUM('processing','sent','skipped','unknown','failed') NOT NULL,
  order_count INT UNSIGNED NOT NULL DEFAULT 0,
  result_code VARCHAR(80) NOT NULL DEFAULT '',
  sent_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_rider_daily_reminder (rider_id, reminder_date),
  KEY idx_rider_daily_reminders_status_created (status, created_at),
  CONSTRAINT fk_rider_daily_reminders_rider FOREIGN KEY (rider_id) REFERENCES riders(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
