-- Separate from retired review_mode; existing clients still receive reviewMode=false.
ALTER TABLE platform_settings ADD COLUMN new_app_guest_browse TINYINT(1) NOT NULL DEFAULT 0;
