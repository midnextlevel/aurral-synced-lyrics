// Playlist menu action, the history of saved lyrics, and the song lists in messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPlugin, readHistory } from '../synced-lyrics/index.js';

const lyrics = '[00:00.00] Synthetic test line\n[00:01.00] Another test line';
const meta = { title: 'Test Track', artist: 'Test Artist', album: 'Test Album', duration: 120, embedded: false };
const lrc = p => p.slice(0, -path.extname(p).length) + '.lrc';
const exists = p => fs.access(p).then(() => true, () => false);

// LRCLIB stand-in: answers every exact lookup with timed lyrics for the title asked for.
function lrclib() {
  const calls = [];
  const fetch = async url => {
    calls.push(url);
    const u = new URL(url);
    if (!u.pathname.endsWith('/get')) return new Response('[]', { status: 200 });
    return new Response(JSON.stringify({
      trackName: u.searchParams.get('track_name'), artistName: meta.artist, albumName: meta.album,
      duration: 120, instrumental: false, syncedLyrics: lyrics,
    }), { status: 200 });
  };
  return { fetch, calls };
}
// Probe stand-in: the file name (without extension) is the song title.
const probe = async file => ({ ...meta, title: path.basename(file, path.extname(file)) });

async function fixture(t, settings = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'synced-lyrics-history-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const libraryFolder = path.join(dir, 'library'), dataFolder = path.join(dir, 'data');
  await fs.mkdir(libraryFolder); await fs.mkdir(dataFolder);
  const track = async name => {
    const p = path.join(libraryFolder, name);
    await fs.writeFile(p, 'fake audio fixture');
    return { path: p, title: path.basename(name, path.extname(name)), artist: meta.artist };
  };
  return { libraryFolder, dataFolder, settings, track };
}

test('playlist menu action finds lyrics for every song in the playlist', async t => {
  const f = await fixture(t, { writeFiles: true });
  const tracks = [await f.track('First Song.flac'), await f.track('Second Song.mp3')];
  const plugin = createPlugin({ probe, fetch: lrclib().fetch });
  const res = await plugin.actions.findPlaylist({ ...f, playlist: { id: 'p1', name: 'Mix', kind: 'playlist', tracks } });
  for (const track of tracks) assert.equal(await fs.readFile(lrc(track.path), 'utf8'), lyrics + '\n');
  assert.match(res.message, /2 saved/);
  assert.match(res.message, /Saved: Test Artist – First Song; Test Artist – Second Song\.$/);
});

test('saved songs go into the history; previews do not', async t => {
  const preview = await fixture(t);
  const a = await preview.track('Preview Song.flac');
  const res = await createPlugin({ probe, fetch: lrclib().fetch }).actions.findTracks({ ...preview, tracks: [a] });
  assert.match(res.message, /Would save: Test Artist – Preview Song\./);
  assert.deepEqual(await readHistory(preview.dataFolder), []);
  assert.equal(await exists(lrc(a.path)), false);

  const f = await fixture(t, { writeFiles: true });
  const b = await f.track('Kept Song.flac');
  await createPlugin({ probe, fetch: lrclib().fetch }).actions.findTracks({ ...f, tracks: [b] });
  const history = await readHistory(f.dataFolder);
  assert.equal(history.length, 1);
  assert.equal(history[0].status, 'saved');
  assert.equal(history[0].source, 'LRCLIB exact');
  assert.equal(history[0].artist, 'Test Artist');
  assert.equal(history[0].title, 'Kept Song');
  assert.equal(history[0].album, 'Test Album');
  assert.equal(history[0].file, b.path);
  assert(Date.now() - Date.parse(history[0].at) < 60_000);
});

test('Test shows the latest saved songs', async t => {
  const f = await fixture(t, { writeFiles: true });
  const plugin = createPlugin({ probe, fetch: lrclib().fetch });
  assert.match((await plugin.test(f)).message, /No lyrics saved yet\.$/);
  await plugin.actions.findTracks({ ...f, tracks: [await f.track('Older Song.flac')] });
  await plugin.actions.findTracks({ ...f, tracks: [await f.track('Newest Song.flac')] });
  assert.match((await plugin.test(f)).message, /Latest saved \(just now\): Test Artist – Newest Song; Test Artist – Older Song\.$/);
});

test('long song lists are cut to fit the 500-character message limit', async t => {
  const f = await fixture(t, { writeFiles: true });
  const tracks = [];
  for (let i = 1; i <= 40; i++) tracks.push(await f.track(`A rather long song title for testing message length number ${i}.flac`));
  const res = await createPlugin({ probe, fetch: lrclib().fetch }).actions.findTracks({ ...f, tracks });
  assert(res.message.length <= 500, `message is ${res.message.length} characters`);
  assert.match(res.message, /40 saved/);
  assert.match(res.message, / \(\+\d+ more\)$/);
  assert.equal((await readHistory(f.dataFolder)).length, 40);
  assert((await createPlugin({ probe, fetch: lrclib().fetch }).test(f)).message.length <= 500);
});


test('history keeps the newest entries when it grows large', async t => {
  const f = await fixture(t, { writeFiles: true });
  const old = Array.from({ length: 1500 }, (_, i) =>
    [new Date(2026, 0, 1).toISOString(), 'saved', 'LRCLIB exact', 'Old Artist', `Old ${i} ${'x'.repeat(150)}`, 'Old Album', `/music/old-${i}.flac`].join('\t')).join('\n') + '\n';
  await fs.writeFile(path.join(f.dataFolder, 'history.log'), old);
  await createPlugin({ probe, fetch: lrclib().fetch }).actions.findTracks({ ...f, tracks: [await f.track('Fresh Song.flac')] });
  const history = await readHistory(f.dataFolder, 10_000);
  assert.equal(history.length, 500);
  assert.equal(history.at(-1).title, 'Fresh Song');
  assert.equal(history[0].title.startsWith('Old 1001 '), true);
});
