# ADR 0017: Text written by hand is trusted by when it was saved, not by what it says

## Status

Accepted, December 26, 2026.

## Context

A caption or alt text written for one select is posted as written
([ADR 0005](0005-caption-templates.md)). It can give the select's location, most often because it
was copied from the template before the location was hidden. [ADR 0004](0004-location-privacy-rules.md)
keeps coordinates out of everything Selects builds, and says nothing of this text. A check of what
it says misses some ways to write a place, whatever it looks for, and refuses ordinary captions with
numbers in them.

## Decision

- **Selects stores whether the text was last saved while the location was published.** Once the
  location is not (hidden on its own, in a privacy zone, or with no coordinates), such text stops
  the post before anything is uploaded. Post now, a dry run and the caption editor say why, slots
  pass the select over and the Queue screen lists it.
- **Its owner confirms it by saving it again**, changed or not, with the reason on screen. A save
  from an editor that still showed the location as published confirms nothing. Selects never takes
  anything out of the text itself: its owner would not see it happen.
- **Coordinates as Selects prints them are refused even then.** While the location is not published,
  text with coordinates of the select exactly as a frame or caption prints them, in degrees, minutes
  and seconds or in decimals, is not saved or posted. They are the file's, the edited ones, and any
  typed for the select before and since cleared or replaced. Selects keeps those only for this
  comparison: they are not shown, listed or logged, and are deleted with the select.
- **The text checked is the text sent.** Each privacy check of an attempt
  ([ADR 0006](0006-publishing-safety.md)) also needs the caption and alt text to read as they were
  built. Text replaced meanwhile is built and checked again.
- **The manifest goes by what the post recorded when it was sent.** A post sent with no published
  location lists text written by hand only when the post recorded that its owner had confirmed it.
  Otherwise it is listed as empty for good, whatever is done to the select later.

## Consequences

- Text saved before this was kept counts as saved while the location was published: when it was is
  not known. Its owner saves it once more before it posts, also for a select that never had a
  location. On posts already sent with no published location, it leaves the manifest.
- Coordinates cleared or replaced before this was kept are not known. Text that has them is stopped
  until its owner confirms it, and not refused after that.
- Nightly copies of the database ([ADR 0009](0009-notifications-and-backups.md)) made before a select
  was deleted keep its earlier coordinates until they rotate out.
- Text its owner confirmed is posted as written. A place it still gives in any other form is up to
  them.
- Text is sent as written while the location is published, also when the coordinates were edited to
  another place since it was saved.
