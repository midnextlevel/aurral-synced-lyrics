# Technical notes

How Synced Lyrics works under the hood, its safety checks and limits, and how to run its tests. For installing and using the plugin, see the [README](../README.md).

## Overview

- Standalone Aurral plugin, plugin API 1. No core patch, custom image, npm packages or Aurral API key needed.
- Reads tags and duration with ffprobe, or with ffmpeg when ffprobe isn't installed. Since 3.3.0, Aurral's Docker image ships ffmpeg without ffprobe; the Proxmox community script installs both. Without ffprobe, the plugin reads the file's tags from ffmpeg's `ffmetadata` output and the duration and stream tags (Ogg, Opus) from the header ffmpeg prints when it opens the file.
- Tested with Node.js 22 and mocked LRCLIB responses: version 0.1.0 with ffprobe/ffmpeg 7.1, and version 0.1.1 with ffmpeg 6.1, both with and without ffprobe. It hasn't yet been integration-tested in a running Aurral server, or against the live LRCLIB service. The Test button checks local prerequisites only (ffprobe or ffmpeg, and a writable Library); it makes no LRCLIB request.

## How matching works

- **Existing sidecar first.** Any apparent timing markers, unsupported encoding, binary content, oversized files, symlinks and unrecognized subtitle formatting are protected. Plain sidecars are protected unless **Upgrade existing plain .lrc files** is on.
- **Audio next.** ffprobe (or ffmpeg) reads the actual duration and common embedded lyric tags. A conservative ID3 SYLT/SLT frame check protects synchronized MP3 tags even when ffprobe and ffmpeg don't expose them. When embedded synced LRC text is available and an opted-in plain sidecar is masking it, the local text is reused instead of sending a network request. Existing embedded timed lyrics are otherwise left untouched.
- **LRCLIB lookup.** Query `/api/get` with artist, title, album when available, and duration. If it returns plain-only lyrics or no usable exact match, query `/api/search` with artist and title. A credible exact instrumental result stops further searching.
- **Strict matching.** Normalized artist and title must be equal, and the duration difference at most two seconds. Conservative alternate-version checks are applied against album names; the same album is preferred, then the closest duration. Competing equally ranked results with different timed lyrics are rejected. Results must have timed, non-empty lines within a plausible duration. A strict match can miss legitimate variants; this is intentional.
- **Saving.** Only synchronized `.lrc` sidecars are saved. Plain remote lyrics are never written, and audio tags are never modified. Missing files are created with an exclusive hard link from a fully staged file, which prevents overwrites if a sidecar appears during a lookup. Upgrades create a uniquely named `*.lrc.synced-lyrics-*.bak` backup and atomically replace the sidecar after rechecking its content and file fingerprint.
- **Caching and rate limits.** Misses, ambiguous results and instrumentals are cached in the plugin's private data folder for 14 days by default. Network failures don't count as misses. After a 429 or 503, the plugin honors `Retry-After` and adds jitter. Requests run one at a time, at least 500 ms apart.

## Preview mode

All switches default to off, because Aurral initializes boolean settings to false. In preview, the manual actions work without the scheduled scan or download events. Preview can write plugin-private queue, cache and cursor state, but never touches the media folder.

A download event handled in preview is consumed. After you turn on **Save lyrics files**, rerun the manual action or enable the backfill to revisit those tracks. Misses found in preview may stay cached for scheduled runs; manual actions bypass the cache.

## Scheduling

- The schedule runs every 15 minutes. Finished downloads wait at least two minutes to settle and are handled at a later run; a busy server may take longer.
- Nightly scans start in a six-hour window from **Nightly start hour** (server local time) and continue unfinished work on later runs and nights. The traversal uses a persistent directory cursor; entries added behind the cursor are picked up on a later sweep.
- Each scheduled run caps work at 1,000 inspected tracks and 80 network lookups by default (one lookup may make two HTTP requests). Timeouts, batch limits and cooldowns pause work.
- Failed or missing file events get bounded retries; the nightly scan can revisit them.

## Safety and limitations

- **Plugin API.** Plugins left beta in Aurral 3.3.0. This release targets plugin API 1 and was checked against Aurral 3.3.0's code. There's no playback-response hook, so timed lyrics become available once the sidecar is written, and a song that's already playing may need reopening. The `track.played` event isn't used because it doesn't supply a file path.
- **Scope.** Only files inside the writable Aurral Library are processed. Hidden and internal folders, linked files and folders, name collisions, externally indexed read-only folders and OS-denied writes are skipped. List any nested read-only mounts under **Additional excluded folders**, and keep read-only mounts read-only at the OS or container level. Temporary flow tracks (`_flows`) are opt-in.
- **Embedded timing detection is best effort.** ffprobe and ffmpeg don't expose every unusual lyric format. Uncommon codecs, missing metadata or duration, filesystems without hard links, and ambiguous matches can be skipped. On filesystems without hard links, creating a file fails on purpose rather than falling back to a write that could be left partial.
- **Other lyrics writers.** If you upgrade plain sidecars, turn off other lyrics writers, including the official Metadata plugin's lyrics options. A recheck plus atomic rename narrows the race with another writer on the same filesystem but can't remove it. Leave upgrades off for maximum protection. Existing timed sidecars are never intentionally replaced. External media managers can still change files on their own.
- **Permissions.** The plugin runs as Aurral, not in a separate sandbox, and writes `.lrc` files with Aurral's rights. On the community-script LXC, Aurral runs as root inside the container.
- **Privacy.** For each lookup, artist, title, album and duration go to LRCLIB over HTTPS. No audio, file paths, listening history or API keys are sent. Requests identify the plugin and this repository in their User-Agent; **LRCLIB client contact** replaces that with your own URL or email. Logs contain local file paths.
- **History.** Saved and upgraded songs are appended to `history.log` in the plugin's data folder, one tab-separated line each: server-local time with its UTC offset, change, source, artist, title, album, file. Previews aren't recorded. Past 256 KB, the file is trimmed to the newest 500 lines. Aurral caps plugin messages at 500 characters, so song lists in action summaries and the Test result end with "(+N more)" when they don't fit.
- **Counts.** `stats.json` in the plugin's data folder holds the number of songs fixed (saved or upgraded, not previews), when counting began, a per-day count for the last 31 days, and the tally of the last finished library sweep. The sweep in progress keeps its tally in `sweep.json`. Each scanned song counts once per sweep as fixed, already timed (a timed `.lrc` or timed embedded lyrics), none found (no match, ambiguous or instrumental, including recent results reused from the retry cache), or skipped (everything else). A sweep that version 0.1.2 or older started is counted from where 0.1.3 picked it up, and the Test result says so.
- **Cache size.** The miss cache can grow with library size. To clear it, turn the plugin off and delete the `cache` folder in its data folder.
- **No guarantees.** LRCLIB availability and matching aren't guaranteed.

## Undoing changes

Turn off the plugin and its scheduled and event switches. Aurral's **Remove** deletes the plugin folder and its private state, but doesn't remove `.lrc` files it wrote; delete new ones by hand if you don't want them. If a plain sidecar was upgraded, review its `.bak` backup and copy it back to the original `.lrc` path while all lyrics writers are off. Keep the backups until you're satisfied; the plugin never deletes them. Audio files are never changed, and Aurral's built-in lyrics behavior stays the same.

## Development

The repository holds the plugin folder (`synced-lyrics/`) and its tests. With Node.js 22 or newer and ffmpeg/ffprobe on `PATH`, run:

```sh
npm test
```

No `npm install` is needed. The tests synthesize short audio files and lyric fixtures, mock HTTP responses and use temporary directories. They don't contact LRCLIB or write to a real music library.

## References

- [Aurral plugin API](https://docs.aurral.org/api/plugins/)
- [Aurral plugins guide](https://docs.aurral.org/plugins.md)
- [Aurral plugin administration](https://docs.aurral.org/admin/plugins/)
- [LRCLIB API](https://lrclib.net/docs)
- [Aurral v3.3.0 Dockerfile](https://github.com/lklynet/aurral/blob/v3.3.0/Dockerfile)
