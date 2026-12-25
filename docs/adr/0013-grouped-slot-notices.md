# ADR 0013: Slots settled together share one commit and one check for notices

## Status

Accepted, December 25, 2026. Changes [ADR 0009](0009-notifications-and-backups.md), where the
token and pool checks ran after each slot.

## Context

The first tick after a long stop settles every missed slot at once. Each had a commit of its own and
was followed by the token and pool checks, all in one block that every request waited for. Thirty
days off with three slots a day made 185 commits.

## Decision

- **Late, missed and paused slots found by one tick are settled in one transaction**, all or none.
  The runs a plan records and the changes it makes to next up are each one transaction too.
- **The scheduler's notify hook gets those slots in one call, once they are committed**, and the token
  and pool checks run once for the call. A slot that posts is still told on its own.
- **The claim that keeps a slot from posting twice ([ADR 0007](0007-scheduling.md)) keeps a commit of
  its own**, on disk before the publisher is called. No transaction is open while anything is awaited
  or told.

## Consequences

- Both checks look only at how things stand, so checking once after the group gives the same notices.
- A stop between the commit and the checks leaves a notice to the check made at the next start.
- A failure part way settles none of the group, and the next tick settles it all. One slot that always
  fails would hold back the rest of its group.
