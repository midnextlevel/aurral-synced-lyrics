// "How many did it fix": the running total and the per-sweep tally shown by Test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPlugin } from '../synced-lyrics/index.js';

const lyrics = '[00:00.00] Synthetic test line\n[00:01.00] Another test line';
const lrc = p => p.slice(0, -path.extname(p).length) + '.lrc';

// LRCLIB stand-in: timed lyrics for every title except ones starting with "Missing".
const fetch = async url => {
  const u = new URL(url);
  const title = u.searchParams.get('track_name') ?? '';
  if (title.startsWith('Missing')) return u.pathname.endsWith('/get') ? new Response('', { status: 404 }) : new Response('[]');
  if (!u.pathname.endsWith('/get')) return new Response('[]');
  return new Response(JSON.stringify({ trackName: title, artistName: 'Test Artist', albumName: 'Test Album', duration: 120, instrumental: false, syncedLyrics: lyrics }));
};
// Probe stand-in: the file name (without extension) is the song title.
const probe = async file => ({ title: path.basename(file, path.extname(file)), artist: 'Test Artist', album: 'Test Album', duration: 120, embedded: false });

async function library(t, names, settings = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'synced-lyrics-stats-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const libraryFolder = path.join(dir, 'library'), dataFolder = path.join(dir, 'data');
  await fs.mkdir(path.join(libraryFolder, 'Test Artist', 'Test Album'), { recursive: true });
  await fs.mkdir(dataFolder);
  const files = {};
  for (const name of names) {
    files[name] = path.join(libraryFolder, 'Test Artist', 'Test Album', name);
    await fs.writeFile(files[name], 'fake audio fixture');
  }
  const now = new Date();
  return { input: { libraryFolder, dataFolder, settings: { sweepHour: now.getHours(), ...settings } }, files, now };
}

test('Test shows how many songs were fixed, in total and today', async t => {
  const { input, files } = await library(t, ['One.flac', 'Two.flac', 'Missing.flac'], { writeFiles: true });
  const plugin = createPlugin({ probe, fetch });
  assert.match((await plugin.test(input)).message, /No lyrics saved yet\.$/);
  await plugin.actions.findTracks({ ...input, tracks: Object.values(files).map(p => ({ path: p })) });
  const message = (await plugin.test(input)).message;
  assert.match(message, /Fixed 2 songs since \d{1,2} [A-Z][a-z]{2} \(2 today\)\./);
  assert(message.length <= 500);
});

test('a full library sweep reports fixed, already timed, none found and skipped', async t => {
  const { input, files, now } = await library(t, ['Already.flac', 'Fresh.flac', 'Missing.flac', 'Plain.flac'], { writeFiles: true, backfill: true });
  await fs.writeFile(lrc(files['Already.flac']), lyrics + '\n');
  await fs.writeFile(lrc(files['Plain.flac']), 'Plain words only\n');
  const plugin = createPlugin({ probe, fetch, now });
  await plugin.scheduled(input);
  assert.equal(await fs.readFile(lrc(files['Fresh.flac']), 'utf8'), lyrics + '\n');
  const message = (await plugin.test(input)).message;
  assert.match(message, /Fixed 1 song since .* \(1 today\)\./);
  assert.match(message, /Last full library sweep \(finished \d{1,2} [A-Z][a-z]{2} \d{2}:\d{2}\): 4 songs: 1 fixed, 1 already had timed lyrics, 1 none found on LRCLIB, 1 skipped\./);

  // The next scheduled run skips the miss from the retry cache; it still counts as none found.
  await fs.rm(path.join(input.dataFolder, 'sweep.json'));
  await plugin.scheduled(input);
  assert.match((await plugin.test(input)).message, /4 songs: 0 fixed, 2 already had timed lyrics, 1 none found on LRCLIB, 1 skipped\./);
});

test('a sweep in progress shows its counts so far', async t => {
  const names = Array.from({ length: 12 }, (_, i) => `Song ${String(i + 1).padStart(2, '0')}.flac`);
  const { input, now } = await library(t, names, { writeFiles: true, backfill: true, batchSize: 10 });
  const plugin = createPlugin({ probe, fetch, now });
  await plugin.scheduled(input);
  assert.match((await plugin.test(input)).message, /Library sweep so far \(since [^)]*\): 10 songs: 10 fixed, 0 already had timed lyrics, 0 none found on LRCLIB, 0 skipped\./);
  await plugin.scheduled(input);
  assert.match((await plugin.test(input)).message, /Last full library sweep \(finished [^)]*\): 12 songs: 12 fixed/);
});

test('a sweep started by an older version is counted from partway and says so', async t => {
  const { input, files, now } = await library(t, ['Later.flac'], { writeFiles: true, backfill: true });
  const root = await fs.realpath(input.libraryFolder);
  const mode = JSON.stringify([root, true, false, false, []]);
  await fs.writeFile(path.join(input.dataFolder, 'sweep.json'), JSON.stringify({ mode, night: 'x', stack: [{ dir: root, after: '' }] }));
  await createPlugin({ probe, fetch, now }).scheduled(input);
  assert.equal(await fs.readFile(lrc(files['Later.flac']), 'utf8'), lyrics + '\n');
  assert.match((await createPlugin({ probe, fetch }).test(input)).message, /\(finished [^)]*, counted from partway\): 1 song: 1 fixed/);
});

test('in preview, the sweep reports what it would fix and the total stays at zero', async t => {
  const { input, now } = await library(t, ['Maybe.flac'], { backfill: true });
  const plugin = createPlugin({ probe, fetch, now });
  await plugin.scheduled(input);
  const message = (await plugin.test(input)).message;
  assert.doesNotMatch(message, /Fixed \d/);
  assert.match(message, /1 song: 1 would fix/);
});

test('each run that checks songs writes the totals to the log', async t => {
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(String(line)));
  const { input, now } = await library(t, ['Logged.flac', 'Missing Log.flac'], { writeFiles: true, backfill: true });
  await createPlugin({ probe, fetch, now }).scheduled(input);
  const totals = lines.filter(l => l.startsWith('[synced-lyrics] Totals: '));
  assert.equal(totals.length, 1);
  assert.match(totals[0], /Fixed 1 song since .* \(1 today\)\. Last full library sweep \(finished [^)]*\): 2 songs: 1 fixed, 0 already had timed lyrics, 1 none found on LRCLIB, 0 skipped\./);

  // A scheduled run with nothing to do stays quiet.
  lines.length = 0;
  await createPlugin({ probe, fetch, now }).scheduled(input);
  assert.equal(lines.filter(l => l.includes('Totals:')).length, 0);
});
