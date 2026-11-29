# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Shared library modules extracted from coord_cli.py."""

from __future__ import annotations

import contextlib
import contextvars
import importlib.util
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

_MISSING = object()
_CLI_FACADES: list[tuple[Any, dict[str, Any]]] = []
_ACTIVE_CLI_MOD: contextvars.ContextVar[Any] = contextvars.ContextVar(
    "coord_active_cli_mod", default=None
)
_LOADING_CLI = False


def register_cli_module(mod: Any, originals: dict[str, Any]) -> None:
    """Register a loaded coord_cli facade module and its initial globals."""
    global _CLI_FACADES
    _CLI_FACADES = [(m, orig) for m, orig in _CLI_FACADES if m is not mod]
    _CLI_FACADES.append((mod, dict(originals)))


@contextlib.contextmanager
def use_cli_module(mod: Any) -> Iterator[None]:
    """Bind the active coord_cli facade module for the current call stack."""
    token = _ACTIVE_CLI_MOD.set(mod)
    try:
        yield
    finally:
        _ACTIVE_CLI_MOD.reset(token)


def _ensure_cli_module() -> Any:
    """Lazily load coord_cli.py when coord_lib is used without coord_cli loaded."""
    global _LOADING_CLI
    if _CLI_FACADES:
        return _CLI_FACADES[-1][0]
    if _LOADING_CLI:
        raise RuntimeError("Circular access to coord_cli while coord_cli is still loading")
    existing = sys.modules.get("coord_cli")
    if existing is not None:
        return existing
    cli_path = Path(__file__).resolve().parents[1] / "coord_cli.py"
    _LOADING_CLI = True
    try:
        spec = importlib.util.spec_from_file_location("coord_cli", cli_path)
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Could not load coord_cli from {cli_path}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules["coord_cli"] = mod
        spec.loader.exec_module(mod)
        return mod
    finally:
        _LOADING_CLI = False


def cli_attr(name: str, default: Any = _MISSING) -> Any:
    """Resolve an attribute through any active coord_cli facade, honoring patches."""
    patched_facade: Any = None
    for mod, originals in reversed(_CLI_FACADES):
        cur = getattr(mod, name, _MISSING)
        if cur is _MISSING:
            continue
        if name not in originals or cur is not originals[name]:
            return cur
        if patched_facade is None and any(
            getattr(mod, key, _MISSING) is not orig_val for key, orig_val in originals.items()
        ):
            patched_facade = mod
    if default is not _MISSING:
        return default
    if patched_facade is not None:
        return getattr(patched_facade, name)
    active = _ACTIVE_CLI_MOD.get()
    if active is not None:
        return getattr(active, name)
    mod = _ensure_cli_module()
    return getattr(mod, name)
