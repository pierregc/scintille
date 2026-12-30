"""Days and nights on local clocks, over counts kept per UTC hour."""

from collections.abc import Mapping
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from .tracking import HOUR

DAY = timedelta(days=1)
#: A night goes from this hour of the evening to that hour of the morning.
EVENING, MORNING = 18, 6


def utc_hour(day: date, hour: int, zone: str) -> datetime:
    """This local time in UTC, at the next whole hour where the zone has a half hour."""
    t = datetime.combine(day, time(hour), ZoneInfo(zone)).astimezone(UTC)
    whole = t.replace(minute=0, second=0, microsecond=0)
    return whole if whole == t else whole + HOUR


def offset_hours(t: datetime, zone: str) -> int:
    """Whole hours between UTC and the local clock at this time, the hour below for a half hour."""
    offset = t.astimezone(ZoneInfo(zone)).utcoffset()
    assert offset is not None
    return int(offset // HOUR)


def day_bounds(day: date, zone: str) -> tuple[datetime, datetime]:
    return utc_hour(day, 0, zone), utc_hour(day + DAY, 0, zone)


def night_bounds(morning: date, zone: str) -> tuple[datetime, datetime]:
    """The night that ends on this local day."""
    return utc_hour(morning - DAY, EVENING, zone), utc_hour(morning, MORNING, zone)


def last_closed_day(until: datetime, zone: str) -> date:
    """Latest local day over at `until`."""
    day = until.astimezone(ZoneInfo(zone)).date()
    return day - DAY if day_bounds(day, zone)[1] > until else day


def last_night(until: datetime, zone: str) -> date:
    """Morning of the night shown: the one under way from midnight on, the one before until then."""
    day = until.astimezone(ZoneInfo(zone)).date()
    return day if utc_hour(day, 0, zone) <= until else day - DAY


def share_received(
    received: Mapping[date, float | None], start: datetime, end: datetime
) -> float | None:
    """Completeness between two hours from that of the UTC days, None until more than half of the
    time is measured."""
    known = total = weight = 0.0
    t = start
    while t < end:
        day = t.date()
        hours = (min(end, datetime.combine(day + DAY, time(), UTC)) - t) / HOUR
        value = received.get(day)
        if value is not None:
            known += hours
            total += hours * value
        weight += hours
        t += hours * HOUR
    return round(total / known, 3) if known * 2 > weight else None
