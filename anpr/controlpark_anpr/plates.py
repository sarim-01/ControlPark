"""Pakistani number plate parsing and matching — Python port of `packages/shared/src/plate.ts`.

The two implementations must agree exactly: both are tested against `test-vectors/plates.json`, and
`tests/test_plates.py` cross-checks this port against the TypeScript original on random inputs.
The normalized form used for matching is `LETTERS-DIGITS` (year excluded).
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Literal

PlateRegion = Literal["punjab", "sindh", "islamabad", "kpk", "balochistan", "gb", "ajk"]


@dataclass(frozen=True, slots=True)
class ParsedPlate:
    normalized: str
    letters: str
    digits: str
    year: str | None
    region: PlateRegion | None
    corrections: int


_URDU_DIGITS = {
    **{chr(0x06F0 + i): str(i) for i in range(10)},  # Extended Arabic-Indic (Urdu)
    **{chr(0x0660 + i): str(i) for i in range(10)},  # Arabic-Indic
}

_REGION_WORDS: dict[str, PlateRegion | None] = {
    "PUNJAB": "punjab",
    "SINDH": "sindh",
    "SIND": "sindh",
    "ISLAMABAD": "islamabad",
    "ICT": "islamabad",
    "KPK": "kpk",
    "KHYBER": "kpk",
    "PAKHTUNKHWA": "kpk",
    "PESHAWAR": "kpk",
    "BALOCHISTAN": "balochistan",
    "BALUCHISTAN": "balochistan",
    "QUETTA": "balochistan",
    "GILGIT": "gb",
    "BALTISTAN": "gb",
    "AJK": "ajk",
    "AZAD": "ajk",
    "KASHMIR": "ajk",
    "LAHORE": "punjab",
    "MULTAN": "punjab",
    "RAWALPINDI": "punjab",
    "FAISALABAD": "punjab",
    "KARACHI": "sindh",
    "HYDERABAD": "sindh",
    "PAKISTAN": None,
    "GOVT": None,
    "GOVERNMENT": None,
    "OF": None,
}

_DIGIT_AS_LETTER = {"0": "O", "1": "I", "2": "Z", "4": "A", "5": "S", "6": "G", "7": "T", "8": "B"}
_LETTER_AS_DIGIT = {
    "O": "0", "Q": "0", "D": "0", "U": "0", "I": "1", "L": "1", "J": "1",
    "Z": "2", "A": "4", "S": "5", "G": "6", "T": "7", "B": "8",
}
_CONFUSABLE = frozenset(
    pair
    for p in ("0O", "0Q", "0D", "OQ", "OD", "1I", "1L", "IL", "2Z", "5S", "6G", "8B", "4A", "7T", "MN", "VY", "UV", "CG", "EF", "KX")
    for pair in (p, p[1] + p[0])
)
_LETTER_COUNT_PENALTY = {3: 0, 2: 1, 4: 2, 1: 3}
_YEAR4 = re.compile(r"^(19[5-9]\d|20[0-4]\d)$")
_YEAR2 = re.compile(r"^\d{2}$")
_SPLIT = re.compile(r"[^A-Z0-9]+")


def _is_letter(ch: str) -> bool:
    return "A" <= ch <= "Z"


def _is_digit(ch: str) -> bool:
    return "0" <= ch <= "9"


def _words(raw: str) -> list[str]:
    text = "".join(_URDU_DIGITS.get(ch, ch) for ch in unicodedata.normalize("NFKC", raw))
    return [w for w in _SPLIT.split(text.upper()) if w]


def _strip_region_words(all_words: list[str], strip_short: bool) -> tuple[list[str], PlateRegion | None]:
    region: PlateRegion | None = None
    tokens: list[str] = []
    for word in all_words:
        if word in _REGION_WORDS and (strip_short or len(word) > 4):
            if region is None:
                region = _REGION_WORDS[word]
            continue
        tokens.append(word)
    return tokens, region


def _as_letters(chars: str) -> tuple[str, int] | None:
    value, corrections = [], 0
    for ch in chars:
        if _is_letter(ch):
            value.append(ch)
        elif ch in _DIGIT_AS_LETTER:
            value.append(_DIGIT_AS_LETTER[ch])
            corrections += 1
        else:
            return None
    return "".join(value), corrections


def _as_digits(chars: str) -> tuple[str, int] | None:
    value, corrections = [], 0
    for ch in chars:
        if _is_digit(ch):
            value.append(ch)
        elif ch in _LETTER_AS_DIGIT:
            value.append(_LETTER_AS_DIGIT[ch])
            corrections += 1
        else:
            return None
    return "".join(value), corrections


def _split_year(digits: str, fragments: list[str]) -> tuple[str | None, str] | None:
    if len(fragments) == 2:
        a, b = fragments
        if (_YEAR2.match(a) or _YEAR4.match(a)) and 1 <= len(b) <= 4:
            return a, b
        if _YEAR4.match(b) and 1 <= len(a) <= 4:
            return b, a
    if 1 <= len(digits) <= 4:
        return None, digits
    if len(fragments) > 1:
        return None
    if len(digits) in (5, 6):
        return digits[:2], digits[2:]
    if len(digits) == 7 and _YEAR4.match(digits[3:]):
        return digits[3:], digits[:3]
    if len(digits) == 8:
        if _YEAR4.match(digits[:4]):
            return digits[:4], digits[4:]
        if _YEAR4.match(digits[4:]):
            return digits[4:], digits[:4]
    return None


def _fragments_after(tokens: list[str], letter_count: int) -> list[str]:
    out: list[str] = []
    skip = letter_count
    for token in tokens:
        if skip >= len(token):
            skip -= len(token)
            continue
        out.append(token[skip:])
        skip = 0
    return out


def _parse_tokens(tokens: list[str], region: PlateRegion | None) -> ParsedPlate | None:
    compact = "".join(tokens)
    if len(compact) < 2 or len(compact) > 14:
        return None
    best: tuple[int, ParsedPlate] | None = None
    for letter_count in range(1, 5):
        if letter_count >= len(compact):
            break
        letters = _as_letters(compact[:letter_count])
        if letters is None or letters[1] == letter_count:
            continue
        corrections = letters[1]
        digit_fragments: list[str] = []
        for fragment in _fragments_after(tokens, letter_count):
            converted = _as_digits(fragment)
            if converted is None:
                break
            corrections += converted[1]
            digit_fragments.append(converted[0])
        else:
            split = _split_year("".join(digit_fragments), digit_fragments)
            if split is None:
                continue
            year, number = split
            crosses_separator = 15 if letter_count > (len(tokens[0]) if tokens else 0) else 0
            guessed_year = 1 if year is not None and len(digit_fragments) < 2 else 0
            score = crosses_separator + corrections * 10 + _LETTER_COUNT_PENALTY.get(letter_count, 5) + guessed_year
            if best is None or score < best[0]:
                best = (
                    score,
                    ParsedPlate(
                        normalized=f"{letters[0]}-{number}",
                        letters=letters[0],
                        digits=number,
                        year=year,
                        region=region,
                        corrections=corrections,
                    ),
                )
    return best[1] if best is not None else None


def parse_plate(raw: str) -> ParsedPlate | None:
    """Parses raw OCR/user text into a plate; None when no plausible Pakistani plate can be formed."""
    all_words = _words(raw)
    return _parse_tokens(*_strip_region_words(all_words, True)) or _parse_tokens(*_strip_region_words(all_words, False))


def normalize_plate(raw: str) -> str | None:
    parsed = parse_plate(raw)
    return parsed.normalized if parsed else None


def format_plate(plate: ParsedPlate) -> str:
    return f"{plate.letters}-{plate.year}-{plate.digits}" if plate.year else plate.normalized


def plate_distance(a: str, b: str) -> float:
    """Edit distance where OCR-confusable substitutions cost 0.5."""
    x, y = a.replace("-", ""), b.replace("-", "")
    prev = [float(j) for j in range(len(y) + 1)]
    for i in range(1, len(x) + 1):
        curr = [float(i)]
        for j in range(1, len(y) + 1):
            cx, cy = x[i - 1], y[j - 1]
            sub = 0.0 if cx == cy else (0.5 if cx + cy in _CONFUSABLE else 1.0)
            curr.append(min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + sub))
        prev = curr
    return prev[len(y)]


@dataclass(frozen=True, slots=True)
class PlateMatch:
    plate: str
    distance: float


def match_plate(candidate: str, known: Iterable[str], max_distance: float = 1.0) -> PlateMatch | None:
    """Best match within `max_distance`; None when nothing is close enough or two plates tie."""
    best: PlateMatch | None = None
    tie = False
    for plate in known:
        distance = plate_distance(candidate, plate)
        if distance > max_distance:
            continue
        if best is None or distance < best.distance:
            best, tie = PlateMatch(plate, distance), False
        elif distance == best.distance and plate != best.plate:
            tie = True
    return None if tie else best
