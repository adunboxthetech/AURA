"""Shared recognition of two explicit requests, without interpreting search operators."""
import re

_REQUEST = r"((?:compare|contrast|define|describe|explain) .{1,160}?)"
_COMPOUND_REQUEST = re.compile(rf"{_REQUEST} (?:&|and) {_REQUEST}", re.IGNORECASE)


def compound_requests(query: str) -> tuple[str, ...]:
    normalized = " ".join(query.split()).replace("’", "'")
    if re.search(r'"|(?:^| )-|\bor\b', normalized, re.IGNORECASE):
        return ()
    match = _COMPOUND_REQUEST.fullmatch(normalized)
    return match.groups() if match else ()
