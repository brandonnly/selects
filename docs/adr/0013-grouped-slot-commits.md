# ADR 0013: Slots recorded or settled together share one commit

## Status

Accepted, December 25, 2026. Adds to [ADR 0007](0007-scheduling.md).

## Context

The first tick after a long stop records every slot the stop missed, then settles each as missed.
Each of those writes had a commit of its own, all in one block that every request waited for. Thirty
days off with three slots a day made 185 commits.

## Decision

- **The runs a plan records are one transaction, and so are the late, missed and paused slots one
  tick settles.** Nothing else is grouped: choosing next up writes as before.
- **A group that fails is written again one by one**, each in a commit of its own, as before there
  were groups. So a slot that can never be written holds back no slot before it.
- **The notify hook is still told of each slot, in order, after the group is committed.** The token
  and pool checks run each time and count the pool rather than read it.
- **The claim that keeps a slot from posting twice keeps a commit of its own**, on disk before the
  publisher is called. No transaction is open while anything is awaited or told.

## Consequences

- A stop between the commit and the notices leaves a token or pool notice to the check made at the
  next start: the checks look only at how things stand.
- A slot that can never be written still stops the tick there, as it did before: the slots after it
  wait, and nothing posts.
