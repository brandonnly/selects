# ADR 0012: A deletion the bucket refuses is tried again after growing waits, at most five minutes

## Status

Accepted, December 24, 2026. Replaces one detail of [ADR 0006](0006-publishing-safety.md): that the
timer tries every key on the cleanup record on each run.

## Context

The timer runs every 30 seconds, and each run tried every key on the cleanup record again for as
long as the bucket refused. Five keys that could not be deleted made 14,400 requests a day, which
some providers bill. A bucket key that may write but not delete adds one more with each post. The
tries run in the same queue as publishing, and each can wait a minute for a bucket that does not
answer, so a pile of them held up posts.

A file on this record can be one that should not be public: a framed image that prints a location
hidden since, or an image removed from the gallery
([ADR 0008](0008-gallery-output.md)). While the bucket refuses, asking more often deletes nothing.
Once it accepts again, a wait is time the file stays public.

## Decision

- **The first three tries again come on the next runs, as before. Then the waits are 1, 2 and 5
  minutes, and 5 minutes for as long as the bucket refuses.** The cap is low because it is the
  longest a wait puts off a deletion the bucket would accept; the gallery's retries, which go up to
  an hour, keep nothing public that should not be.
- **A refusal about the bucket is asked about once.** No permission (`AccessDenied`, or keys the
  bucket does not know) and no answer would be the same for every key, so the keys refused that way
  share one wait. When it is over, one of them is asked about, a different one each time, and its
  answer stands for the rest. Any other failure may be about the key: each such key has a wait of
  its own.
- **A new key is tried at once**, whatever the others wait for, and does not put off their next
  try. Only a bucket that did not answer earlier in the same run puts it off, to the next try.
- **A deletion that works ends every wait**, as the bucket works again: every other key is due at
  once. A key deleted by the gallery while it waited counts as one too.
- **No key is passed over without a time set for its next try, and none leaves the record until
  it is deleted.**
- **The waits are kept in memory.** A restart tries every key at once. A clock set back ends every
  wait, so none grows by the time it was set back.

## Consequences

- A bucket that refuses every deletion gets about 290 requests a day, plus one for each key when it
  is new and after each restart, in place of 2,880 for each key.
- After a bucket is fixed, what waits is deleted up to five minutes later than before, and sooner
  if anything new is deleted or Selects is restarted.
- Failures that may be about the key still cost 288 requests a day for each key.
- A bucket that lets only some of the keys be deleted, after refusing all, can take longer: each
  key still refused that is asked about first puts the rest off by one wait. New keys are not
  affected.
- The gallery's own deletions do not tell these waits that the bucket works, unless the key was
  waiting.
