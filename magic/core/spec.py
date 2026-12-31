"""Spec management for Magic Modules.

Specs are markdown files describing desired component behavior. They are
the source of truth -- implementations regenerate when specs change.
"""

SPEC_TEMPLATE = """# {name}

## Description
{description}

## Props
- `prop1` (string, required): Description
- `prop2` (boolean, optional, default=false): Description

## Behavior
Describe how the component behaves, state transitions, user interactions.

## Visual / Styling
Describe the visual design: colors, spacing, typography, responsive behavior.

## Accessibility
- Keyboard navigation: [describe]
- Screen reader: [describe]
- Focus management: [describe]

## Examples
```tsx
<{name} prop1="value" />
```
"""


# ---------------------------------------------------------------------------
# Module-level convenience API (called by autonomy/loki cmd_magic)
# ---------------------------------------------------------------------------

def generate_spec(name: str, out_path: str, from_spec=None, from_screenshot=None, description: str = "") -> str:
    """Generate or copy a component spec to out_path.

    If from_spec is given, copy its contents. If from_screenshot, delegate to
    the generator's vision path. Otherwise create a template from SPEC_TEMPLATE.
    An existing spec is left unchanged unless one of those two is given.
    Returns the path written.
    """
    from pathlib import Path as _P
    out = _P(out_path)
    if out.exists() and not (from_spec or from_screenshot):
        return str(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    if from_spec:
        out.write_text(_P(from_spec).read_text())
        return str(out)
    if from_screenshot:
        from magic.core.generator import ComponentGenerator
        out.write_text(ComponentGenerator().generate_from_screenshot(from_screenshot, name))
        return str(out)
    desc = description or f"Loki Magic component {name}."
    out.write_text(SPEC_TEMPLATE.format(name=name, description=desc))
    return str(out)
