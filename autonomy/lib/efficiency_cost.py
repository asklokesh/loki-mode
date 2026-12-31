#!/usr/bin/env python3
"""The two honesty predicates for cost records, imported by cost-summary.py.

record_is_measured: did one efficiency record carry an observed value.
cost_block_is_partial: is a dollar total a lower bound or unknown.
"""

__all__ = ["record_is_measured", "cost_block_is_partial"]

_MEASURED_FIELDS = (
    "cost_usd",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
)


def record_is_measured(rec):
    """True when ONE efficiency record actually carries an observed value.

    THE SINGLE DEFINITION of "measured" for a per-iteration record; anything
    wanting the rule (cost-summary.py) must import this rather than restate it.
    A second copy of this predicate is how the honesty rule drifts: the four
    surfaces that once rendered an unmeasured run as "$0.00" each had their
    own idea of what counted as measured.

    A present file is not a measurement. A run that did work necessarily
    consumed tokens, so all-zeros means we FAILED TO MEASURE, and unmeasured
    must read as unknown, never as free.
    """
    if not isinstance(rec, dict):
        return False
    for key in _MEASURED_FIELDS:
        v = rec.get(key)
        if isinstance(v, bool):
            continue
        if isinstance(v, (int, float)) and v:
            return True
    return False


def cost_block_is_partial(cost):
    """The one partial-cost check (FC-COST-PARTIAL-b): True when a cost block's
    dollar total is a lower bound or unknown, so consumers label it and never
    print it as complete."""
    if not isinstance(cost, dict):
        return False
    if cost.get("cost_partial") is True or cost.get("cost_available") is False:
        return True
    return any(
        isinstance(cost.get(k), int) and not isinstance(cost.get(k), bool) and cost.get(k) > 0
        for k in ("ledger_invalid_lines", "cost_unpriced_records"))
