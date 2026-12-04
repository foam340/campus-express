-- Deploy with the explicit user_id-based approval handler. Preflight: all current riders belong to the legacy namespace.
ALTER TABLE riders
  ADD COLUMN phone_namespace VARCHAR(18) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' AFTER phone,
  DROP INDEX uk_riders_phone,
  ADD UNIQUE KEY uk_riders_phone_namespace (phone, phone_namespace),
  ALGORITHM=INPLACE, LOCK=NONE;
