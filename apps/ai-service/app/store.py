"""In-memory conversation state for one process, scoped by company.

The concierge needs three things between turns and cannot ask the customer for them:

- the proposal currently awaiting confirmation,
- the offers it presented, so "the first one" or "the 2:30" resolves,
- the results already recorded for a turn.

Every index is keyed by the authenticated company as well as the record id, so a turn id or a
case id from one tenant can never read or overwrite another tenant's state. A caller that only
knows an id still has to present the tenant it was authorised for, and a miss is a miss rather
than a cross-company hit.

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

TurnKey = tuple[str, str]
CaseKey = tuple[str, str]


@dataclass
class StoredTurn:
    company_id: str
    turn_id: str
    case_id: str
    result: TurnResult
    outcomes: list[dict[str, Any]] = field(default_factory=list)
    replies: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class CaseState:
    company_id: str
    case_id: str
    proposal: dict[str, Any] | None = None
    offers: list[dict[str, Any]] = field(default_factory=list)
    turn_ids: list[str] = field(default_factory=list)


class ConversationStore:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._turns: dict[TurnKey, StoredTurn] = {}
        self._cases: dict[CaseKey, CaseState] = {}

    def save_turn(
        self,
        result: TurnResult,
        *,
        company_id: str,
        proposal: Mapping[str, Any] | None = None,
        offers: list[Mapping[str, Any]] | None = None,
    ) -> None:
        with self._lock:
            state = self._cases.setdefault(
                (company_id, result.caseId), CaseState(company_id=company_id, case_id=result.caseId)
            )
            state.turn_ids.append(result.turnId)
            if proposal is not None:
                state.proposal = dict(proposal)
            if offers is not None:
                state.offers = [dict(offer) for offer in offers]
            self._turns[(company_id, result.turnId)] = StoredTurn(
                company_id=company_id, turn_id=result.turnId, case_id=result.caseId, result=result
            )

    def get_turn(self, company_id: str | None, turn_id: str) -> StoredTurn | None:
        """One turn inside one company, or the single turn with this id when there is no tenant.

        `company_id` is only ever `None` in the keyless local mode, where no credential exists to
        authenticate a tenant in the first place. The lookup then refuses to guess: it answers
        only if the id is unique, so it can never pick one of two companies' rows.
        """
        with self._lock:
            if company_id is not None:
                return self._turns.get((company_id, turn_id))
            matches = [turn for (_, stored_id), turn in self._turns.items() if stored_id == turn_id]
            return matches[0] if len(matches) == 1 else None

    def case_state(self, company_id: str, case_id: str) -> CaseState | None:
        with self._lock:
            return self._cases.get((company_id, case_id))

    def latest_proposal(self, company_id: str, case_id: str) -> dict[str, Any] | None:
        state = self.case_state(company_id, case_id)
        return dict(state.proposal) if state and state.proposal else None

    def set_proposal(
        self, company_id: str, case_id: str, proposal: Mapping[str, Any] | None
    ) -> None:
        with self._lock:
            state = self._cases.setdefault(
                (company_id, case_id), CaseState(company_id=company_id, case_id=case_id)
            )
            state.proposal = dict(proposal) if proposal is not None else None

    def presented_offers(self, company_id: str, case_id: str) -> list[dict[str, Any]]:
        state = self.case_state(company_id, case_id)
        return [dict(offer) for offer in state.offers] if state else []

    def record_outcomes(
        self, company_id: str, turn_id: str, outcomes: list[Mapping[str, Any]]
    ) -> None:
        with self._lock:
            turn = self._turns.get((company_id, turn_id))
            if turn is not None:
                turn.outcomes.extend(dict(outcome) for outcome in outcomes)

    def record_reply(self, company_id: str, turn_id: str, reply: Mapping[str, Any]) -> None:
        with self._lock:
            turn = self._turns.get((company_id, turn_id))
            if turn is not None:
                turn.replies.append(dict(reply))
