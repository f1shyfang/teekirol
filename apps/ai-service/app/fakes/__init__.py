"""Local fakes for running the concierge without any provider credentials."""

from .booking import FakeBookingConnector, new_invocation_id

__all__ = ["FakeBookingConnector", "new_invocation_id"]
