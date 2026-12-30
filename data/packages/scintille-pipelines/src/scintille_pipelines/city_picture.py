"""`cities/<slug>.png`: the night of a city as a picture to share, 1200 by 630 pixels.

It holds the map and the sentence of the page (`web/src/components/city/FlashMap.astro`), in the
language of the page.
"""

import json
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from functools import cache
from importlib.resources import files
from io import BytesIO
from itertools import batched
from typing import Any
from zoneinfo import ZoneInfo

from PIL import Image, ImageDraw, ImageFont
from scintille_contract.models import City, CityMap, CityPeriod

WIDTH, HEIGHT = 1200, 630
#: Drawn larger, then reduced: smooth lines and dots.
SCALE = 2
#: Half of the square of the map, in hundreds of metres.
SHOWN = 520
MARGIN = 48
LEFT = HEIGHT + MARGIN

BLACK, WATER, LAND = "#000000", "#080b11", "#171a20"
COAST, RIVER, REGION, BORDER, CIRCLE = "#50535a", "#2b3646", "#2f3238", "#6b6f77", "#494c52"
INK, SOFT, DIM = "#eef2f7", "#a5a8ad", "#85888d"
#: The later the lighter, as on the page.
EARLY, LATE = (47, 98, 184), (230, 240, 255)
MAX_BYTES = 200 * 1024


@dataclass(frozen=True)
class Words:
    months: Sequence[str]
    #: Of a night: its two dates, in one month or two.
    same: str
    across: str
    flashes: str
    one: str
    within: str
    one_within: str
    span: str
    once: str
    dots: str
    names: str


WORDS = {
    "en": Words(
        (
            "January", "February", "March", "April", "May", "June", "July",
            "August", "September", "October", "November", "December",
        ),
        "Night of {a.day} to {b.day} {month_b} {b.year}",
        "Night of {a.day} {month_a} to {b.day} {month_b} {b.year}",
        "lightning flashes",
        "lightning flash",
        "seen by satellite within 25 km",
        "seen by satellite within 25 km",
        "First at {first}, last at {last}",
        "At {first}",
        "One dot for {n} flashes",
        "Place names",
    ),
    "es": Words(
        (
            "enero", "febrero", "marzo", "abril", "mayo", "junio", "julio",
            "agosto", "septiembre", "octubre", "noviembre", "diciembre",
        ),
        "Noche del {a.day} al {b.day} de {month_b} de {b.year}",
        "Noche del {a.day} de {month_a} al {b.day} de {month_b} de {b.year}",
        "rayos",
        "rayo",
        "vistos por satélite a menos de 25 km",
        "visto por satélite a menos de 25 km",
        "El primero a las {first}, el último a las {last}",
        "A las {first}",
        "Un punto por cada {n} rayos",
        "Nombres de lugares",
    ),
    "pt": Words(
        (
            "janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho",
            "agosto", "setembro", "outubro", "novembro", "dezembro",
        ),
        "Noite de {a.day} para {b.day} de {month_b} de {b.year}",
        "Noite de {a.day} de {month_a} para {b.day} de {month_b} de {b.year}",
        "raios",
        "raio",
        "vistos por satélite a menos de 25 km",
        "visto por satélite a menos de 25 km",
        "O primeiro às {first}, o último às {last}",
        "Às {first}",
        "Um ponto a cada {n} raios",
        "Nomes de lugares",
    ),
}  # fmt: skip
CREDITS = {
    "glm-east": "GOES-East GLM: NOAA",
    "glm-west": "GOES-West GLM: NOAA",
    "mtg-li": "Contains modified EUMETSAT Meteosat data {year}",
}


@cache
def still_maps() -> dict[str, Any]:
    path = files("scintille_pipelines").joinpath("geodata", "city_maps.json")
    return dict(json.loads(path.read_bytes()))


@cache
def font(name: str, size: int) -> ImageFont.FreeTypeFont:
    path = files("scintille_pipelines").joinpath("fonts", f"ibm-plex-{name}.ttf")
    return ImageFont.truetype(BytesIO(path.read_bytes()), size * SCALE)


def number(n: int, language: str) -> str:
    """As on the page: Spanish leaves four digits whole."""
    if language == "es" and n < 10_000:
        return str(n)
    return f"{n:,}" if language == "en" else f"{n:,}".replace(",", ".")


def dates(night: CityPeriod, zone: ZoneInfo, words: Words) -> str:
    a, b = night.start.astimezone(zone), night.end.astimezone(zone)
    template = words.same if a.month == b.month else words.across
    month_a, month_b = words.months[a.month - 1], words.months[b.month - 1]
    return template.format(a=a, b=b, month_a=month_a, month_b=month_b)


def color(hour: int, first: int, last: int) -> tuple[int, int, int]:
    at = (hour - first) / (last - first) if last > first else 1.0
    red, green, blue = (round(a + (b - a) * at) for a, b in zip(EARLY, LATE, strict=True))
    return red, green, blue


class Canvas:
    def __init__(self) -> None:
        self.image = Image.new("RGB", (WIDTH * SCALE, HEIGHT * SCALE), BLACK)
        self.draw = ImageDraw.Draw(self.image)

    def spot(self, east: float, north: float) -> tuple[float, float]:
        """Hundreds of metres from the centre to pixels of the map."""
        ratio = HEIGHT * SCALE / (2 * SHOWN)
        return (SHOWN + east) * ratio, (SHOWN - north) * ratio

    def path(self, points: Sequence[int]) -> list[tuple[float, float]]:
        return [self.spot(east, north) for east, north in batched(points, 2, strict=True)]

    def dot(self, east: float, north: float, radius: float, **style: Any) -> None:
        x, y = self.spot(east, north)
        reach = radius * HEIGHT * SCALE / (2 * SHOWN)
        self.draw.ellipse((x - reach, y - reach, x + reach, y + reach), **style)

    def text(self, y: int, text: str, face: ImageFont.FreeTypeFont, fill: str) -> None:
        self.draw.text((LEFT * SCALE, y * SCALE), text, font=face, fill=fill, anchor="ls")

    def halo(
        self,
        spot: tuple[float, float],
        text: str,
        face: ImageFont.FreeTypeFont,
        fill: str,
        side: str,
    ) -> None:
        self.draw.text(spot, text, fill, face, side, stroke_width=5, stroke_fill="#0c0f15")

    def fitted(self, text: str, name: str, size: int) -> ImageFont.FreeTypeFont:
        """The largest face that holds the text in the right column."""
        room = (WIDTH - LEFT - MARGIN) * SCALE
        while font(name, size).getlength(text) > room:
            size -= 1
        return font(name, size)


def draw_ground(canvas: Canvas, ground: dict[str, Any]) -> None:
    draw = canvas.draw
    draw.rectangle((0, 0, HEIGHT * SCALE, HEIGHT * SCALE), fill=WATER)
    # The largest ring first: an island in a lake comes after it.
    for ring in ground["land"]:
        draw.polygon(canvas.path(ring), fill=LAND, outline=COAST, width=2)
    for ring in ground["lakes"]:
        draw.polygon(canvas.path(ring), fill=WATER)
    for kind, stroke, width in (
        ("rivers", RIVER, 3),
        ("regions", REGION, 2),
        ("borders", BORDER, 3),
    ):
        for line in ground[kind]:
            draw.line(canvas.path(line), fill=stroke, width=width, joint="curve")
    for radius in (250, 500):
        canvas.dot(0, 0, radius, outline=CIRCLE, width=2)


def draw_flashes(canvas: Canvas, flashes: CityMap) -> None:
    hours = [minute // 60 for minute in flashes.minute]
    for east, north, hour in zip(flashes.east, flashes.north, hours, strict=True):
        canvas.dot(east, north, 5, fill=color(hour, hours[0], hours[-1]))


def draw_names(canvas: Canvas, city: City, ground: dict[str, Any]) -> None:
    for radius in (25, 50):
        # On the circle, to the south-west.
        spot = canvas.spot(*[-radius * 10 * 0.707] * 2)
        canvas.halo(spot, f"{radius} km", font("sans-300", 14), DIM, "mm")
    own = {"name": city.name, "east": 0, "north": 0, "left": False}
    for town in (*ground["towns"], own):
        main = town is own
        canvas.dot(town["east"], town["north"], 8 if main else 5, fill=INK, outline=WATER, width=2)
        x, y = canvas.spot(town["east"], town["north"])
        shift = -10 if town["left"] else 10
        face = font("sans-300", 22 if main else 17)
        fill, side = "#ffffff" if main else INK, "rm" if town["left"] else "lm"
        canvas.halo((x + shift * SCALE, y), town["name"], face, fill, side)


def night_picture(city: City, night: CityPeriod, flashes: CityMap) -> bytes:
    """The picture of a night that is over, with lightning within 25 km."""
    if night.first is None or night.last is None:
        raise ValueError(f"no lightning within 25 km of {city.name}")
    words, zone = WORDS[city.language], ZoneInfo(city.time_zone)
    ground = still_maps()[city.slug]
    canvas = Canvas()
    draw_ground(canvas, ground)
    draw_flashes(canvas, flashes)
    draw_names(canvas, city, ground)
    # Shapes reach past the map.
    canvas.draw.rectangle((HEIGHT * SCALE, 0, WIDTH * SCALE, HEIGHT * SCALE), fill=BLACK)

    def clock(t: datetime) -> str:
        return f"{t.astimezone(zone):%H:%M}"

    single = night.flashes == 1
    count = number(night.flashes, city.language)
    span = (words.once if single else words.span).format(
        first=clock(night.first), last=clock(night.last)
    )
    when = dates(night, zone, words)
    within = words.one_within if single else words.within
    canvas.text(92, city.name, canvas.fitted(city.name, "sans-200", 62), INK)
    canvas.text(132, when, canvas.fitted(when, "sans-300", 23), SOFT)
    canvas.text(330, count, canvas.fitted(count, "sans-200", 176), INK)
    canvas.text(382, words.one if single else words.flashes, font("sans-200", 40), INK)
    canvas.text(424, within, canvas.fitted(within, "sans-300", 23), SOFT)
    canvas.text(456, span, canvas.fitted(span, "sans-300", 23), SOFT)
    canvas.text(530, "scintille.app", font("mono-300", 26), INK)
    credits = [
        f"{words.names}: GeoNames, CC BY 4.0",
        CREDITS[city.source].format(year=night.end.year),
    ]
    if flashes.one_in > 1:
        credits.append(words.dots.format(n=flashes.one_in))
    for line, credit in enumerate(reversed(credits)):
        canvas.text(562 + 20 * line, credit, canvas.fitted(credit, "sans-300", 14), DIM)

    small = canvas.image.resize((WIDTH, HEIGHT), Image.Resampling.LANCZOS)
    out = BytesIO()
    small.quantize(256, dither=Image.Dither.NONE).save(out, "PNG", optimize=True)
    if out.tell() > MAX_BYTES:
        raise ValueError(f"the picture of {city.slug} weighs {out.tell()} bytes")
    return out.getvalue()
