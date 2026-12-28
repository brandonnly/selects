# ADR 0016: The schedule is also checked at the moment a slot is due

## Status

Accepted, December 26, 2026. Adds to [ADR 0007](0007-scheduling.md), whose timer checks every 30
seconds.

## Context

The timer runs from whenever Selects started, so a slot started to post anywhere from 0 to 30
seconds after its time, about 15 on average.

## Decision

- **The 30-second interval stays, and one timer runs the same check when the next slot is due**, if
  that comes before the next interval. It is set again after each check and never for longer than an
  interval, so a far slot, a clock change or a sleeping machine is left to the interval.
- **A check decides from the database and the clock, never from what set it off.** A timer that
  fires early, or for a slot since skipped, moved or paused, posts nothing.
- **Checks never overlap.** A slot that comes due during one is checked again as it ends. One that
  the check could already have posted waits for the interval, so a slot that keeps failing is never
  tried in a loop.
- **An edit does not set the timer.** A slot saved, resumed or taken back from a skip less than one
  interval before its time may wait for the interval, as before.
- **Retries of a post already started keep their own 30-second timer.**

## Consequences

- A slot starts to post within a fraction of a second of its time while Selects runs, or as soon as
  a check under way at that moment ends.
- Pausing or skipping a few seconds after a slot's time is usually too late to catch it.
- The tolerance, the grace period and how late is told apart from downtime do not change: they
  count from the interval.
- A slot adds a check or two on its day. With no slot planned, no timer is set.
