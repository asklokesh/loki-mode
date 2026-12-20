"""Authentication helpers for the Autonomi SDK."""

from __future__ import annotations

import json
import os
import re
from typing import Dict, Optional, Tuple

_LOOPBACK = re.compile(r"http://(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)", re.IGNORECASE)


def own_hub(url: str) -> Tuple[str, Optional[str]]:
    """The recorded address and your token when `url` is the Hub you started on this machine, else `url` and None.

    The token is ~/.loki/control/token. It goes only to the address recorded beside it while that process runs, so no other
    program on the port receives it.
    """
    folder, asked = os.path.join(os.path.expanduser("~"), ".loki", "control"), _LOOPBACK.fullmatch(url)
    for name in ("instance.json", "instance.throwaway.json") if asked and os.name == "posix" else ():
        try:
            with open(os.path.join(folder, name), encoding="utf-8") as f:
                rec = json.load(f)
            own = str(rec["url"]).rstrip("/")
            hub = _LOOPBACK.fullmatch(own)
            if not hub or hub.group(1) != asked.group(1) or type(rec["pid"]) is not int or rec["pid"] <= 0:
                continue
            os.kill(rec["pid"], 0)  # signal 0 sends nothing: is that process running, and yours
            with open(os.path.join(folder, "token"), encoding="utf-8") as f:
                return own, f.read().strip() or None
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return url, None


class TokenAuth:
    """Bearer token authentication."""

    def __init__(self, token: str) -> None:
        if not token:
            raise ValueError("Token must not be empty")
        self._token = token

    def __repr__(self) -> str:
        return "TokenAuth(token='loki_****')"

    def headers(self) -> Dict[str, str]:
        """Return authorization headers."""
        return {"Authorization": f"Bearer {self._token}"}
