-- 加列、扩展枚举；不合并身份、不回填订单。发布应用前执行一次。
SET NAMES utf8mb4;
ALTER TABLE users
  ADD COLUMN wechat_app_id VARCHAR(18) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' AFTER openid,
  ADD UNIQUE KEY uk_users_wechat_identity (openid, wechat_app_id),
  DROP INDEX uk_users_openid;
ALTER TABLE orders
  MODIFY payment_account ENUM('legacy','sole_proprietor','wechat_pay') NULL COMMENT '签单账号，NULL 为历史旧账号',
  MODIFY payment_method ENUM('native','cashier','jsapi') NOT NULL DEFAULT 'native',
  ADD COLUMN payment_merchant_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER payment_method,
  ADD COLUMN payment_closed_at DATETIME NULL AFTER payment_merchant_id,
  ADD KEY idx_orders_wechat_close (payment_account, status, payment_merchant_id, payment_closed_at, cancelled_at);
