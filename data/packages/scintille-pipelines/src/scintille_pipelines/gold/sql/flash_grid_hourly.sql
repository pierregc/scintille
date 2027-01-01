-- Flashes per hour, source and 0.1° cell, each flash once. Cell n covers [n / 10, (n + 1) / 10).
SELECT
    date_trunc('hour', event_time) AS hour,
    source,
    CAST(floor(lat * 10) AS INTEGER) AS lat_cell,
    CAST(floor(lon * 10) AS INTEGER) AS lon_cell,
    count(*) AS flashes
FROM {flashes}
WHERE event_time >= $start AND event_time < $end
    AND NOT list_contains(quality, 'outside-owner-zone')
GROUP BY ALL
ORDER BY ALL
