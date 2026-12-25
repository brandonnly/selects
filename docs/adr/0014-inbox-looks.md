# ADR 0014: The inbox is looked at every five seconds, and a file in doubt waits a minute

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
- **A look takes a file early only when it ends with the end marker of a JPEG or PNG, has no hole
  and no run of 64 KB of zeros, and decodes.** Any other file waits until it has gone a minute
  unchanged, then is added or rejected as before. A TIFF has no end marker, so every TIFF waits.
- **64 KB of zeros stands for a part not written yet.** A JPEG metadata segment holds at most 65,533
  bytes, so a camera's padding is always shorter, and compressed picture data of that many zeros
  takes millions of pixels of one flat color. Such a photo only waits the minute.
- **A file that failed for another reason, such as one that can't be read or moved, is tried again
  after two minutes**, not on every look.
- **"Scan inbox" skips these waits** and takes every file that has gone ten seconds unchanged. It
  never runs beside a look: it waits for the look to end, then scans.
- **An open Library asks every ten seconds for the newest IDs only**, and reads the lists again when
  they differ from what it shows.

## Consequences

- A JPEG or PNG is in the Library 10 to 15 seconds after its copy ends.
- A TIFF takes 60 to 65 seconds, and so does a JPEG with data of the camera's own after its last
  picture, or a photo on a filesystem that compresses it below its size. The old average was 70.
- A look can still take a JPEG early when its copy reserves the whole file on disk, has written its
  end, has only gaps shorter than 64 KB left, and pauses for more than ten seconds.
- A copy that pauses for more than a minute is tried as it stands. A cut one is rejected; one that
  reserved its full size can decode and be added. Before, both took a scan falling in the pause.
