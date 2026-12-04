-- Experience is earned by the rider and must survive order purges.
-- Keep the rider FK and the order/event uniqueness key. No balance or point recalculation.
SET SESSION lock_wait_timeout = 5;
ALTER TABLE rider_experience_events
  DROP FOREIGN KEY fk_rider_experience_order,
  ALGORITHM=INPLACE, LOCK=NONE;
