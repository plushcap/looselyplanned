-- When each person's tracker is read by itself: every so many minutes, at set times of the household's day, or both.
-- Until now every connection was read hourly, which stays the default.

ALTER TABLE health_device_connections
  ADD COLUMN sync_every_minutes integer DEFAULT 60
    CHECK (sync_every_minutes IN (30, 60, 120, 180, 240, 360, 480, 720, 1440)),
  -- Local times, in the household's time zone. Null above means only these.
  ADD COLUMN sync_times time[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(sync_times) <= 6 AND array_position(sync_times, NULL) IS NULL),
  ADD CONSTRAINT health_device_connections_scheduled
    CHECK (sync_every_minutes IS NOT NULL OR cardinality(sync_times) > 0);
