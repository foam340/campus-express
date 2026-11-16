-- 外卖代取（food）业务接入：orders 增加 order_type 与外卖专用字段。
-- 旧订单/旧请求默认 express；food_* 字段仅外卖单使用，快递单为 NULL。
-- 外卖单必填列填值约定（见方案 §3.1）：urgency='today'、pricing_model='food_v1'、pieces=1、
--   is_large=0、pickup_scope=NULL、pickup_station=NULL、item_details_json=NULL、item_subtotal=0、
--   bundle_discount=0、urgency_fee=0、door_fee=0、no_upstairs=0。
-- ⚠️ 一次性迁移，别重复跑。执行前已备份 orders（shared/backups/orders-pre-food-20261115.sql）。

SET NAMES utf8mb4;
SET time_zone = '+00:00';

ALTER TABLE orders
  ADD COLUMN order_type ENUM('express','food') NOT NULL DEFAULT 'express' AFTER pricing_version,
  ADD COLUMN food_pickup_point VARCHAR(32) NULL AFTER order_type,
  ADD COLUMN food_pickup_location VARCHAR(100) NULL AFTER food_pickup_point,
  ADD COLUMN food_pickup_code VARCHAR(50) NULL AFTER food_pickup_location,
  ADD COLUMN food_merchant_name VARCHAR(40) NULL AFTER food_pickup_code,
  ADD COLUMN food_base_fee DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER food_merchant_name;
