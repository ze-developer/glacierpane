"""Does the app run from a finished app bundle (docs/DISTRIBUTION.md, section 4)?

The start script in the bundle (``app/start.py``, see ``package.py``) names the folder in ``GLACIERPANE_BUNDLE``.
Layout: ``app/``, ``glacierpane/`` (host and programs), ``icons/``.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Optional


def folder() -> Optional[Path]:
    b = os.environ.get("GLACIERPANE_BUNDLE")
    return Path(b) if b else None


def host() -> Optional[str]:
    """Host in the bundle (step 3 of the host search)."""
    b = folder()
    return str(b / "glacierpane" / ("glacierpane-host.exe" if os.name == "nt" else "glacierpane-host")) if b else None


def icon() -> Optional[str]:
    b = folder()
    return str(b / "icons" / "256.png") if b else None
