from datetime import UTC, datetime, timedelta
from io import BytesIO
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from PIL import Image
from scintille_contract.cities import city_list
from scintille_contract.models import City, CityMap, CityPeriod
from scintille_pipelines.city_picture import (
    LEFT,
    MARGIN,
    MAX_BYTES,
    SCALE,
    WIDTH,
    WORDS,
    Canvas,
    color,
    dates,
    night_picture,
    number,
)  # fmt: skip
from scintille_pipelines.local_time import night_bounds

CITIES = {city.slug: city for city in city_list().cities}


def night(city: City, morning: datetime, flashes: int = 1234) -> CityPeriod:
    start, end = night_bounds(morning.date(), city.time_zone)
    return CityPeriod(
        start=start,
        end=end,
        flashes=flashes,
        within_50_km=flashes,
        completeness=1,
        first=start + timedelta(hours=2, minutes=5),
        last=start + timedelta(hours=9),
        peak=None,
        hours=[],
    )


def dots(period: CityPeriod, one_in: int = 1) -> CityMap:
    return CityMap(
        start=period.start,
        end=period.end,
        flashes=3 * one_in,
        one_in=one_in,
        east=[-600, 0, 300],
        north=[100, -20, 610],
        minute=[125, 300, 540],
    )


@pytest.mark.parametrize("slug", CITIES)
def test_every_city_has_a_picture_in_its_language(slug: str) -> None:
    city = CITIES[slug]
    period = night(city, datetime(2027, 1, 1, tzinfo=UTC), 23_456)
    body = night_picture(city, period, dots(period, 27))
    assert len(body) < MAX_BYTES
    with Image.open(BytesIO(body)) as image:
        assert (image.format, image.size) == ("PNG", (1200, 630))
        # Nothing touches the right edge: the texts are inside their column.
        right = image.convert("L").crop((WIDTH - MARGIN + 1, 0, WIDTH, 630))
        assert right.getextrema() == (0, 0)


def test_names_and_counts_shrink_to_fit() -> None:
    canvas = Canvas()
    room = (WIDTH - LEFT - MARGIN) * SCALE
    for text in ("São José dos Campos do Jordão", "1,234,567"):
        assert canvas.fitted(text, "sans-200", 176).getlength(text) <= room
    assert canvas.fitted("Salto", "sans-200", 62).size == 62 * SCALE


@pytest.mark.parametrize(
    ("slug", "morning", "text"),
    [
        ("guayaquil", datetime(2026, 12, 29), "Noche del 28 al 29 de diciembre de 2026"),
        ("sao-paulo", datetime(2027, 3, 1), "Noite de 28 de fevereiro para 1 de março de 2027"),
        ("durban", datetime(2027, 1, 1), "Night of 31 December to 1 January 2027"),
    ],
)
def test_the_dates_are_those_of_the_city(slug: str, morning: datetime, text: str) -> None:
    city = CITIES[slug]
    period = night(city, morning)
    zone = ZoneInfo(city.time_zone)
    assert dates(period, zone, WORDS[city.language]) == text


def test_a_single_flash_reads_in_the_singular(monkeypatch: pytest.MonkeyPatch) -> None:
    lines: list[str] = []
    draw = Canvas.text

    def text(canvas: Canvas, y: int, words: str, *rest: Any) -> None:
        lines.append(words)
        draw(canvas, y, words, *rest)

    monkeypatch.setattr(Canvas, "text", text)
    city = CITIES["sao-paulo"]
    period = night(city, datetime(2026, 12, 30), 1)
    night_picture(city, period, dots(period))
    assert lines[2:6] == ["1", "raio", "visto por satélite a menos de 25 km", "Às 20:05"]


def test_numbers_read_as_on_the_page() -> None:
    assert [number(n, "es") for n in (443, 4481, 14141)] == ["443", "4481", "14.141"]
    assert (number(4481, "pt"), number(4481, "en")) == ("4.481", "4,481")


def test_later_hours_are_lighter() -> None:
    assert [color(h, 2, 9) for h in (2, 9)] == [(47, 98, 184), (230, 240, 255)]
    assert color(3, 3, 3) == (230, 240, 255)


def test_a_night_without_lightning_has_no_picture() -> None:
    city = CITIES["salto"]
    period = night(city, datetime(2026, 12, 29))
    calm = period.model_copy(update={"flashes": 0, "first": None, "last": None})
    with pytest.raises(ValueError, match="no lightning"):
        night_picture(city, calm, dots(period))
