-- Add identity bindings without rewriting users or existing orders. Apply before app changes.
SET NAMES utf8mb4;
SET time_zone = '+00:00';

ALTER TABLE users
  ADD COLUMN wechat_link_unionid VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER unionid,
  ADD KEY idx_users_wechat_link_unionid (wechat_link_unionid, wechat_app_id),
  ALGORITHM=INPLACE, LOCK=NONE;

CREATE TABLE IF NOT EXISTS mini_wechat_account_links (
  app_id VARCHAR(18) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  openid VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (app_id, openid),
  UNIQUE KEY uk_mini_wechat_link_user (user_id, app_id),
  CONSTRAINT fk_mini_wechat_link_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
