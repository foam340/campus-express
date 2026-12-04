-- 部署双账号支付代码前执行一次；旧订单 NULL 继续归原账号，不批量改历史数据。
SET NAMES utf8mb4;

ALTER TABLE orders
  ADD COLUMN payment_account ENUM('legacy','sole_proprietor') NULL COMMENT 'XorPay 签单账号，NULL 为历史旧账号' AFTER payment_aoid,
  ADD COLUMN payment_method ENUM('native','cashier') NOT NULL DEFAULT 'native' AFTER payment_account;
