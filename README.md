# Synced Lyrics for Aurral

Lyrics that scroll along with the music, for the songs in your [Aurral](https://github.com/lklynet/aurral) library.

This plugin looks up timed lyrics on [LRCLIB](https://lrclib.net), a free lyrics database, and saves them as a small `.lrc` file next to each song. Aurral, and music apps that support synced lyrics, then show each line as it's sung.

- **Your music files are never changed.** Lyrics go in a separate file beside each song.
- **It never overwrites lyrics you already have.** Songs that already have timed lyrics are left alone.
- **It would rather skip a song than save the wrong lyrics.** Artist, title and length all have to match.
- **It starts in preview mode,** so you can see what it would do before it saves anything.

> **Early version (0.1.4).** Start with preview mode on one album, and check the results before you turn on saving or the automatic options. If you have `.lrc` files you care about, back them up first.

## What you need

- Aurral 3.2.0 or newer (checked against 3.3.0)
- A music library folder that Aurral is allowed to write to
- ffmpeg. The plugin uses ffprobe when it's there and ffmpeg otherwise. Aurral's Docker image includes ffmpeg, and the Proxmox community-script LXC includes both, so there's nothing to install.

## Install

1. In Aurral, go to **Settings → Plugins**.
2. Press **Install from link** at the top of the page (on Aurral 3.2 and older, the box is already on the page). Paste this link and press **Check**:
   ```
   https://github.com/midnextlevel/aurral-synced-lyrics
   ```
3. Press **Install**.

<details>
<summary>Prefer to copy the files yourself? (Docker, Unraid, Proxmox LXC)</summary>

The goal is to put this repository's `synced-lyrics` folder in Aurral's plugins folder, so that you end up with `plugins/synced-lyrics/manifest.json`. The **Install from link** box in **Settings → Plugins** shows where that plugins folder is. Keep the folder name `synced-lyrics` exactly, and don't put it inside another folder.

**Docker or Unraid.** The plugins folder is inside the folder you mounted as Aurral's `/config` (on Unraid, often `/mnt/user/appdata/aurral`). To see your mounts, run `docker inspect aurral --format '{{range .Mounts}}{{println .Source " -> " .Destination}}{{end}}'` on the host. Download this repository (**Code → Download ZIP**), unzip it, and copy the `synced-lyrics` folder into `plugins` there. Make sure Aurral's user can read the files, but don't `chmod 777` anything.

**Proxmox LXC (community script).** Run this on the Proxmox host, with your container's ID in place of `<CTID>`:

```sh
pct exec <CTID> -- bash -c 'set -e
cd /tmp
curl -fsSL https://github.com/midnextlevel/aurral-synced-lyrics/archive/refs/heads/main.tar.gz | tar xz
mkdir -p /opt/aurral_data/plugins
cp -r aurral-synced-lyrics-main/synced-lyrics /opt/aurral_data/plugins/
rm -rf aurral-synced-lyrics-main'
```

This assumes Aurral's data is in `/opt/aurral_data`, the script's default. To check, run `pct exec <CTID> -- grep AURRAL_DATA_DIR /opt/aurral/aurral.env`. Updating Aurral with the community script keeps the plugin and its settings.

Then open **Settings → Plugins** in Aurral.

</details>

## First run: try it safely

1. In **Settings → Plugins**, open **Synced Lyrics** and turn it on. Leave its other switches on, including the three **Find timed lyrics** ones (album, track and playlist menus).
2. Leave **Save lyrics files** off for now. That's preview mode: the plugin only reports what it would do.
3. Press **Test**. It checks that ffprobe or ffmpeg is there and that your library folder can be written to, and lists the latest songs that got lyrics. (It doesn't contact LRCLIB.)
4. Go to an album in your library, open its menu, and choose **Find timed lyrics**. It runs in the background. When it's done, you'll see a summary like:
   > Synced Lyrics preview: 12 checked, 12 LRCLIB lookups, 10 would save, 2 no timed match. Would save: Paramore – Misery Business; Paramore – crushcrushcrush; …
5. Happy with it? Turn on **Save lyrics files**, and choose **Find timed lyrics** on the album again. A `.lrc` file now appears next to each song that got lyrics.
6. Play one of the songs. If the lyrics don't show yet, close and reopen the song. Other music apps may need to rescan your library first.

## Let it run by itself

Once you trust the results, the plugin can keep your library covered. On its settings page:

- **Process new downloads:** new songs get lyrics shortly after Aurral downloads them. The plugin checks every 15 minutes, and gives each download a couple of minutes to settle first.
- **Backfill existing library nightly:** each night, starting at the **Nightly start hour**, the plugin works through the songs you already have, for up to six hours. A big library takes a few nights; it picks up where it left off.

These need the plugin's **download.finished** and **Every 15 minutes** switches. They're on unless you turned them off.

## Run it on demand

Choose **Find timed lyrics** from the menu of an album, a song, or a playlist, including playlists you imported. A playlist runs through all of its songs at once. These always look again, even for songs that had no match recently.

Aurral has no button to scan your whole library on demand. To start the backfill now, set **Nightly start hour** to the current hour on the server's clock; it starts at the next 15-minute run.

## See what it changed

Aurral doesn't let plugins add their own pages, so the plugin shows its results in these places:

- **After Find timed lyrics:** the summary lists the songs that got lyrics (in preview, the ones that would).
- **Test button:** shows how many songs it has fixed (in total and today), the counts from the library sweep, and the latest songs that got lyrics:
  > Ready in write mode; ffprobe available. Downloads on, nightly backfill on. Fixed 312 songs since 5 Dec (87 today). Last full library sweep (finished 6 Dec 00:41): 2,431 songs: 312 fixed, 1,690 already had timed lyrics, 388 none found on LRCLIB, 41 skipped. Latest saved (12 min ago): Paramore – Born for This; …

  While a sweep is still going, it shows **Library sweep so far** instead. "Skipped" covers songs it leaves alone on purpose, such as ones with a plain `.lrc` file you haven't allowed it to upgrade, or files missing an artist, title or length. Counting starts with version 0.1.3, so songs fixed by earlier versions aren't in the total; the next full sweep counts them under "already had timed lyrics".
- **Aurral's log:** **Settings → Status → Logs**, search for `synced-lyrics`. Each song gets a line like `Saved timed lyrics (LRCLIB exact): Paramore – Misery Business — /music/Paramore/Riot!/01 Misery Business.flac`, including songs from the nightly backfill. After each run that checked any songs, a `Totals:` line repeats the counts from the Test button.
- **The full history:** the last 500 songs that got lyrics, with the time, artist, title, album and file, one per line in `history.log` in the plugin's data folder. In Docker that's `/config/plugin-data/synced-lyrics/history.log`. On a Proxmox LXC, show the latest 30 with:
  ```sh
  pct exec <CTID> -- tail -n 30 /opt/aurral_data/plugin-data/synced-lyrics/history.log
  ```

## Settings

| Setting | Starts as | What it does |
| --- | --- | --- |
| **Save lyrics files** | Off | Off is preview mode: nothing is saved. Turn on to save `.lrc` files. |
| **Process new downloads** | Off | Adds lyrics to new downloads automatically. |
| **Backfill existing library nightly** | Off | Adds lyrics to the songs you already have, a batch each night. |
| **Upgrade existing plain .lrc files** | Off | Replaces `.lrc` files that have lyrics without timing, when timed ones are found. A backup of the old file is kept. |
| **Include temporary flow tracks** | Off | Also adds lyrics to songs in Aurral's temporary Flow playlists, which Aurral may delete later. |
| **Nightly start hour** | 3 | When the nightly backfill starts, from 0 to 23, in the server's time. |
| **Maximum tracks to look up per scheduled run** | 80 | How many songs to look up each run, from 10 to 200. Lower is gentler on LRCLIB. |
| **Retry missing timed lyrics after** | 14 days | How long to wait before looking again for a song that had no lyrics, from 1 to 90 days. **Find timed lyrics** always looks again right away. |
| **Additional excluded folders** | Empty | Folders to skip, separated by commas. Use it for any read-only folders inside your library. |
| **LRCLIB client contact** | Empty | Optional. Your website or email, sent to LRCLIB so they can reach you if there's a problem. Without it, the plugin sends this repository's link. |

## Something not working?

The plugin writes what it does to Aurral's log. Go to **Settings → Status → Logs** and look for `plugin:synced-lyrics` or `[synced-lyrics]`. On a Proxmox LXC, you can also run `pct exec <CTID> -- journalctl -u aurral --since "1 hour ago" --no-pager | grep -i synced-lyrics` on the host.

| What you see | What to do |
| --- | --- |
| `ffprobe or ffmpeg is required but neither was found` | Install ffmpeg where Aurral runs. On an LXC: `apt install -y ffmpeg`. |
| `Library folder is not writable` | Aurral can't save into your music folder. Fix the folder's mount or permissions so Aurral can write there; the plugin uses the same access as Aurral. |
| A song got no lyrics | LRCLIB doesn't have timed lyrics for it, or nothing matched closely enough. Scheduled runs look again after 14 days; **Find timed lyrics** tries right away. |
| Lyrics saved, but not showing | Close and reopen the song. In other music apps, rescan your library. |
| Nothing is saved on a network share | The plugin creates files in a way that can't overwrite anything (a hard link), and some SMB and FUSE shares don't support that. Local disks and NFS shares work. Try one album before turning on the nightly backfill. |
| Backfill runs at the wrong hour | The hour is in the server's time zone. On an LXC, check it with `pct exec <CTID> -- date`. To change it, run `pct exec <CTID> -- timedatectl set-timezone <Region/City>`, then `pct exec <CTID> -- systemctl restart aurral`. |

If you use another lyrics plugin (like the lyrics options in Aurral's Metadata plugin), turn its lyrics saving off before you turn on **Upgrade existing plain .lrc files**, so the two don't write the same files.

## Privacy

For each song, the plugin sends LRCLIB the artist, title, album and length. Nothing else: no audio, file names, listening history or keys.

## Updating

When there's a new version, an **Update** button shows on the plugin in **Settings → Plugins**, and Aurral 3.3 and newer also lets you know in your inbox. If you copied the files yourself, turn the plugin off, replace the `synced-lyrics` folder with the new one, and turn it back on.

## Removing it or undoing changes

- **Remove** on the plugin's page deletes the plugin and its own data, including its history. The `.lrc` files it saved stay; delete them yourself if you don't want them.
- If you used **Upgrade existing plain .lrc files**, each replaced file has a backup next to it, named like `Song.lrc.synced-lyrics-….bak`. To undo, copy the backup over the `.lrc` file. The plugin never deletes these backups.
- Your music files were never changed, so there's nothing to undo there.

## More details

How matching works, the safety checks, and how to run the tests are in the [technical notes](https://github.com/midnextlevel/aurral-synced-lyrics/blob/main/docs/technical.md).

## License

MIT. See [LICENSE](https://github.com/midnextlevel/aurral-synced-lyrics/blob/main/LICENSE).
