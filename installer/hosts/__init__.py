"""Host target registry for the ZooKeeper installer."""

from __future__ import annotations

from installer.hosts.antigravity import AntigravityTarget
from installer.hosts.opencode import OpenCodeTarget
from installer.hosts.pi import PiTarget
from installer.plan import HostTarget


def default_targets() -> tuple[HostTarget, ...]:
    """Return the registered host targets in installation order."""
    return (OpenCodeTarget(), PiTarget(), AntigravityTarget())
