# ADR 0011: The time of the last tick is stored every five minutes, not on every tick

## Status

Accepted, December 24, 2026. Replaces one detail of [ADR 0007](0007-scheduling.md): that each tick
records when it started and when it ended.

## Context

The timer ticks every 30 seconds, and each tick stored the time twice, at its start and at its
end. Each write is flushed to disk: about 5,760 commits and 24 MB of writes a day on a home
server, with nobody using Selects. The stored time has one use: after a stop, the first tick looks
back to it, to record the slots the stop missed. Late is told apart from downtime by the last tick
kept in memory, not by the stored one.

## Decision

- **A tick stores its time only when the stored one is at least five minutes old**, checked at its
  start and again at its end, so a tick held up by a long post still stores its end. The first tick
  ever stores its time.
- **A stored time ahead of the clock is replaced at once.** The clock was set back; left alone,
  the stored time would hide the slots a later stop missed until the clock passed it.
- **The time in memory stays exact**, set as each tick ends, so found late and missed are told
  apart as before.

## Consequences

- After a stop, the first tick may look back up to five minutes further than the last tick. That
  records nothing new: the slots of those minutes were recorded by the ticks that ran then, up to a
  day ahead, a recorded run is never replaced, and a slot added or changed since never comes round
  for a time before its change.
- If a run were ever recorded from those minutes, it could not post at that tick: they are looked
  at only when they are past the grace period.
- The interval must stay well under a day. A tick held up for longer than the day it planned leaves
  times nothing recorded, and those stay unrecorded only because its end is stored.
- An idle install makes about 288 of these commits a day instead of 5,760.
