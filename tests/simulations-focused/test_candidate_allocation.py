"""Focused, inert checks for the closed candidate-specific allocation.

Only configuration selection is checked: an approval without the field, an approval whose
commit is the resolved candidate, and an approval naming another commit. No Git runs, no
worker is launched, no candidate code is imported, no staged tree is written and no denial,
tamper or exploit case is reproduced.

Run with the pinned interpreter, from the repository root:

    python3 -B -m unittest discover -s tests/simulations-focused -v
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
for _entry in (REPO / "tools" / "simulations" / "lib", REPO / "tools" / "simulations"):
    if str(_entry) not in sys.path:
        sys.path.insert(0, str(_entry))

import provision  # noqa: E402 - the provisioner's own input reader
from simlib import gitstage, supervisor  # noqa: E402

CANDIDATE = "a" * 40
OTHER = "b" * 40
BASELINE = ["apps/ai-service/app/replies.py", "apps/ai-service/app/service.py"]
RECORD = {
    "schemaVersion": 1,
    "kind": "candidate_allocation",
    "candidateSha": CANDIDATE,
    "entries": [
        {"path": "apps/ai-service/app/candidates.py", "mode": "100644", "blobSha": "c" * 40},
        {"path": "apps/ai-service/app/boundary.py", "mode": "100644", "blobSha": "d" * 40},
    ],
}


def _approval(record: dict | None = None) -> dict:
    approval = {
        "candidateAllowlist": {
            "candidatePaths": list(BASELINE),
            "candidatePrefix": "apps/ai-service/",
            "contractPaths": ["packages/shared-types/tools/contracts.py"],
            "contractsPrefix": "packages/shared-types/",
        }
    }
    if record is not None:
        approval["candidateAllocation"] = record
    return approval


class CandidateAllocationSelectionTest(unittest.TestCase):
    def test_baseline_selection_is_unchanged_without_the_field(self):
        paths, expected = supervisor.candidate_stage_allocation(_approval(), CANDIDATE)
        self.assertEqual(paths, BASELINE)
        self.assertEqual(expected, {})

    def test_allocation_applies_only_to_the_exact_approved_commit(self):
        approval = _approval(RECORD)
        paths, expected = supervisor.candidate_stage_allocation(approval, CANDIDATE)
        self.assertEqual(paths, BASELINE + list(gitstage.ALLOCATION_PATHS))
        self.assertEqual(
            expected,
            {
                "apps/ai-service/app/candidates.py": ("100644", "c" * 40),
                "apps/ai-service/app/boundary.py": ("100644", "d" * 40),
            },
        )
        # Any other candidate keeps the baseline list: the extension is not unconditional.
        other_paths, other_expected = supervisor.candidate_stage_allocation(approval, OTHER)
        self.assertEqual(other_paths, BASELINE)
        self.assertEqual(other_expected, {})

    def test_the_record_is_closed_and_an_unapproved_path_is_refused(self):
        self.assertEqual(
            gitstage.ALLOCATION_PATHS,
            ("apps/ai-service/app/candidates.py", "apps/ai-service/app/boundary.py"),
        )
        widened = dict(RECORD)
        widened["entries"] = RECORD["entries"] + [
            {"path": "apps/ai-service/app/service.py", "mode": "100644", "blobSha": "e" * 40}
        ]
        with self.assertRaises(gitstage.HarnessError):
            supervisor.candidate_stage_allocation(_approval(widened), CANDIDATE)

    def test_the_provisioner_input_is_optional(self):
        self.assertIsNone(provision.candidate_allocation_record(""))
        self.assertIsNone(gitstage.candidate_allocation(None))


if __name__ == "__main__":
    unittest.main()
