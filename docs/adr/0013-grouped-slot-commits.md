# ADR 0013: Slots recorded or settled together share one commit and one check for notices

## Status

Accepted, December 25, 2026. Adds to [ADR 0007](0007-scheduling.md), and changes
[ADR 0009](0009-notifications-and-backups.md), where the token and pool checks ran after each slot.

## Context

The first tick after a long stop records every slot the stop missed, then settles each as missed.
Each of those writes had a commit of its own, and each slot settled was followed by the token and
pool checks, which read the whole pool, all in one block that every request waited for. Thirty days
off with three slots a day made 185 commits and 90 checks.

## Decision

- **The runs a plan records are one transaction, and so are the late, missed and paused slots one
  tick settles.** Nothing else is grouped: choosing next up writes as before.
- **A group that fails is written again one by one**, each in a commit of its own, as before there
  were groups. So a slot that can never be written holds back no slot before it.
- **The notify hook gets a group's slots in one call, in order, once they are committed**, and the
  token and pool checks run once for the call. A slot settled on its own is told on its own.
- **The claim that keeps a slot from posting twice keeps a commit of its own**, on disk before the
  publisher is called. No transaction is open while anything is awaited or told.

## Consequences

- The checks look only at how things stand, so one check after the group gives the same notices.
- A stop between the commit and the notices leaves a token or pool notice to the check made at the
  next start.
- A slot that can never be written still stops the tick there, as it did before: the slots after it
  wait, and nothing posts.
