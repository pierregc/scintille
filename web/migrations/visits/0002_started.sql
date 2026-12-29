-- The collection starts during this day (#567): shown as incomplete, left out of the monthly total.
INSERT INTO days (day, gap) VALUES ('2026-12-29', 'started')
ON CONFLICT (day) DO UPDATE SET gap = excluded.gap;
