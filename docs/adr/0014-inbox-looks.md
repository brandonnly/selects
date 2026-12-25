# ADR 0014: The inbox is looked at every five seconds, and a file in doubt waits two minutes

## Status

Accepted, December 25, 2026.

## Context

The inbox was scanned every two minutes, and a file was taken once it had gone ten seconds
unchanged. A dropped photo waited 70 seconds on average and 130 at worst. The slow timer also hid a
risk: a copy that pauses for more than ten seconds looks finished, and only the odds of a scan
falling in the pause kept it from being taken.

Decoding does not settle whether a file is whole. A cut JPEG or PNG is refused, but a JPEG or an
uncompressed TIFF given its full size before its contents can decode with part of the picture
missing, and a JPEG cut after its first picture decodes without the rest.

## Decision

- **The server looks at the inbox every five seconds.** The ten seconds unchanged stay: a shorter
  wait would take a copy that writes its end before its middle and pauses for a few seconds.
- **A look takes a file early only when it ends with the end marker of a JPEG or PNG, has no hole,
  and decodes.** Any other file waits until it has gone two minutes unchanged, then is added or
  rejected as before. A TIFF has no end marker, so every TIFF waits.
- **A file that failed for another reason, such as one that can't be read or moved, is tried again
  after two minutes**, not on every look.
- **"Scan inbox" skips both waits** and takes every file that has gone ten seconds unchanged. It
  never runs beside a look: it waits for the look to end, then scans.
- **An open Library asks every ten seconds for the newest IDs only**, and reads the lists again when
  they differ from what it shows.

## Consequences

- A JPEG or PNG is in the Library 10 to 15 seconds after its copy ends.
- A TIFF takes two minutes, which is longer than the old average, and so does a JPEG with data of
  the camera's own after its last picture.
- One case is not caught: a JPEG whose copy reserves the whole file on disk, writes its end before its
  middle, then pauses for more than ten seconds. It can decode, and a look will take it. Before,
  that took a scan falling in the pause.
