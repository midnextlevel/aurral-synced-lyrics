# Synced Lyrics for Aurral

**Version 0.1.0 - preview release.** Standalone Aurral plugin API 1. No core patch, custom image, npm packages, or Aurral API key required. This plugin has been tested locally with Node.js 22, ffprobe/ffmpeg 7.1 and mocked LRCLIB responses; it has not yet been installed or integration-tested in a running Aurral server. Aurral v3.2.0's Dockerfile includes ffprobe.

## Install (Docker / Unraid)

1. Back up your Aurral configuration and any existing lyric sidecars. Extract `synced-lyrics-0.1.0.zip`.
2. Place the extracted `synced-lyrics` directory inside the host directory mounted as Aurral's `/config`, under `plugins`. The files inside the container must be `/config/plugins/synced-lyrics/manifest.json` and `/config/plugins/synced-lyrics/index.js`. Do not create an extra nested `synced-lyrics` directory.
3. In Aurral, open Settings > Plugins. Select Synced Lyrics. Enable the plugin and its actions. Keep **Save lyrics files** OFF initially. Click Test to check local prerequisites (ffprobe and writable Library). No live LRCLIB request is made by Test.
4. Open a library track or album menu and select **Find timed lyrics**. It runs as an admin-only background action. Check the completion message and Settings > Status > Logs (look for `plugin:synced-lyrics` or `[synced-lyrics]`). A preview does not modify audio or lyrics files.
5. Once satisfied with the preview, enable **Save lyrics files** and repeat the action. Check for a matching `.lrc` beside the audio, then reopen/replay the track in Aurral. Other media players may require their own refresh or scan.
6. Enable **Process new downloads** and/or **Backfill existing library nightly** and leave the corresponding event and schedule capabilities enabled. The scheduler runs every 15 minutes. Downloads wait at least two minutes to settle and are handled at a subsequent run; an unloaded or busy server may take longer. Nightly scans start in the configured six-hour window and continue unfinished work on later runs/nights.

### Example shell commands

Run on your Docker host, replacing the container name and host config path with your own values. Unraid often uses `/mnt/user/appdata/aurral` but the actual mount can differ. Use the host path that corresponds to `/config`, not your media folder.

```sh
# inspect the actual config mount and ffprobe
# (replace aurral if your container name differs)
docker inspect aurral --format '{{range .Mounts}}{{println .Source " -> " .Destination}}{{end}}'
docker exec aurral ffprobe -version

# Example only: use the directory that you verified above.
mkdir -p /mnt/user/appdata/aurral/plugins
unzip synced-lyrics-0.1.0.zip -d /mnt/user/appdata/aurral/plugins
```

Ensure the plugin files are readable by Aurral's configured UID/GID. Do not use chmod 777 or change ownership of the entire library. Aurral discovers local plugin folders when opening Settings > Plugins; restart the container only if discovery or a code update requires it. For local updates, turn the plugin off before replacing the folder and enable it again afterward.

To install from GitHub instead, paste `https://github.com/midnextlevel/aurral-synced-lyrics` under Settings > Plugins > Install from a link. LRCLIB requests identify the plugin and this repository in their User-Agent; the LRCLIB contact setting overrides that with your own URL or email.

## Install (Proxmox LXC)

These steps are for Aurral installed with the [Proxmox VE community script](https://github.com/community-scripts/ProxmoxVE/blob/main/ct/aurral.sh). That script runs Aurral as the `aurral` systemd service, keeps its data in `/opt/aurral_data` (set by `AURRAL_DATA_DIR` in `/opt/aurral/aurral.env`), and installs ffmpeg, so ffprobe is already there.

**Option A: install from a link.** In Aurral, open Settings > Plugins > Install from a link and paste `https://github.com/midnextlevel/aurral-synced-lyrics`. Then follow steps 3-6 above.

**Option B: copy the folder by hand.** Run these on the Proxmox host, replacing `<CTID>` with Aurral's container ID:

```sh
# check Aurral's data folder and that ffprobe is present
pct exec <CTID> -- grep AURRAL_DATA_DIR /opt/aurral/aurral.env
pct exec <CTID> -- ffprobe -version

# download the plugin into Aurral's plugins folder
pct exec <CTID> -- bash -c 'set -e
cd /tmp
curl -fsSL https://github.com/midnextlevel/aurral-synced-lyrics/archive/refs/heads/main.tar.gz | tar xz
mkdir -p /opt/aurral_data/plugins
cp -r aurral-synced-lyrics-main/synced-lyrics /opt/aurral_data/plugins/
rm -rf aurral-synced-lyrics-main'
```

If `AURRAL_DATA_DIR` points somewhere else, use that folder in place of `/opt/aurral_data`. The plugin must end up at `/opt/aurral_data/plugins/synced-lyrics/manifest.json`, because Aurral only accepts a plugin folder named after the plugin's id. Then open Settings > Plugins and follow steps 3-6 above.

Notes for LXC installs:

- **Aurral updates keep the plugin.** The community script's `update` replaces `/opt/aurral` but leaves `/opt/aurral_data`, so the plugin, its settings and its state survive.
- **Library permissions.** The plugin writes `.lrc` files with the same rights as Aurral, which runs as root inside the container. If Aurral can save downloads into your Library (a bind mount or an NFS share, for example), the plugin can save lyrics there too. If Test says the Library isn't writable, fix the mount rather than the plugin.
- **The nightly hour uses the container's clock.** Check it with `pct exec <CTID> -- date`. To change it, run `pct exec <CTID> -- timedatectl set-timezone <Region/City>`, then `pct exec <CTID> -- systemctl restart aurral`.
- **Hard links.** New `.lrc` files are created with a hard link so they never overwrite anything. Local disks and NFS shares usually support this; some FUSE and SMB mounts don't. Try one album with Save lyrics files on before turning on the nightly backfill.
- **Logs:** `pct exec <CTID> -- journalctl -u aurral --since "1 hour ago" --no-pager | grep -i synced-lyrics`

## Settings

| Setting | Initial value | Meaning |
|---|---|---|
| Save lyrics files | Off | Preview; turn on to actually save files |
| Process new downloads | Off | Queue `download.finished` events |
| Backfill existing library nightly | Off | Opt-in scheduled library traversal |
| Upgrade existing plain .lrc files | Off | Explicitly allow upgrading recognizable UTF-8 plain sidecars, with backup |
| Include temporary flow tracks | Off | Include `_flows` when wanted |
| Nightly start hour | 3 | Server local time; six-hour work window |
| Maximum tracks to look up per scheduled run | 80 | 10-200; a lookup may make two HTTP requests |
| Retry missing timed lyrics after | 14 days | 1-90; manual actions ignore the negative cache |
| Additional excluded folders | Empty | Comma-separated paths, relative to Library or absolute |
| LRCLIB client contact | Empty | Optional project HTTPS URL or contact email |

All switches default off because Aurral initializes boolean settings to false. With preview enabled, the manual actions work without enabling scheduled scanning or download events. Preview can write plugin-private queue/cache/cursor state, but never the media folder. A completed preview download queue item is consumed; after enabling writes, rerun manual actions or enable backfill to revisit previews. Preview misses may remain cached for scheduled runs; manual actions bypass them.

## How matching works

- Read the existing sidecar first. Any apparent timing markers, unsupported encoding, binary content, oversized files, symlinks and unrecognized subtitle formatting are protected. Plain sidecars are protected unless the upgrade switch is explicitly enabled.
- Inspect the audio using ffprobe, including actual duration and common embedded lyric tags. A conservative ID3 SYLT/SLT frame check protects synchronized MP3 tags even when ffprobe does not expose them. When embedded synced LRC text is available and an opted-in plain sidecar is masking it, reuse the local text instead of sending a network request. Existing embedded timed lyrics otherwise remain untouched.
- Query LRCLIB `/api/get` with artist, title, album when available, and duration. If it returns plain-only lyrics or no usable exact match, query `/api/search` with artist and title. A credible exact instrumental result stops further searching.
- Require normalized artist/title equality and duration difference at most two seconds. Apply conservative alternate-version checks against album names, favor the same album, then closest duration. Reject competing equally ranked results with differing timed lyrics. Require actual timed nonempty lines within a plausible duration. A strict match can miss legitimate variants; this is intentional.
- Save only synchronized `.lrc` sidecars. Never write plain remote lyrics or modify audio tags. Missing files are created with an exclusive hard link from a staged complete file, preventing overwrites if a sidecar appears during a lookup. Upgrades create a uniquely named `*.lrc.synced-lyrics-*.bak` backup and atomically replace the sidecar after rechecking its content and file fingerprint.
- Save misses/ambiguity/instrumental results in plugin-private cache for 14 days by default. Network failures do not become misses. Backoff after 429/503 honors Retry-After and adds jitter; requests run sequentially with at least 500 ms between them.

## Safety and limitations

- Aurral's plugin API is beta. This release targets API 1 as documented for the 3.2.0 era; verify after updates. There is no native playback-response hook, so timed lyrics become available after the sidecar is written. The current playing session may require reopening the track. No `track.played` event is used because the documented event does not supply a file path.
- Only files inside the writable Aurral Library are processed. The plugin skips hidden/internal directories, linked files/directories, name collisions, externally indexed read-only folders, and OS-denied writes. If you have nested read-only mounts within the Library, list them under Additional excluded folders. Keep read-only mounts read-only at the OS/container level. Temporary flow tracks are opt-in.
- Embedded timing detection is best effort: ffprobe does not expose every unusual lyric format. Existing audio files are never edited. Uncommon codecs, missing metadata/duration, hardlink-unsupported filesystems, or ambiguous matches can be skipped. The no-overwrite create path intentionally fails rather than falling back to a potentially partial write on filesystems that do not support hardlinks.
- If upgrading plain sidecars, stop other lyrics writers, including the official Metadata plugin's lyrics-writing options. A recheck plus atomic rename minimizes races, but cannot eliminate the final check/rename race with an unrelated writer on the same filesystem. Disable upgrades for maximum protection. Existing timed sidecars are never intentionally replaced. External media managers can independently change files.
- Plugin runs as Aurral, not in a separate permission sandbox. It sends artist/title/album/duration to LRCLIB over HTTPS; no audio bytes, file paths, user history or API key are sent by the plugin. Logs contain local file paths. Review the source and start with a small album in preview.
- Nightly traversal uses a persistent directory cursor. Entries added behind a cursor are picked up on a later sweep. Timeouts, batch limits and cooldowns pause work. Large libraries may take several nights; the scheduled job caps work at 1,000 inspected tracks and 80 network lookups by default per call. The optional negative cache may grow with library size; remove the plugin-private `cache` directory while disabled to clear it. Failed/missing file events get bounded retries; nightly scanning can revisit them.
- LRCLIB availability and matching are not guaranteed. No live LRCLIB service or actual Aurral installation was tested in the build environment. The Test button checks local prerequisites only.

## Rollback

Turn off the plugin and its scheduled/event capabilities. Aurral's Remove deletes its plugin folder and private state; it does not undo written `.lrc` files. New files may be manually removed if unwanted. If a plain sidecar was upgraded, review its `.bak` backup and copy it back to the original `.lrc` path while all lyrics writers are off. Retain backup files until satisfied; they are never automatically deleted by this plugin. Audio is not changed by the plugin. Aurral's built-in lyrics behavior remains unchanged.

## Development

The repository includes the plugin folder (`synced-lyrics/`) and its tests. With Node.js 22+ and ffmpeg/ffprobe on PATH, run:

```sh
npm test
```

No npm install is required. Tests synthesize short audio files and lyric fixtures, mock HTTP responses, and use temporary directories. They do not contact LRCLIB or write to a real music library.

API references:
- https://docs.aurral.org/api/plugins/
- https://docs.aurral.org/plugins.md
- https://docs.aurral.org/admin/plugins/
- https://lrclib.net/docs
- https://github.com/lklynet/aurral/blob/v3.2.0/Dockerfile
