"""Teekirol Conversations Python SDK preview.

The public surface of this distribution is the async context-managed client, the
wire models and the error classes. ``__version__`` is exported here; the client,
model and error exports are added by the batch that implements them, so this
module deliberately exposes nothing else yet. The packaged OpenAPI artifact is
read through the private ``teekirol_conversations._contract`` helper.
"""

__all__ = ["__version__"]

__version__ = "0.1.0"
