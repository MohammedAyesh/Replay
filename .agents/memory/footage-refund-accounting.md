---
name: Footage refund accounting
description: The accounting invariant for approved owner footage cancellations.
---

An approved footage cancellation is represented by changing the footage request to `refunded` with zero billable amount. The ledger may show a zero-valued refunded footage line, but the payment ledger must contain only real positive payments; do not insert a negative `Refund` payment.

For match history, `refunded` means the game was played but the full-match footage was refunded; it is not a cancelled match. Keep the match report and its clips, vote, teams, score, games, and analysis available in the expired-memory phase. A `rejected` booking is the case where the match never happened and stays cancelled.

**Why:** A footage refund does not undo the match, while negative refund rows double-counted the balance after the request amount was already removed.

**How to apply:** Keep match lifecycle and report visibility separate from footage access; keep refund approval and ledger queries aligned with the refunded request status, and remove legacy negative Refund rows only when confirmed to belong to approved cancellations.