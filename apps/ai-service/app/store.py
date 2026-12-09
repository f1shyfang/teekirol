"""In-memory conversation state for one process.

The concierge needs three things between turns and cannot ask the customer for them:

- the proposal currently awaiting confirmation,
- the offers it presented, so "the first one" or "the 2:30" resolves,
- the results already recorded for a turn.

This store is deliberately small and process-local. Persistence, ownership and dispatch
belong to `packages/db` (assignment B) and execution (assignment E); J replaces this store
with those records. Losing the process loses only the transcript cache, never a confirmed
write, because a write is only ever executed by E from its own records.
"""

from __future__ import annotations

import threading
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from .models import TurnResult


@dataclass
class StoredTurn:
    turn_id: str
    case_id: str
    result: TurnResult
    outcomes: list[dict[str, Any]] = field(default_factory=list)
    replies: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class CaseState:
    case_id: str
    proposal: dict[str, Any] | None = None
    offers: list[dict[str, Any]] = field(default_factory=list)
    turn_ids: list[str] = field(default_factory=list)


class ConversationStore:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._turns: dict[str, StoredTurn] = {}
        self._cases: dict[str, CaseState] = {}

    def save_turn(
        self,
        result: TurnResult,
        *,
        proposal: Mapping[str, Any] | None = None,
        offers: list[Mapping[str, Any]] | None = None,
    ) -> None:
        with self._lock:
            state = self._cases.setdefault(result.caseId, CaseState(case_id=result.caseId))
            state.turn_ids.append(result.turnId)
            if proposal is not None:
                state.proposal = dict(proposal)
            if offers is not None:
                state.offers = [dict(offer) for offer in offers]
            self._turns[result.turnId] = StoredTurn(
                turn_id=result.turnId, case_id=result.caseId, result=result
            )

    def get_turn(self, turn_id: str) -> StoredTurn | None:
        with self._lock:
            return self._turns.get(turn_id)

    def case_state(self, case_id: str) -> CaseState | None:
        with self._lock:
            return self._cases.get(case_id)

    def latest_proposal(self, case_id: str) -> dict[str, Any] | None:
        state = self.case_state(case_id)
        return dict(state.proposal) if state and state.proposal else None

    def set_proposal(self, case_id: str, proposal: Mapping[str, Any] | None) -> None:
        with self._lock:
            state = self._cases.setdefault(case_id, CaseState(case_id=case_id))
            state.proposal = dict(proposal) if proposal is not None else None

    def presented_offers(self, case_id: str) -> list[dict[str, Any]]:
        state = self.case_state(case_id)
        return [dict(offer) for offer in state.offers] if state else []

    def record_outcomes(self, turn_id: str, outcomes: list[Mapping[str, Any]]) -> None:
        with self._lock:
            turn = self._turns.get(turn_id)
            if turn is not None:
                turn.outcomes.extend(dict(outcome) for outcome in outcomes)

    def record_reply(self, turn_id: str, reply: Mapping[str, Any]) -> None:
        with self._lock:
            turn = self._turns.get(turn_id)
            if turn is not None:
                turn.replies.append(dict(reply))
