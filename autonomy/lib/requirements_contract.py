"""Split a PRD or task text into requirement units, for loki-ts/src/features/contract.ts."""

from __future__ import annotations

import re


PRODUCT_QUALITY_CONTRACT_END = "--- END AUTONOMI PRODUCT QUALITY CONTRACT ---"


def extract_requirement_units(text: str) -> list[str]:
    """Return deterministic acceptance units without interpreting product verbs."""
    units: list[str] = []
    paragraph: list[str] = []
    list_item: list[str] = []

    def flush_paragraph() -> None:
        if not paragraph:
            return
        joined = " ".join(paragraph)
        units.extend(
            part.strip()
            for part in re.split(r"(?<=[.!?])\s+(?=[A-Z0-9])", joined)
            if part.strip()
        )
        paragraph.clear()

    def flush_item() -> None:
        if list_item:
            units.append(" ".join(list_item))
            list_item.clear()

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            flush_item()
            flush_paragraph()
            continue
        heading = re.fullmatch(r"#{1,6}\s+(.+)", line)
        if heading:
            flush_item()
            flush_paragraph()
            units.append(heading.group(1).strip())
            continue
        item = re.match(
            r"^(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)(.+)$", line
        )
        if item:
            flush_item()
            flush_paragraph()
            list_item.append(item.group(1).strip())
        elif list_item and raw_line[:1].isspace():
            list_item.append(line)
        else:
            flush_item()
            paragraph.append(line)
    flush_item()
    flush_paragraph()
    return units


def extract_bound_requirement_units(text: str) -> list[str]:
    """Extract the user brief when a platform quality policy precedes it."""
    if PRODUCT_QUALITY_CONTRACT_END in text:
        text = text.split(PRODUCT_QUALITY_CONTRACT_END, 1)[1].strip()
    return extract_requirement_units(text)
