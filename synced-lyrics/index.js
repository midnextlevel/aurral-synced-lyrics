import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify, TextDecoder } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const exec = promisify(execFile);
const VERSION = '0.1.4';
// Part of each retry-cache entry. Change it only when matching changes, so updates don't re-query every past miss.
const MATCH_VERSION = '0.1.0';
const API = 'https://lrclib.net/api';
const AUDIO = new Set(['.aac','.aif','.aiff','.ape','.flac','.m4a','.mp3','.oga','.ogg','.opus','.wav','.wv','.wma','.alac']);
const INTERNAL = new Set(['_fallback','_playlists','_staging','aurral-weekly-flow']);
const DAY = 86400000;
const MAX_LRC = 1024 * 1024;
const SETTLE = 2 * 60_000;
const STOP_MARGIN = 35_000;
const sha = x => createHash('sha256').update(x).digest('hex');
const on = v => v === true || v === 'true';
const num = (v, fallback, min, max) => v == null || v === '' || !Number.isInteger(Number(v)) || Number(v) < min || Number(v) > max ? fallback : Number(v);
const isAudio = p => AUDIO.has(path.extname(p).toLowerCase());
const inside = (root, p) => { const r = path.relative(root,p); return r !== '' && r !== '..' && !r.startsWith('..'+path.sep) && !path.isAbsolute(r); };
const contains = (root,p) => root === p || inside(root,p);
const missing = e => e?.code === 'ENOENT' || e?.code === 'ENOTDIR';
const readOnly = e => ['EROFS','EACCES','EPERM'].includes(e?.code);
const log = s => console.log(`[synced-lyrics] ${s}`);
const str = v => typeof v === 'string' ? v.trim() : '';
const norm = v => str(v).normalize('NFKC').toLowerCase().replace(/[\u2018\u2019]/g,"'").replace(/[\u2010-\u2015]/g,'-').replace(/\s+/gu,' ');
const exact = (a,b) => norm(a) !== '' && norm(a) === norm(b);
const timestamp = /^\s*(?:\[\d{1,4}:[0-5]\d(?:[.:]\d{1,3})?\])+/u;
const anyTime = /\[\s*\d{1,4}\s*:\s*\d{1,2}(?:[.:]\d+)?\s*\]|<\s*\d{1,4}:\d{1,2}(?:[.:]\d+)?\s*>/u;
const versionWords = /\b(live|acoustic|remix|instrumental|karaoke|demo|rehearsal|extended|radio edit|sped up|slowed|nightcore|alternate|unplugged|mono|stereo)\b/giu;
const versions = v => [...new Set((norm(v).match(versionWords) || []).map(x=>x.toLowerCase()))].sort().join('|');

export function options(s = {}) {
  return { write: on(s.writeFiles), downloads: on(s.newDownloads), backfill: on(s.backfill), upgrade: on(s.upgradePlain), flows: on(s.includeFlows), hour: num(s.sweepHour,3,0,23), batch: num(s.batchSize,80,10,200), days: num(s.retryDays,14,1,90), exclude: str(s.excludeFolders).split(',').map(x=>x.trim()).filter(Boolean), contact: str(s.clientContact).replace(/[\r\n]/g,' ').slice(0,200) };
}

// Only save LRC with actual timed nonempty lyric lines, never a plain response.
export function validLrc(value, duration) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > MAX_LRC || value.includes('\0')) return false;
  let lines = 0;
  for (const line of value.replace(/^\uFEFF/,'').split(/\r?\n/)) {
    const match = line.match(timestamp);
    if (!match) continue;
    const times = [...match[0].matchAll(/\[(\d{1,4}):([0-5]\d)(?:[.:](\d{1,3}))?\]/g)];
    for (const t of times) {
      const seconds = Number(t[1])*60 + Number(t[2]) + (t[3] ? Number('0.'+t[3]) : 0);
      if (Number.isFinite(duration) && seconds > duration + 5) return false;
    }
    if (line.slice(match[0].length).trim()) lines++;
  }
  return lines > 0;
}

function matching(r, meta) {
  return r && typeof r.duration === 'number' && Number.isFinite(r.duration) && Math.abs(r.duration-meta.duration) <= 2 && exact(r.trackName ?? r.name,meta.title) && exact(r.artistName,meta.artist);
}
function matchingVersion(r, meta) {
  return !meta.album || !str(r.albumName) || versions(meta.album) === versions(r.albumName);
}
function lrcText(r) { return r.syncedLyrics.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n').trim()+'\n'; }

// A different release may contain synced lyrics when the exact record is plain.
// Strict title, artist and duration matching. Reject incompatible versions and ties.
export async function findTimed(meta, request) {
  const query = new URLSearchParams({ track_name: meta.title, artist_name: meta.artist });
  const get = new URLSearchParams(query);
  if (meta.album) get.set('album_name',meta.album);
  get.set('duration',String(Math.round(meta.duration)));
  const found = await request('/get?'+get);
  if (found !== null && (typeof found !== 'object' || Array.isArray(found))) throw new Error('Unexpected LRCLIB get response');
  if (matching(found,meta) && matchingVersion(found,meta)) {
    if (found.instrumental === true && (!meta.album || exact(found.albumName,meta.album))) return { status:'instrumental' };
    if (found.instrumental !== true && validLrc(found.syncedLyrics,meta.duration)) return { status:'found', lyrics:lrcText(found), source:'exact' };
  }
  const results = await request('/search?'+query);
  if (results !== null && !Array.isArray(results)) throw new Error('Unexpected LRCLIB search response');
  const candidates = (results ?? []).filter(r => matching(r,meta) && matchingVersion(r,meta) && r.instrumental !== true && validLrc(r.syncedLyrics,meta.duration)).map(r=>({r, album: exact(r.albumName,meta.album)?1:0, diff:Math.abs(r.duration-meta.duration)})).sort((a,b)=>b.album-a.album || a.diff-b.diff);
  if (!candidates.length) return { status:'miss' };
  const best = candidates[0];
  const tied = candidates.filter(x=>x.album===best.album && Math.abs(x.diff-best.diff)<0.25);
  if (new Set(tied.map(x=>lrcText(x.r))).size > 1) return { status:'ambiguous' };
  return { status:'found', lyrics:lrcText(best.r), source:'search' };
}

async function atomicJson(file,data) {
  await fs.mkdir(path.dirname(file),{recursive:true});
  const tmp = `${file}.${randomUUID()}.tmp`;
  try { await fs.writeFile(tmp,JSON.stringify(data),{flag:'wx',mode:0o600}); await fs.rename(tmp,file); }
  finally { await fs.unlink(tmp).catch(()=>{}); }
}
async function json(file, fallback) {
  try { return JSON.parse(await fs.readFile(file,'utf8')); }
  catch(e) { if (!missing(e)) log(`State ${path.basename(file)} could not be read; using a fresh state`); return fallback; }
}
async function info(p) { try { return await fs.lstat(p); } catch(e) { if(missing(e))return null; throw e; } }
function fingerprint(s) { return s ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}` : 'none'; }
function forbidden(name,opt) { return name.startsWith('.') || INTERNAL.has(name) || (name==='_flows' && !opt.flows); }
async function safePath(run,p) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || !isAudio(p)) return null;
  const absolute = path.resolve(p);
  // Map a configured root symlink to the canonical root, but never follow children links.
  const rel = path.relative(run.configRoot,absolute);
  const candidate = inside(run.configRoot,absolute) ? path.join(run.root,rel) : absolute;
  if (!inside(run.root,candidate) || run.excluded.some(x=>contains(x,candidate))) return null;
  const parts = path.relative(run.root,candidate).split(path.sep);
  if (parts.some(n=>forbidden(n,run.opt))) return null;
  let current = run.root;
  for (let i=0;i<parts.length;i++) {
    current = path.join(current,parts[i]);
    const st = await info(current);
    if (!st || st.isSymbolicLink() || (i===parts.length-1 ? !st.isFile() : !st.isDirectory())) return null;
  }
  if (await fs.realpath(candidate) !== candidate) return null;
  return candidate;
}

async function inspectSidecar(file) {
  const st = await info(file);
  if (!st) return { kind:'missing', stamp:'none' };
  const stamp = fingerprint(st);
  if (!st.isFile() || st.isSymbolicLink() || st.size>MAX_LRC) return {kind:'protected',stamp};
  let handle;
  try {
    handle = await fs.open(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const current = await handle.stat();
    if (fingerprint(current)!==stamp) return {kind:'protected',stamp};
    const bytes = await handle.readFile();
    const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    if (text.includes('\0') || /[\u0001-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) return {kind:'protected',stamp};
    if (anyTime.test(text)) return {kind:'timed',stamp};
    // SRT, WebVTT, or an unknown timestamp format is not known plain text.
    if (/^\s*WEBVTT|\d{1,2}:\d{2}:\d{2}[,.]\d+|--> |\[[^\]]*\d+:[^\]]*\]/imu.test(text)) return {kind:'protected',stamp};
    return {kind:'plain',stamp,bytes,mode:st.mode & 0o777};
  } catch(e) { if (e instanceof TypeError || e?.code==='ELOOP') return {kind:'protected',stamp}; throw e; }
  finally { await handle?.close(); }
}

// ffprobe exposes common FLAC/Vorbis/MP4/ID3 lyric tags. Conservatively protect
// native ID3 SYLT/SLT frames even when ffprobe doesn't expose their contents.
async function hasId3Sync(file) {
  const handle = await fs.open(file,'r');
  try {
    const h=Buffer.alloc(10); if ((await handle.read(h,0,10,0)).bytesRead!==10 || h.toString('ascii',0,3)!=='ID3') return false;
    const length=(h[6]&127)*2097152+(h[7]&127)*16384+(h[8]&127)*128+(h[9]&127);
    if(length>16*1024*1024) return true; // cannot safely inspect; protect
    const tag=Buffer.alloc(length); const {bytesRead}=await handle.read(tag,0,length,10);
    // A rare false positive inside another tag is safe: we skip the file.
    return tag.subarray(0,bytesRead).includes(Buffer.from(h[3]===2?'SLT':'SYLT'));
  } finally { await handle.close(); }
}
const MEDIA_EXEC = {timeout:12000,maxBuffer:4*1024*1024,windowsHide:true};

async function readWithFfprobe(file) {
  const {stdout}=await exec('ffprobe',['-v','error','-show_format','-show_streams','-of','json','-protocol_whitelist','file,pipe','-i',file],MEDIA_EXEC);
  const data=JSON.parse(stdout);
  const audio=(data.streams??[]).find(s=>s.codec_type==='audio');
  if(!audio) throw new Error('No audio stream');
  const tags={};
  for(const source of [audio.tags,data.format?.tags]) for(const [key,value] of Object.entries(source??{})) tags[key.toLowerCase()]=value;
  return {tags,durations:[data.format?.duration,audio.duration]};
}

// ffmetadata output escapes '=', ';', '#', '\' and newlines with a backslash.
export function parseFfmetadata(text) {
  const tags={};
  let section='global', line='';
  const finish=()=>{
    if(section==='global' && line && !line.startsWith(';') && !line.startsWith('#')) {
      let key='', value='', inValue=false;
      for(let i=0;i<line.length;i++) {
        let c=line[i];
        if(c==='\\' && i+1<line.length) c=line[++i];
        else if(c==='=' && !inValue) { inValue=true; continue; }
        if(inValue) value+=c; else key+=c;
      }
      if(inValue && key) tags[key.toLowerCase()]=value;
    }
    line='';
  };
  for(const raw of String(text).split('\n')) {
    if(!line && /^\[[A-Z]+\]$/.test(raw)) { section=raw==='[STREAM]'||raw==='[CHAPTER]'?'other':section; continue; }
    let trailing=0;
    for(let i=raw.length-1;i>=0&&raw[i]==='\\';i--) trailing++;
    if(trailing%2===1) { line+=raw.slice(0,-1)+'\n'; continue; }
    line+=raw;
    finish();
  }
  finish();
  return tags;
}

// ffmpeg prints the input's duration, streams and tags while it opens a file.
// Stream tags (Ogg, Opus) only appear here; the file's own and the first audio stream's are kept.
export function parseFfmpegHeader(text) {
  const head=String(text).split(/\r?\n/);
  const end=head.findIndex(l=>/^Output #0/.test(l));
  const lines=end===-1?head:head.slice(0,end);
  const tags={};
  let context='format', audioSeen=false, block=null, last=null, duration=NaN;
  for(const l of lines) {
    const indent=l.length-l.trimStart().length;
    const time=l.match(/^\s*Duration: (\d+):(\d{2}):(\d{2}(?:\.\d+)?)/);
    if(time) duration=Number(time[1])*3600+Number(time[2])*60+Number(time[3]);
    if(/^\s*Stream #0:\d+/.test(l)) { const audio=/: Audio: /.test(l); context=audio&&!audioSeen?'audio':'other'; if(audio) audioSeen=true; block=null; continue; }
    if(/^\s*(?:Chapters?:|Chapter #|Program \d)/.test(l)) { context='other'; block=null; continue; }
    if(/^\s*Metadata:\s*$/.test(l)) { block=indent; last=null; continue; }
    if(block===null || indent<=block) { block=null; continue; }
    const sep=l.indexOf(': ');
    if(sep===-1) continue;
    const key=l.slice(0,sep).trim().toLowerCase(), value=l.slice(sep+2);
    if(context==='other') continue;
    if(!key) { if(last) tags[last]+=`\n${value}`; continue; }
    tags[key]=value; last=key;
  }
  return {tags,audio:audioSeen,duration};
}

async function readWithFfmpeg(file) {
  const {stdout,stderr}=await exec('ffmpeg',['-hide_banner','-nostdin','-protocol_whitelist','file,pipe','-i',file,'-vn','-an','-sn','-dn','-f','ffmetadata','-'],MEDIA_EXEC);
  const header=parseFfmpegHeader(stderr);
  if(!header.audio) throw new Error('No audio stream');
  return {tags:{...header.tags,...parseFfmetadata(stdout)},durations:[header.duration]};
}

// Aurral's Docker image ships ffmpeg without ffprobe since 3.3.0, so fall back to ffmpeg.
let reader=null;
async function readMedia(file) {
  if(reader!=='ffmpeg') {
    try { const result=await readWithFfprobe(file); reader='ffprobe'; return result; }
    catch(error) { if(error?.code!=='ENOENT') throw error; reader='ffmpeg'; }
  }
  return readWithFfmpeg(file);
}
export function resetMediaReader() { reader=null; }
async function mediaTool() {
  for(const tool of ['ffprobe','ffmpeg']) {
    try { await exec(tool,['-version'],{timeout:5000,maxBuffer:256*1024}); return tool; } catch {}
  }
  return null;
}

export async function probe(file,hint={}) {
  const {tags,durations}=await readMedia(file);
  const lyricTags=Object.entries(tags).filter(([key,value])=>/lyrics|uslt|sylt|unsyncedlyrics|synchronizedlyrics|^©lyr$/i.test(key) && typeof value==='string');
  const embedded=lyricTags.some(([key,value])=>anyTime.test(value)||/sylt|synchronizedlyrics/i.test(key)&&!/unsynchronized/i.test(key));
  const duration=[...durations,Number(hint.durationMs)/1000].map(Number).find(x=>Number.isFinite(x)&&x>0)??NaN;
  const embeddedLyrics=lyricTags.map(([,value])=>value).find(value=>validLrc(value,duration));
  return { title:str(tags.title)||str(hint.title), artist:str(tags.artist)||str(hint.artist), album:str(tags.album)||str(hint.album), duration, embedded:embedded||await hasId3Sync(file), embeddedLyrics };
}

class Pause extends Error { constructor(message, until) { super(message); this.until=until; } }
function retryAfter(response, defaultMs) {
  const v=response.headers.get('retry-after');
  const parsed=v===null?NaN:/^\d+$/.test(v)?Number(v)*1000:Date.parse(v)-Date.now();
  const delay=Math.max(defaultMs,Number.isFinite(parsed)?parsed:0);
  return Date.now()+delay+Math.random()*Math.min(30000,delay*0.3);
}
async function requestLrc(run,endpoint) {
  if (Date.now()>=run.deadline-STOP_MARGIN) throw new Pause('Time budget reached',0);
  if (run.backoff>Date.now()) throw new Pause('LRCLIB cooldown active',run.backoff);
  const delay=500-(Date.now()-run.lastRequest); if(delay>0) await sleep(delay);
  let response;
  try {
    const contact=run.opt.contact?` (${run.opt.contact})`:' (+https://github.com/midnextlevel/aurral-synced-lyrics)';
    response=await run.fetch(API+endpoint,{headers:{'User-Agent':`Aurral-Synced-Lyrics/${VERSION}${contact}`,Accept:'application/json'},signal:AbortSignal.timeout(10000),redirect:'error'});
    run.lastRequest=Date.now();
  } catch(e) { throw new Pause(`LRCLIB connection failed: ${e.message}`,Date.now()+5*60000); }
  if(response.status===404) return null;
  if(response.status===429 || response.status===503) throw new Pause(`LRCLIB HTTP ${response.status}`,retryAfter(response,response.status===429?60000:5000));
  if(!response.ok) throw new Pause(`LRCLIB HTTP ${response.status}`,Date.now()+5*60000);
  try { return await response.json(); } catch { throw new Pause('LRCLIB returned invalid JSON',Date.now()+5*60000); }
}
async function pauseRun(run,e) {
  run.paused=e.message;
  if(e.until>0) { run.backoff=Math.max(run.backoff,e.until); await atomicJson(path.join(run.dataFolder,'backoff.json'),{until:run.backoff}); }
  log(`Paused: ${e.message}${e.until>0?` until ${new Date(run.backoff).toISOString()}`:''}`);
}

// Stage completed data beside its target. New files are published with an
// exclusive hard link (never clobbers). Replacement is explicitly opt-in.
async function saveLrc(run,audio,target,before,lyrics,audioStamp) {
  if (await safePath(run,audio)!==audio || fingerprint(await info(audio))!==audioStamp) return 'changed';
  const now=await inspectSidecar(target);
  if(now.stamp!==before.stamp || now.kind!==before.kind) return 'changed';
  if(!run.opt.write) return before.kind==='plain'?'wouldUpgrade':'wouldSave';
  const tmp=path.join(path.dirname(target),`.synced-lyrics-${randomUUID()}.tmp`);
  let backup;
  try {
    const handle=await fs.open(tmp,'wx',before.kind==='plain'?before.mode:0o644);
    try { await handle.writeFile(lyrics,'utf8'); await handle.sync(); } finally {await handle.close();}
    if(await safePath(run,audio)!==audio || fingerprint(await info(audio))!==audioStamp) return 'changed';
    if(before.kind==='missing') {
      try { await fs.link(tmp,target); } catch(e) { if(e.code==='EEXIST')return 'changed'; throw e; }
      return 'saved';
    }
    if(before.kind!=='plain'||!run.opt.upgrade) return 'protected';
    const latest=await inspectSidecar(target);
    if(latest.kind!=='plain'||latest.stamp!==before.stamp||!latest.bytes.equals(before.bytes)) return 'changed';
    backup=`${target}.synced-lyrics-${Date.now()}-${randomUUID()}.bak`;
    await fs.writeFile(backup,before.bytes,{flag:'wx',mode:before.mode});
    const final=await inspectSidecar(target);
    if(final.kind!=='plain'||final.stamp!==before.stamp||!final.bytes.equals(before.bytes)) return 'changed';
    await fs.rename(tmp,target);
    log(`Backup retained: ${backup}`);
    return 'upgraded';
  } finally {await fs.unlink(tmp).catch(()=>{});}
}

async function newRun(input, budget, deps={}) {
  if (!input.libraryFolder || !input.dataFolder) throw new Error('Aurral did not provide libraryFolder/dataFolder');
  const root=await fs.realpath(input.libraryFolder);
  const opt=options(input.settings);
  await fs.mkdir(input.dataFolder,{recursive:true});
  const configRoot=path.resolve(input.libraryFolder);
  const excluded=[];
  for(const x of opt.exclude){const p=path.resolve(root,x);excluded.push(p);try{excluded.push(await fs.realpath(p));}catch{}}
  return {root,configRoot,opt,excluded,dataFolder:input.dataFolder,deadline:Date.now()+budget,fetch:deps.fetch??globalThis.fetch,probe:deps.probe??probe,lastRequest:0,backoff:Number((await json(path.join(input.dataFolder,'backoff.json'),{})).until)||0,lookups:0,visited:0,counts:{},changed:[],cachedAs:null,paused:null,manual:false};
}
const add=(r,key)=>{r.counts[key]=(r.counts[key]??0)+1;return key;};
const doneStatus=new Set(['saved','upgraded','wouldSave','wouldUpgrade','timed','embedded','protected','miss','ambiguous','instrumental','cached','skipped','metadata','readonly','error','collision','changed']);
function describe(run) {
  const labels={saved:'saved',upgraded:'upgraded',wouldSave:'would save',wouldUpgrade:'would upgrade',timed:'already timed',embedded:'embedded timed',protected:'protected',miss:'no timed match',ambiguous:'ambiguous',instrumental:'instrumental',cached:'recent miss/known unchanged',skipped:'outside scope/missing',metadata:'insufficient metadata',readonly:'read-only',error:'errors',collision:'sidecar name collisions',changed:'changed during processing'};
  const summary=`${run.opt.write?'Synced Lyrics':'Synced Lyrics preview'}: ${run.visited} checked, ${run.lookups} LRCLIB lookups${Object.entries(run.counts).map(([k,v])=>`, ${v} ${labels[k]??k}`).join('')}${run.paused?`. Paused: ${run.paused}`:''}.`;
  return withSongs(summary,run.opt.write?'Saved':'Would save',run.changed.map(x=>x.song));
}

// Aurral shows at most MAX_MESSAGE characters of a plugin message.
const MAX_MESSAGE = 500;
const clip = text => text.length<=MAX_MESSAGE ? text : text.slice(0,MAX_MESSAGE-1)+'…';
function withSongs(text,label,songs) {
  if(!songs.length) return clip(text);
  let out=`${text} ${label}: ${songs[0]}`, shown=1;
  for(const song of songs.slice(1)) {
    const more=songs.length-shown-1;
    const next=`${out}; ${song}`;
    if(next.length+(more?` (+${more} more)`:'.').length>MAX_MESSAGE) break;
    out=next; shown++;
  }
  const rest=songs.length-shown;
  return clip(out+(rest?` (+${rest} more)`:'.'));
}

// History of lyrics the plugin actually saved, newest last, in the plugin's data folder.
// One tab-separated line per song: time, change, source, artist, title, album, file.
const HISTORY = 'history.log';
const HISTORY_KEEP = 500;
const songName = meta => `${str(meta?.artist)||'Unknown artist'} – ${str(meta?.title)||'Unknown title'}`;
const field = v => String(v ?? '').replace(/[\t\r\n]+/g,' ').trim();
// Server-local time with its UTC offset, e.g. 2026-12-05T19:13:35+08:00.
function localTime(d=new Date()) {
  const pad=n=>String(Math.trunc(Math.abs(n))).padStart(2,'0');
  const offset=-d.getTimezoneOffset();
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${offset<0?'-':'+'}${pad(offset/60)}:${pad(offset%60)}`;
}
async function recordChange(run,status,source,meta,audio) {
  const labels={saved:'Saved timed lyrics',upgraded:'Upgraded to timed lyrics',wouldSave:'Would save timed lyrics',wouldUpgrade:'Would upgrade to timed lyrics'};
  const song=songName(meta);
  run.changed.push({status,song});
  log(`${labels[status]} (${source}): ${song} — ${audio}`);
  if(status!=='saved'&&status!=='upgraded') return;
  const file=path.join(run.dataFolder,HISTORY);
  try { await countFix(run); } catch(e) { log(`Could not update ${STATS}: ${e.message}`); }
  try {
    await fs.appendFile(file,[localTime(),status,source,meta?.artist,meta?.title,meta?.album,audio].map(field).join('\t')+'\n','utf8');
    if((await fs.stat(file)).size>256*1024) {
      const lines=(await fs.readFile(file,'utf8')).split('\n').filter(Boolean).slice(-HISTORY_KEEP);
      const tmp=`${file}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp,lines.join('\n')+'\n','utf8'); await fs.rename(tmp,file);
    }
  } catch(e) { log(`Could not update ${HISTORY}: ${e.message}`); }
}
export async function readHistory(dataFolder,limit=HISTORY_KEEP) {
  let text='';
  try { text=await fs.readFile(path.join(dataFolder,HISTORY),'utf8'); } catch(e) { if(!missing(e)) throw e; }
  return text.split('\n').filter(Boolean).slice(-limit).map(line=>{
    const [at,status,source,artist,title,album,file]=line.split('\t');
    return {at,status,source,artist,title,album,file};
  });
}
function ago(at,now=Date.now()) {
  const minutes=Math.round((now-Date.parse(at))/60000);
  if(!Number.isFinite(minutes)) return '';
  if(minutes<1) return 'just now';
  if(minutes<60) return `${minutes} min ago`;
  if(minutes<48*60) return `${Math.round(minutes/60)} h ago`;
  return `${Math.round(minutes/1440)} days ago`;
}
function cacheFile(run,audio) { const hash=sha(audio); return path.join(run.dataFolder,'cache',hash.slice(0,2),hash+'.json'); }
async function processOne(run,hint) {
  run.visited++;
  const inputPath=typeof hint==='string'?hint:hint?.path;
  const audio=await safePath(run,inputPath);
  if(!audio)return add(run,'skipped');
  const audioStamp=fingerprint(await info(audio));
  const sidecar=audio.slice(0,-path.extname(audio).length)+'.lrc';
  const siblings=await fs.readdir(path.dirname(audio));
  const base=path.basename(audio,path.extname(audio)).toLowerCase();
  if(siblings.some(n=>n!==path.basename(audio)&&isAudio(n)&&path.basename(n,path.extname(n)).toLowerCase()===base))return add(run,'collision');
  if(siblings.some(n=>n!==path.basename(sidecar)&&n.toLowerCase()===path.basename(sidecar).toLowerCase()))return add(run,'collision');
  const local=await inspectSidecar(sidecar);
  if(local.kind==='timed')return add(run,'timed');
  if(local.kind==='protected'||(local.kind==='plain'&&!run.opt.upgrade))return add(run,'protected');
  // Avoid network use for physically read-only folders even in preview.
  try {await fs.access(path.dirname(audio),constants.W_OK);}catch(e){if(readOnly(e))return add(run,'readonly');throw e;}
  const cache=cacheFile(run,audio);
  const sig=`${audioStamp}|${local.stamp}|${MATCH_VERSION}`;
  const prev=await json(cache,null);
  if(!run.manual && prev?.sig===sig && Date.now()-prev.at < run.opt.days*DAY){run.cachedAs=prev.status;return add(run,'cached');}
  const meta=await run.probe(audio,typeof hint==='object'?hint:{});
  if(meta.embedded) {
    // A plain sidecar may mask valid embedded timed text. Restore that local
    // text first when the user explicitly enables plain-sidecar upgrades.
    if(local.kind==='plain'&&run.opt.upgrade&&validLrc(meta.embeddedLyrics,meta.duration)) {
      const status=await saveLrc(run,audio,sidecar,local,meta.embeddedLyrics.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n').trim()+'\n',audioStamp);
      if(['upgraded','wouldUpgrade'].includes(status))await recordChange(run,status,'embedded',meta,audio);
      return add(run,status);
    }
    await atomicJson(cache,{sig,at:Date.now(),status:'embedded'});return add(run,'embedded');
  }
  if(!meta.artist||!meta.title||!Number.isFinite(meta.duration)||meta.duration<1||meta.duration>3600) {await atomicJson(cache,{sig,at:Date.now(),status:'metadata'});return add(run,'metadata');}
  if(run.lookups>=run.opt.batch&&!run.manual)throw new Pause('Scheduled lookup batch limit reached',0);
  run.lookups++;
  const result=await findTimed(meta,endpoint=>requestLrc(run,endpoint));
  if(result.status!=='found') {await atomicJson(cache,{sig,at:Date.now(),status:result.status});return add(run,result.status);}
  const status=await saveLrc(run,audio,sidecar,local,result.lyrics,audioStamp);
  if(['saved','upgraded','wouldSave','wouldUpgrade'].includes(status))await recordChange(run,status,`LRCLIB ${result.source}`,meta,audio);
  return add(run,status);
}
async function guarded(run,hint) {
  try{return await processOne(run,hint);}
  catch(e) {
    if(e instanceof Pause) {await pauseRun(run,e);return 'pause';}
    if(readOnly(e))return add(run,'readonly');
    if(missing(e))return add(run,'skipped');
    log(`Skipped ${typeof hint==='string'?hint:hint?.path??'(unknown path)'}: ${e.message}`);
    return add(run,'error');
  }
}

async function enqueue(input) {
  if(!options(input.settings).downloads||!input.track?.path)return;
  const dir=path.join(input.dataFolder,'queue');
  // Unique event records avoid racing with a scheduled job that deletes an older event.
  await atomicJson(path.join(dir,`${Date.now()}-${randomUUID()}.json`),{at:Date.now(),track:input.track});
}
async function queued(run) {
  const dir=path.join(run.dataFolder,'queue');
  let names;try{names=await fs.readdir(dir);}catch(e){if(missing(e))return;throw e;}
  for(const name of names.filter(x=>x.endsWith('.json')).sort()) {
    if(run.deadline-Date.now()<STOP_MARGIN||run.lookups>=run.opt.batch||run.visited>=1000||run.paused)return;
    const file=path.join(dir,name), item=await json(file,null);
    if(!item?.track?.path){await fs.unlink(file).catch(()=>{});continue;}
    if(Date.now()-item.at<SETTLE)continue;
    const status=await guarded(run,item.track);
    if(status==='pause')return;
    if(['error','changed','readonly'].includes(status)&&(item.tries??0)<2) {await atomicJson(file,{...item,at:Date.now(),tries:(item.tries??0)+1});continue;}
    if(doneStatus.has(status))await fs.unlink(file).catch(()=>{});
  }
}
function night(now,hour) {const d=new Date(now);if(d.getHours()<hour)d.setDate(d.getDate()-1);return `${d.getFullYear()}-${d.getMonth()+1}-${d.getDate()}`;}
function inWindow(now,hour){return (now.getHours()-hour+24)%24<6;}
// Persist a DFS cursor rather than keeping a full library snapshot in memory.
// Last visited entry names survive restarts; additions before a cursor are picked up next sweep.
async function sweep(run,now=new Date()) {
  if(!inWindow(now,run.opt.hour)||run.paused)return;
  const file=path.join(run.dataFolder,'sweep.json');
  const mode=JSON.stringify([run.root,run.opt.write,run.opt.upgrade,run.opt.flows,run.opt.exclude]);
  let state=await json(file,null), date=night(now,run.opt.hour);
  if(!state||state.mode!==mode||!Array.isArray(state.stack)||(state.stack.length===0&&state.night!==date)) {state={mode,night:date,stack:[{dir:run.root,after:''}],tally:{started:localTime(),counts:{}}};log('Started library sweep');}
  if(!state.stack.length)return;
  // Sweeps begun by 0.1.1 or older have no tally; count from here and say so.
  if(!state.tally) state.tally={started:localTime(),counts:{},partial:true};
  const dirCache=new Map();let steps=0;
  try {
    while(state.stack.length&&!run.paused&&run.deadline-Date.now()>STOP_MARGIN&&run.lookups<run.opt.batch&&run.visited<1000&&steps<10000) {
      const top=state.stack.at(-1);steps++;
      if(!contains(run.root,top.dir)||run.excluded.some(x=>contains(x,top.dir))||await fs.realpath(top.dir).catch(()=>null)!==top.dir){state.stack.pop();continue;}
      let entries=dirCache.get(top.dir);
      if(!entries){try{entries=(await fs.readdir(top.dir,{withFileTypes:true})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);}catch(e){log(`Cannot scan ${top.dir}: ${e.message}`);state.stack.pop();continue;}dirCache.set(top.dir,entries);}
      // Binary search avoids re-scanning the already handled portion of large flat folders.
      let lo=0,hi=entries.length;while(lo<hi){const m=(lo+hi)>>1;if(entries[m].name<=top.after)lo=m+1;else hi=m;}
      const entry=entries[lo];
      if(!entry){state.stack.pop();dirCache.delete(top.dir);continue;}
      if(forbidden(entry.name,run.opt)||entry.isSymbolicLink()){top.after=entry.name;continue;}
      const p=path.join(top.dir,entry.name);
      if(entry.isDirectory()){top.after=entry.name;state.stack.push({dir:p,after:''});}
      else if(entry.isFile()&&isAudio(p)) {
        run.cachedAs=null;
        const status=await guarded(run,p);if(status==='pause')break;
        const group=tallyGroup(status,run.cachedAs);state.tally.counts[group]=(state.tally.counts[group]??0)+1;
        top.after=entry.name;
      }
      else top.after=entry.name;
      if(steps%20===0)await atomicJson(file,state);
    }
  }finally{await atomicJson(file,state);}
  if(!state.stack.length) {
    log(`Finished library sweep: ${sweepSummary(state.tally.counts,run.opt.write)}`);
    const stats=await json(path.join(run.dataFolder,STATS),{});
    await atomicJson(path.join(run.dataFolder,STATS),{...stats,lastSweep:{...state.tally,finished:localTime(),write:run.opt.write}});
  }
}

// Running totals for the Test button: songs fixed per day, and the last full sweep.
const STATS = 'stats.json';
const GROUPS = {saved:'fixed',upgraded:'fixed',wouldSave:'fixed',wouldUpgrade:'fixed',timed:'timed',embedded:'timed',miss:'none',ambiguous:'none',instrumental:'none'};
// A song skipped because of a recent result counts as that result; one skipped as a recent fix already has its file.
function tallyGroup(status,cachedAs) {
  if(status!=='cached') return GROUPS[status]??'skipped';
  const group=GROUPS[cachedAs];
  return group==='fixed'?'timed':group??'skipped';
}
const fmt = n => Number(n??0).toLocaleString('en-US');
function sweepSummary(counts,write) {
  const c=k=>counts?.[k]??0;
  const total=c('fixed')+c('timed')+c('none')+c('skipped');
  return `${fmt(total)} song${total===1?'':'s'}: ${fmt(c('fixed'))} ${write?'fixed':'would fix'}, ${fmt(c('timed'))} already had timed lyrics, ${fmt(c('none'))} none found on LRCLIB, ${fmt(c('skipped'))} skipped`;
}
const MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function when(iso,withTime=true) {
  const d=new Date(iso);
  if(Number.isNaN(d.getTime())) return '?';
  const day=`${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return withTime?`${day} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`:day;
}
async function countFix(run) {
  const file=path.join(run.dataFolder,STATS);
  const stats=await json(file,{});
  const today=localTime().slice(0,10);
  const days={...(stats.days??{})};
  days[today]=(days[today]??0)+1;
  const keep=Object.keys(days).sort().slice(-31);
  await atomicJson(file,{...stats,since:stats.since??localTime(),fixed:(stats.fixed??0)+1,days:Object.fromEntries(keep.map(k=>[k,days[k]]))});
}
async function statsText(dataFolder) {
  const stats=await json(path.join(dataFolder,STATS),{});
  const parts=[];
  if(stats.fixed) {
    const today=stats.days?.[localTime().slice(0,10)]??0;
    parts.push(`Fixed ${fmt(stats.fixed)} song${stats.fixed===1?'':'s'} since ${when(stats.since,false)} (${fmt(today)} today).`);
  }
  const sweep=await json(path.join(dataFolder,'sweep.json'),null);
  if(sweep?.tally && Array.isArray(sweep.stack) && sweep.stack.length) {
    parts.push(`Library sweep so far (since ${when(sweep.tally.started)}${sweep.tally.partial?', counted from partway':''}): ${sweepSummary(sweep.tally.counts,JSON.parse(sweep.mode??'[]')[1]===true)}.`);
  } else if(stats.lastSweep) {
    parts.push(`Last full library sweep (finished ${when(stats.lastSweep.finished)}${stats.lastSweep.partial?', counted from partway':''}): ${sweepSummary(stats.lastSweep.counts,stats.lastSweep.write)}.`);
  }
  return parts.join(' ');
}

// Aurral may dispatch different calls to the same worker concurrently. The event
// only queues a record; actions and scheduled runs serialize without long event waits.
let busy=false;
async function withRun(input,manual,callback,deps={}) {
  if(busy){if(manual)throw new Error('A lyrics job is already running. Try again after it finishes.');return;}
  busy=true;
  try {
    const run=await newRun(input,manual?27*60000:8*60000,deps);run.manual=manual;
    if(run.backoff>Date.now()){run.paused='LRCLIB cooldown active';return {message:describe(run)};}
    await callback(run);
    const message=describe(run);
    if(run.visited||run.paused) {
      log(message);
      const totals=await statsText(run.dataFolder).catch(()=>'');
      if(totals) log(`Totals: ${totals}`);
    }
    return {message};
  }finally{busy=false;}
}
async function action(input,tracks,deps={}) {
  return withRun(input,true,async run=>{const unique=new Map((tracks??[]).filter(x=>x?.path).map(x=>[x.path,x]));for(const track of unique.values()){if(run.deadline-Date.now()<STOP_MARGIN){run.paused='Action time budget reached; rerun for remaining tracks';break;}if(await guarded(run,track)==='pause')break;}},deps);
}
async function scheduled(input,deps={}) {
  await withRun(input,false,async run=>{if(run.opt.downloads)await queued(run);if(run.opt.backfill&&!run.paused&&run.lookups<run.opt.batch)await sweep(run,deps.now??new Date());},deps);
}
export function createPlugin(deps={}) {
  return {
    async test(input) {
      const run=await newRun(input,30000,deps);
      const tool=await mediaTool();
      if(!tool) throw new Error('ffprobe or ffmpeg is required but neither was found where Aurral runs.');
      await fs.access(run.root,constants.W_OK).catch(()=>{throw new Error(`Library folder is not writable: ${run.root}`);});
      const status=`Ready in ${run.opt.write?'write':'preview'} mode; ${tool==='ffprobe'?'ffprobe available':'using ffmpeg (ffprobe not found)'}. Downloads ${run.opt.downloads?'on':'off'}, nightly backfill ${run.opt.backfill?'on':'off'}.`;
      const counts=await statsText(run.dataFolder);
      const head=counts?`${status} ${counts}`:status;
      const recent=(await readHistory(run.dataFolder)).reverse();
      if(!recent.length) return {message:clip(counts?head:`${head} No lyrics saved yet.`)};
      return {message:withSongs(head,`Latest saved (${ago(recent[0].at)})`,recent.map(x=>songName(x)))};
    },
    actions:{findAlbum: input=>action(input,input.album?.tracks,deps),findTracks: input=>action(input,input.tracks,deps),findPlaylist: input=>action(input,input.playlist?.tracks,deps)},
    events:{'download.finished':enqueue},
    scheduled: input=>scheduled(input,deps)
  };
}
export default createPlugin();
