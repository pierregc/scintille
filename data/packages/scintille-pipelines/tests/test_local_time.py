"""Local days and nights over UTC hours."""

from datetime import UTC, date, datetime, timedelta

import pytest
from scintille_contract.countries import country_list
from scintille_pipelines.cities import MAIN_POPULATION, Cities, chord
from scintille_pipelines.local_time import (
    day_bounds,
    last_closed_day,
    last_night,
    night_bounds,
    offset_hours,
    share_received,
)

HOUR = timedelta(hours=1)


def utc(month: int, day: int, hour: int = 0) -> datetime:
    return datetime(2026, month, day, hour, tzinfo=UTC)


@pytest.mark.parametrize(
    ("zone", "start", "end", "offset"),
    [
        ("America/Guayaquil", utc(12, 28, 5), utc(12, 29, 5), -5),
        # Kept its summer time in November 2026: fails with time zones older than 2026f.
        ("America/Havana", utc(12, 28, 4), utc(12, 29, 4), -4),
        ("Africa/Johannesburg", utc(12, 27, 22), utc(12, 28, 22), 2),
        ("Asia/Kolkata", utc(12, 27, 19), utc(12, 28, 19), 5),
        ("Pacific/Tahiti", utc(12, 28, 10), utc(12, 29, 10), -10),
        ("Pacific/Auckland", utc(12, 27, 11), utc(12, 28, 11), 13),
    ],
)
def test_a_day_goes_from_midnight_to_midnight(
    zone: str, start: datetime, end: datetime, offset: int
) -> None:
    day = date(2026, 12, 28)
    assert day_bounds(day, zone) == (start, end)
    assert offset_hours(end - HOUR, zone) == offset
    assert last_closed_day(end - HOUR, zone) == day - timedelta(days=1)
    assert last_closed_day(end, zone) == last_closed_day(end + 23 * HOUR, zone) == day
    assert last_night(end - HOUR, zone) == day
    assert last_night(end, zone) == day + timedelta(days=1)


def test_a_clock_change_makes_a_day_shorter_or_longer() -> None:
    spring = day_bounds(date(2026, 3, 29), "Europe/Paris")
    autumn = day_bounds(date(2026, 10, 25), "Europe/Paris")
    assert spring == (utc(3, 28, 23), utc(3, 29, 22))
    assert autumn == (utc(10, 24, 22), utc(10, 25, 23))
    assert offset_hours(spring[1] - HOUR, "Europe/Paris") == 2
    assert offset_hours(autumn[1] - HOUR, "Europe/Paris") == 1
    assert night_bounds(date(2026, 3, 29), "Europe/Paris") == (utc(3, 28, 17), utc(3, 29, 4))


def test_completeness_follows_the_hours_of_each_utc_day() -> None:
    first, second = date(2026, 12, 28), date(2026, 12, 29)
    start, end = utc(12, 28, 6), utc(12, 29, 6)
    assert share_received({first: 1.0, second: 0.0}, start, end) == 0.75
    assert share_received({first: 0.5}, start, end) == 0.5
    assert share_received({second: 1.0}, start, end) is None
    assert share_received({}, start, end) is None


def test_every_country_has_the_clock_of_its_largest_city() -> None:
    zones = {c.code: c.time_zone for c in country_list().countries}
    known = Cities.load().country_zones()
    assert zones == {code: known[code] for code in zones}, "run scintille_pipelines.geodata.build"
    assert {k: zones[k] for k in ("BR", "US", "NZ", "GF", "FR")} == {
        "BR": "America/Sao_Paulo",
        "US": "America/New_York",
        "NZ": "Pacific/Auckland",
        "GF": "America/Cayenne",
        "FR": "Europe/Paris",
    }


def test_a_city_next_to_a_larger_one_of_its_country_is_not_a_main_one() -> None:
    cities = Cities.load()
    main = cities.main()
    names = {(cities.codes[i], cities.names[i]) for i in main}
    assert {("EC", "Guayaquil"), ("UY", "Salto"), ("AR", "Concordia")} <= names
    assert ("EC", "Durán") not in names and ("BR", "Guarulhos") not in names
    assert cities.population[main].min() >= MAIN_POPULATION
    assert (cities.ids[1:] > cities.ids[:-1]).all()
    assert chord(25) < chord(50)
