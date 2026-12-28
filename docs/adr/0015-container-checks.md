# ADR 0015: A container is checked often in its first minute, then once a minute

## Status

Accepted, December 25, 2026. Replaces one detail of [ADR 0006](0006-publishing-safety.md): that
containers are polled once a minute.

## Context

Selects asked for a container's status at once and, if it was not finished, slept a full minute. A
photo Instagram had ready after two seconds was posted after 61. Everything the publisher does runs
one at a time, so the next due slot, a retry, "It was posted" and the removal of a frame waited as
long. The fake was checked every second, which hid it.

Meta says two things about asking:

- "We recommend querying a container's status once per minute, for no more than 5 minutes."
  ([Content publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing),
  about a container whose publishing returned no media ID)
- "Calls within 24 hours = 4800 * Number of Impressions"
  ([Rate limits](https://developers.facebook.com/docs/graph-api/overview/rate-limiting), for each
  app and user pair)

## Decision

- **A container is checked at once, then after waits of 1, 2, 4, 8, 15 and 30 seconds, then once a
  minute.** This departs from Meta's advice in the first minute only.
- **The limit stays five minutes, and the last check comes at the end of it.** The last wait is cut
  short to fit. Before, the time the requests took made the last check come at four minutes.
- **The fake is checked on the same schedule as the real API**, with no setting for it.
- **Instagram's own rate limit, code 80002, is a rate limit.** It was taken for a refusal of the
  photo, which holds a select back for 7 days ([ADR 0007](0007-scheduling.md)).

These must stay as they are, whatever the waits:

- The container ID is stored before the first check, and the time of the publish request before the
  request.
- Attempts run one at a time.
- Any status but `IN_PROGRESS` ends the wait, and so does any failed check, a rate limit included.
  The retry comes after 2, 5 or 8 minutes, never within the wait.
- The capture data is taken again after the last check, just before the publish call.

## Consequences

- A photo that is ready after 2 seconds is posted about 3 seconds after its container is made. One
  that takes over half a minute is posted about when it was before.
- A container costs at most 11 status requests in place of 5 or 6. A post whose four attempts all
  run out of time makes 51 requests in place of 27, and a day of 50 slots that all end so makes 2,550.
  Attempts that run out of time back to back all day make about 3,750. All are under the 4,800 that
  one impression a day allows.
- How long Instagram takes with a photo is unmeasured until the first live run.
- A location hidden just after a post starts is caught only if it is hidden before the publish call,
  which now comes after seconds in place of a minute.
