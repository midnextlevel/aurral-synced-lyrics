// Aurral's Docker image ships ffmpeg without ffprobe since 3.3.0.
// These tests hide ffprobe and check that ffmpeg alone gives the same results.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createPlugin, probe, parseFfmetadata, parseFfmpegHeader, resetMediaReader } from '../synced-lyrics/index.js';

const timed = '[00:00.00] Synthetic test line\n[00:01.00] Another test line';
const formats = [['flac', 'flac'], ['mp3', 'libmp3lame'], ['m4a', 'aac'], ['ogg', 'libvorbis'], ['opus', 'libopus']];
const originalPath = process.env.PATH;
let dir;

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'synced-lyrics-ffmpeg-'));
  for (const [ext, codec] of formats) {
    for (const [name, lyrics] of [['plain', 'plain synthetic text'], ['timed', timed]]) {
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '2', '-c:a', codec,
        '-metadata', 'title=Test Track', '-metadata', 'artist=Test Artist', '-metadata', 'album=Test Album',
        '-metadata', `lyrics=${lyrics}`, '-y', path.join(dir, `${name}.${ext}`)]);
    }
  }
  // A PATH that has ffmpeg but no ffprobe, like Aurral's 3.3.0 Docker image.
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin);
  await fs.symlink(execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim(), path.join(bin, 'ffmpeg'));
  process.env.PATH = bin;
  resetMediaReader();
});

after(async () => {
  process.env.PATH = originalPath;
  resetMediaReader();
  await fs.rm(dir, { recursive: true, force: true });
});

test('without ffprobe, ffmpeg reads tags, duration and plain versus timed lyrics', async () => {
  for (const [ext] of formats) {
    const plain = await probe(path.join(dir, `plain.${ext}`));
    const synced = await probe(path.join(dir, `timed.${ext}`));
    assert.equal(plain.title, 'Test Track', ext);
    assert.equal(plain.artist, 'Test Artist', ext);
    assert.equal(plain.album, 'Test Album', ext);
    assert(Math.abs(plain.duration - 2) < 0.2, `${ext} duration ${plain.duration}`);
    assert.equal(plain.embedded, false, ext);
    assert.equal(synced.embedded, true, ext);
    assert.equal(synced.embeddedLyrics, timed, ext);
  }
});

test('without ffprobe, Test reports that it uses ffmpeg', async () => {
  const library = path.join(dir, 'library');
  await fs.mkdir(library, { recursive: true });
  const result = await createPlugin().test({ settings: {}, libraryFolder: library, dataFolder: path.join(dir, 'data') });
  assert.match(result.message, /using ffmpeg \(ffprobe not found\)/);
});

test('ffmetadata parsing handles escapes, line breaks and stream sections', () => {
  const tags = parseFfmetadata([
    ';FFMETADATA1',
    'title=A \\= B \\; C \\# D \\\\ E',
    'LYRICS=[00:01.00]one\\',
    '[00:02.00]two',
    'path=ends with backslash\\\\',
    '[STREAM]',
    'title=Cover (front)',
  ].join('\n'));
  assert.deepEqual(tags, { title: 'A = B ; C # D \\ E', lyrics: '[00:01.00]one\n[00:02.00]two', path: 'ends with backslash\\' });
});

test('ffmpeg header parsing keeps file and first audio stream tags, not cover art or chapters', () => {
  const header = parseFfmpegHeader([
    "Input #0, ogg, from 'song.ogg':",
    '  Duration: 00:03:21.45, start: 0.000000, bitrate: 160 kb/s',
    '  Chapters:',
    '    Chapter #0:0: start 0.000000, end 10.000000',
    '      Metadata:',
    '        title           : Intro',
    '  Stream #0:0: Audio: vorbis, 44100 Hz, stereo, fltp, 160 kb/s',
    '    Metadata:',
    '      title           : Real Title',
    '      lyrics          : [00:01.00]one',
    '                      : [00:02.00]two',
    '      synchronizedlyrics: [00:03.00]three',
    '  Stream #0:1: Video: mjpeg (Baseline), yuvj420p, 600x600, 90k tbr (attached pic)',
    '    Metadata:',
    '      title           : Cover',
    '      comment         : Cover (front)',
    "Output #0, ffmetadata, to 'pipe:':",
    '  Metadata:',
    '    title           : Ignored',
  ].join('\n'));
  assert.equal(header.audio, true);
  assert(Math.abs(header.duration - 201.45) < 1e-9);
  assert.deepEqual(header.tags, { title: 'Real Title', lyrics: '[00:01.00]one\n[00:02.00]two', synchronizedlyrics: '[00:03.00]three' });
});
