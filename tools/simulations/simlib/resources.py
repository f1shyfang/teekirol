"""The reviewed resource bounds for this release.

These numbers are the specification's limits. The approval record must pin every one of
them: a release that asks for wider bounds is refused before a worker starts, and the
supervisor enforces each bound independently of what the worker does. `jobs` is the one
operator choice inside these limits - it changes how many cases run at once, never how much
time, memory or output a single case may use.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

JOBS = 1
MAX_JOBS = 4
CASE_SECONDS = 10
ADDRESS_SPACE_BYTES = 256 * 1024 * 1024
OUTPUT_CAP_BYTES = 64 * 1024
BATCH_SECONDS = 600
FRAME_BYTES = 64 * 1024
OBSERVATION_BYTES = 16 * 1024
DRAIN_SECONDS = 5.0
HANDSHAKE_SECONDS = 5.0

#: The reviewed test-only batch bound. Only an approved test seam may shorten the batch.
GATE_BATCH_SECONDS = 2
GATE_INTERRUPT_SECONDS = 0.75


@dataclass(frozen=True)
class Bounds:
    jobs: int = JOBS
    case_seconds: int = CASE_SECONDS
    address_space_bytes: int = ADDRESS_SPACE_BYTES
    output_cap_bytes: int = OUTPUT_CAP_BYTES
    batch_seconds: int = BATCH_SECONDS
    frame_bytes: int = FRAME_BYTES
    observation_bytes: int = OBSERVATION_BYTES

    def with_jobs(self, jobs: int) -> "Bounds":
        return Bounds(
            jobs=jobs,
            case_seconds=self.case_seconds,
            address_space_bytes=self.address_space_bytes,
            output_cap_bytes=self.output_cap_bytes,
            batch_seconds=self.batch_seconds,
            frame_bytes=self.frame_bytes,
            observation_bytes=self.observation_bytes,
        )

    def with_batch_seconds(self, seconds: int) -> "Bounds":
        return Bounds(
            jobs=self.jobs,
            case_seconds=self.case_seconds,
            address_space_bytes=self.address_space_bytes,
            output_cap_bytes=self.output_cap_bytes,
            batch_seconds=seconds,
            frame_bytes=self.frame_bytes,
            observation_bytes=self.observation_bytes,
        )

    def as_report(self) -> dict[str, Any]:
        return {
            "jobs": self.jobs,
            "caseSeconds": self.case_seconds,
            "addressSpaceBytes": self.address_space_bytes,
            "outputCapBytes": self.output_cap_bytes,
            "batchSeconds": self.batch_seconds,
        }

    def disagreements(self, pinned: dict[str, Any]) -> list[str]:
        """Which pinned limits this release does not accept. `jobs` is an operator choice."""
        wanted = {
            "caseSeconds": self.case_seconds,
            "addressSpaceBytes": self.address_space_bytes,
            "outputCapBytes": self.output_cap_bytes,
            "batchSeconds": self.batch_seconds,
        }
        missing = sorted(key for key, value in wanted.items() if pinned.get(key) != value)
        pinned_jobs = pinned.get("jobs")
        if not isinstance(pinned_jobs, int) or not 1 <= pinned_jobs <= MAX_JOBS:
            missing.append("jobs")
        return missing


def validate_jobs(value: Any) -> int:
    """The operator's jobs setting: an integer in the reviewed range and nothing else."""
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError("jobs")
    if not 1 <= value <= MAX_JOBS:
        raise ValueError("jobs")
    return value
