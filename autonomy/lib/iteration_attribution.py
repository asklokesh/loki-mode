#!/usr/bin/env python3
"""The reader of .loki/metrics/efficiency/iteration-N.json, imported by cost-summary.py."""

from __future__ import annotations

import json
import os


def _read_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return default


def _iteration_records(loki_dir):
    """Return per-iteration records sorted by iteration number.

    Reads only what the engine already wrote. A malformed or partial record is
    SKIPPED rather than defaulted, because a zero-cost placeholder would silently
    understate the total and make the attribution wrong in the direction that
    flatters us.
    """
    eff_dir = os.path.join(loki_dir, "metrics", "efficiency")
    out = []
    try:
        names = sorted(os.listdir(eff_dir))
    except OSError:
        return out
    for name in names:
        if not (name.startswith("iteration-") and name.endswith(".json")):
            continue
        rec = _read_json(os.path.join(eff_dir, name))
        if not isinstance(rec, dict) or "iteration" not in rec:
            continue
        out.append(rec)
    out.sort(key=lambda r: r.get("iteration", 0))
    return out
