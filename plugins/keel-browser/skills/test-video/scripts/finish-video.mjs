#!/usr/bin/env node
// Turn raw agent-browser test recordings into one short video to review.
//
//   node finish-video.mjs <raw.webm> [<raw-2.webm> …] [--chapters chapters.json …]
//                         [--out review.mp4] [--still-speedup 8] [--read-cps 15]
//
// Several recordings (the parts of one long test) are joined into one review
// video in the order given; pass one --chapters per part, in the same order.
//
// 1. Cuts the still stretches (the agent thinking between actions): runs of
//    unchanged frames play --still-speedup times faster. Title cards keep
//    moving (their progress bar), so they stay whole.
// 2. Keeps reading time: from each transcript line (title card, step note,
//    observation, verdict) the video plays at real speed long enough to read
//    the line (--read-cps characters per second, 2 to 12 s), so a step and
//    the action it describes stay on screen together. A line that would wait
//    for the one before it shows with it as a two-line subtitle, for their
//    combined reading time (at most 15 s).
// 3. With --chapters (the JSON from __ksVideo.chapters()), adds one MP4
//    chapter per title card, at its time in the review video. PASS, FAIL
//    and REPRODUCED verdicts are added to the title of the chapter they close.
// 4. Writes the WebVTT transcript beside the video (<out>.vtt), for reading
//    and search (IINA and VLC load it as subtitles). It isn't embedded:
//    title-card.js already draws each note as a caption into the recording.
// 5. Address bar: Chrome's screencast has no browser chrome, so a dark strip
//    is added above the picture (it covers nothing) showing the page's URL
//    at each moment, from the transcript's URL lines. The bar images are
//    drawn by address-bar.swift (CoreText; Homebrew's ffmpeg has no text
//    filter). Without swift (Xcode Command Line Tools) or URL lines, the
//    video has no strip and a warning says why.
// 6. Prints the review video's length and each chapter's start time.
//
// Needs ffmpeg 7.1+ and ffprobe on PATH (libx264), and swift for the address bar.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function die(msg) {
  console.error(`finish-video: ${msg}`);
  process.exit(1);
}

const USAGE =
  'usage: finish-video.mjs <raw.webm> [<raw-2.webm> …] [--chapters chapters.json …] [--out review.mp4] [--still-speedup 8] [--read-cps 15]';

function parseArgs(argv) {
  const opts = { inputs: [], chapters: [], out: null, stillSpeedup: 8, readCps: 15 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--chapters') opts.chapters.push(argv[++i]);
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--still-speedup') opts.stillSpeedup = Number(argv[++i]);
    else if (a === '--read-cps') opts.readCps = Number(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log(USAGE);
      process.exit(0);
    } else if (a.startsWith('--')) die(`unknown option ${a}`);
    else opts.inputs.push(a);
  }
  if (!opts.inputs.length) die(`no input video\n${USAGE}`);
  for (const f of [...opts.inputs, ...opts.chapters]) if (!fs.existsSync(f)) die(`not found: ${f}`);
  if (opts.chapters.length && opts.chapters.length !== opts.inputs.length) {
    die(`give one --chapters per recording, in the same order (${opts.inputs.length} recordings, ${opts.chapters.length} --chapters)`);
  }
  if (!Number.isInteger(opts.stillSpeedup) || opts.stillSpeedup < 1) die('--still-speedup must be a whole number >= 1');
  if (!(opts.readCps > 0)) die('--read-cps must be a positive number');
  if (!opts.out) {
    const p = path.parse(opts.inputs[0]);
    // raw.webm / raw-N.webm → review.mp4; checkout-raw.webm → checkout-review.mp4
    const base = p.name.replace(/[.-]raw(-\d+)?$|-\d+$/, '').replace(/^raw(-\d+)?$/, '');
    opts.out = path.join(p.dir, base ? `${base}-review.mp4` : 'review.mp4');
  }
  return opts;
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  if (r.error) die(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) die(`${cmd} failed:\n${(r.stderr || '').split('\n').slice(-15).join('\n')}`);
  return r;
}

function frameRate(input) {
  const r = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate,avg_frame_rate', '-of', 'json', input]);
  const s = JSON.parse(r.stdout).streams?.[0] ?? {};
  for (const v of [s.r_frame_rate, s.avg_frame_rate]) {
    const [n, d] = String(v || '').split('/').map(Number);
    const fps = d ? n / d : n;
    if (fps > 0 && fps <= 120) return Math.round(fps);
  }
  return 30;
}

const showinfoTimes = (stderr) =>
  [...stderr.matchAll(/Parsed_showinfo.*?pts_time:\s*([\d.]+)/g)].map((m) => Number(m[1]));

const fmt = (sec) => {
  const s = Math.max(0, Math.round(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

const vttTime = (sec) => {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
};

// ffmetadata escaping: '=', ';', '#', '\' and newlines take a backslash.
const metaEsc = (v) => String(v).replace(/[=;#\\\n]/g, (c) => `\\${c}`);

const opts = parseArgs(process.argv.slice(2));
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ks-video-'));
// A verdict's word; chapter files from before REPRODUCED have only `pass`.
const verdictWord = (e) => (e.status ? String(e.status).toUpperCase() : e.pass ? 'PASS' : 'FAIL');
const readTime = (text) => Math.min(12, Math.max(2, text.length / opts.readCps));

// Transcript lines of one part, on its raw recording's timeline (seconds).
function readLines(chaptersFile) {
  if (!chaptersFile) return [];
  let data;
  try {
    data = JSON.parse(fs.readFileSync(chaptersFile, 'utf8'));
  } catch (e) {
    die(`can't read ${chaptersFile}: ${e.message}`);
  }
  const entries = [...(data.chapters || [])].sort((a, b) => a.t - b.t);
  const t0 = data.t0 ?? entries[0]?.t;
  const lines = [];
  for (const e of entries) {
    const at = Math.max(0, (e.t - t0) / 1000);
    let text = '';
    let label = '';
    if (e.kind === 'verdict') text = `${verdictWord(e)}${e.note ? `: ${e.note}` : ''}`;
    else if (e.kind === 'note') text = e.text || '';
    else if (e.kind === 'url') text = e.url ? `URL: ${e.url}` : '';
    else {
      label = [e.step, e.title].filter(Boolean).join(' · ') || 'Chapter';
      text = e.subtitle ? `${label}: ${e.subtitle}` : label;
    }
    text = text.replace(/-->/g, '→').replace(/\s*\n+\s*/g, ' ').trim();
    if (text) lines.push({ ...e, label, at, text, read: readTime(text) });
  }
  return lines;
}

// Subtitles: a line that would have to wait for the one before it is shown
// together with it, two lines at once, for their combined reading time (at
// most 15 s). Pairing keeps lines on screen longer and keeps the narration
// close to the action; whatever still overlaps is queued after the pair.
function toSubtitles(lines) {
  const subtitles = [];
  let readUntil = 0;
  for (let i = 0; i < lines.length; ) {
    const first = lines[i];
    const at = Math.max(first.at, readUntil);
    const group = [first];
    const next = lines[i + 1];
    if (next && next.at < at + first.read) group.push(next);
    const chars = group.reduce((n, l) => n + l.text.length, 0);
    const read = Math.min(group.length > 1 ? 15 : 12, Math.max(2, chars / opts.readCps));
    subtitles.push({ at, read, text: group.map((l) => l.text).join('\n') });
    readUntil = at + read;
    i += group.length;
  }
  return subtitles;
}

// One part: cut its stills (keeping cards and reading windows) into an MP4,
// and return its chapters and transcript cues on that MP4's timeline.
function cutPart(input, chaptersFile, n) {
  const fps = frameRate(input);
  const half = 0.5 / fps;
  const lines = readLines(chaptersFile);
  const subtitles = toSubtitles(lines);

  // Pass 1: which frames change (mpdecimate), on the raw timeline. max=N keeps
  // one frame after every N dropped, so stills play N+1x faster.
  const analysis = run('ffmpeg', ['-hide_banner', '-i', input, '-an', '-vf', `mpdecimate=max=${opts.stillSpeedup - 1},showinfo`, '-f', 'null', '-']);
  const changed = showinfoTimes(analysis.stderr);
  if (!changed.length) die(`no frames in ${input} (is it empty?)`);

  // Keep: every changed frame, plus every frame inside a subtitle's reading window.
  const ranges = changed.map((t) => [t - half, t + half]);
  for (const s of subtitles) ranges.push([s.at - half, s.at + s.read]);
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + half) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }

  // Pass 2: encode the kept frames, CHUNK ranges at a time. ffmpeg's expression
  // parser gives up on a select with hundreds of between() terms (a long part
  // with many stills: "Error while parsing expression … Cannot allocate
  // memory"), so each chunk gets its own select over a slice of the raw file
  // (-ss/-to around its ranges; -copyts keeps t on the raw timeline), and the
  // chunks are joined. showinfo sits before setpts, so `kept` holds raw times
  // in order and toCut(), chapters and cues work on the joined cut.
  const CHUNK = 60;
  const cut = path.join(tmp, `cut-${n}.mp4`);
  const pieces = [];
  const kept = [];
  for (let c = 0; c * CHUNK < merged.length; c++) {
    const slice = merged.slice(c * CHUNK, (c + 1) * CHUNK);
    const from = Math.max(0, slice[0][0] - 1);
    const to = slice[slice.length - 1][1] + 1;
    const select = slice.map(([a, b]) => `between(t,${Math.max(0, a).toFixed(4)},${b.toFixed(4)})`).join('+');
    const filterFile = path.join(tmp, `filter-${n}-${c}.txt`);
    fs.writeFileSync(filterFile, `select='${select}',showinfo,setpts=N/(${fps}*TB),scale=trunc(iw/2)*2:trunc(ih/2)*2`);
    const piece = path.join(tmp, `cut-${n}-${c}.mp4`);
    const encoded = run('ffmpeg', [
      '-hide_banner', '-y', '-ss', from.toFixed(4), '-to', to.toFixed(4), '-copyts', '-i', input, '-an',
      '-/filter:v', filterFile, '-r', String(fps),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', piece,
    ]);
    const times = showinfoTimes(encoded.stderr);
    if (!times.length) continue;
    kept.push(...times);
    pieces.push(piece);
  }
  if (!kept.length) die(`no frames of ${input} survived the cut`);
  if (pieces.length === 1) fs.renameSync(pieces[0], cut);
  else {
    const list = path.join(tmp, `pieces-${n}.txt`);
    fs.writeFileSync(list, pieces.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
    run('ffmpeg', ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', cut]);
  }
  const length = kept.length / fps;

  // Raw time → time in this part's cut: the first kept frame at or after it.
  const toCut = (t) => {
    let lo = 0;
    let hi = kept.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (kept[mid] < t - half) lo = mid + 1;
      else hi = mid;
    }
    return lo / fps;
  };

  // Chapters: a card's starts where the card appeared.
  const chapters = [];
  for (const l of lines) {
    if (l.kind === 'card') chapters.push({ start: toCut(l.at), title: l.label });
    else if (l.kind === 'verdict' && chapters.length) chapters[chapters.length - 1].verdict = verdictWord(l);
  }
  const cues = subtitles.map((s) => {
    const start = toCut(s.at);
    return { start, end: Math.max(Math.min(toCut(s.at + s.read), length), start + 0.1), text: s.text };
  });
  const urls = lines.filter((l) => l.kind === 'url' && l.url).map((l) => ({ start: toCut(l.at), url: l.url }));
  return { cut, length, rawLength: changed[changed.length - 1], chapters, cues, urls };
}

// --- Cut every part, then lay them end to end ------------------------------
const parts = opts.inputs.map((input, n) => cutPart(input, opts.chapters[n], n + 1));
const chapters = [];
const cues = [];
const urls = [];
let offset = 0;
parts.forEach((p, n) => {
  urls.push(...p.urls.map((u) => ({ ...u, start: u.start + offset })));
  const partChapters = p.chapters.map((c) => ({ ...c, start: c.start + offset }));
  if (parts.length > 1 && (!partChapters.length || partChapters[0].start > offset + 0.5)) {
    partChapters.unshift({ start: offset, title: `Part ${n + 1}` });
  }
  chapters.push(...partChapters);
  cues.push(...p.cues.map((c) => ({ ...c, start: c.start + offset, end: c.end + offset })));
  offset += p.length;
});
const reviewLength = offset;
const rawLength = parts.reduce((s, p) => s + p.rawLength, 0);
if (chapters.length && chapters[0].start > 0.5) chapters.unshift({ start: 0, title: 'Start' });
if (chapters.length) chapters[0].start = 0;

let video = parts[0].cut;
if (parts.length > 1) {
  const list = path.join(tmp, 'parts.txt');
  fs.writeFileSync(list, parts.map((p) => `file '${p.cut.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  video = path.join(tmp, 'joined.mp4');
  run('ffmpeg', ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', video]);
}

// --- Transcript (VTT) -------------------------------------------------------
let vtt = null;
if (cues.length) {
  const blocks = ['WEBVTT', ''];
  cues.forEach((c, i) => blocks.push(String(i + 1), `${vttTime(c.start)} --> ${vttTime(c.end)}`, c.text, ''));
  vtt = path.join(path.dirname(opts.out), `${path.parse(opts.out).name}.vtt`);
  fs.writeFileSync(vtt, blocks.join('\n'));
}

// --- Address bar -------------------------------------------------------------
// One bar image per URL (the transcript's URL lines), shown from the URL's
// first frame until the next URL (the first from the start), laid end to end
// as a stream of stills and overlaid on a strip added above the picture.
const warnings = [];
function addressBar() {
  const segs = [];
  for (const u of urls) {
    const last = segs[segs.length - 1];
    if (last && last.url === u.url) continue;
    if (last && u.start - last.start < 0.001) segs.pop(); // same frame: the later URL wins
    segs.push({ ...u });
  }
  if (!segs.length) {
    if (opts.chapters.length) warnings.push('no URL lines in the chapters: no address bar');
    return null;
  }
  segs[0].start = 0;
  const probe = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width', '-of', 'json', video]);
  const width = JSON.parse(probe.stdout).streams?.[0]?.width;
  if (!width) return null;
  const k = Math.min(3, Math.max(0.75, width / 1280)); // 1 = a 1280-wide recording
  const height = 2 * Math.round(18 * k);
  // As a browser shows it: a lock for https, no https://, the host bright.
  const look = (href) => {
    let u = null;
    try {
      u = new URL(href);
    } catch {}
    if (!u || !/^https?:$/.test(u.protocol)) return { lock: false, prefix: '', host: '', rest: href };
    const http = u.protocol === 'http:';
    return { lock: !http, prefix: http ? 'http://' : '', host: u.host, rest: u.pathname + u.search + u.hash };
  };
  // /usr/bin/swift is a stub on every Mac; without the Command Line Tools it
  // opens Apple's install dialog, so ask xcode-select first (no dialog).
  if (spawnSync('xcode-select', ['-p']).status !== 0) {
    warnings.push('no address bar: the Xcode Command Line Tools (swift) are missing; install them with xcode-select --install');
    return null;
  }
  const images = new Map();
  for (const s of segs) if (!images.has(s.url)) images.set(s.url, path.join(tmp, `bar-${images.size}.png`));
  const spec = path.join(tmp, 'bars.json');
  fs.writeFileSync(spec, JSON.stringify({ width, height, scale: k, bars: [...images].map(([url, out]) => ({ out, ...look(url) })) }));
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'address-bar.swift');
  const r = spawnSync('swift', ['-module-cache-path', path.join(tmp, 'swift-cache'), script, spec], { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    const why = r.error ? r.error.message : (r.stderr || '').split('\n').filter((l) => l && !/xcrun_db/.test(l)).slice(-3).join(' ');
    warnings.push(`no address bar: swift failed (${why || `exit ${r.status}`})`);
    return null;
  }
  // The concat demuxer's stills: each with its time on screen, the last
  // listed twice so its duration counts.
  const quote = (f) => `file '${f.replace(/'/g, "'\\''")}'`;
  const list = [];
  segs.forEach((s, i) => {
    const end = i + 1 < segs.length ? segs[i + 1].start : reviewLength;
    list.push(quote(images.get(s.url)), `duration ${Math.max(end - s.start, 0.04).toFixed(3)}`);
  });
  list.push(quote(images.get(segs[segs.length - 1].url)));
  const listFile = path.join(tmp, 'bars.txt');
  fs.writeFileSync(listFile, `${list.join('\n')}\n`);
  return { height, listFile };
}
const bar = addressBar();

// --- Final mux: video + chapters (ffmetadata) + address bar -----------------
const args = ['-hide_banner', '-y', '-i', video];
const maps = [];
let input = 1;
if (chapters.length) {
  const meta = [';FFMETADATA1', `title=${metaEsc(path.parse(opts.out).name)}`];
  chapters.forEach((c, i) => {
    const end = i + 1 < chapters.length ? chapters[i + 1].start : reviewLength;
    const title = c.verdict ? `${c.title} [${c.verdict}]` : c.title;
    meta.push('[CHAPTER]', 'TIMEBASE=1/1000', `START=${Math.round(c.start * 1000)}`, `END=${Math.round(Math.max(end, c.start + 0.001) * 1000)}`, `title=${metaEsc(title)}`);
  });
  const metaFile = path.join(tmp, 'chapters.txt');
  fs.writeFileSync(metaFile, `${meta.join('\n')}\n`);
  args.push('-f', 'ffmetadata', '-i', metaFile);
  maps.push('-map_metadata', String(input), '-map_chapters', String(input));
  input++;
}
// No subtitle track: the captions are already drawn into the picture, and
// ffmpeg's MP4 writer turns any subtitle track on, which would show them twice.
if (bar) {
  args.push('-f', 'concat', '-safe', '0', '-i', bar.listFile);
  args.push('-filter_complex', `[0:v]pad=iw:ih+${bar.height}:0:${bar.height}:color=0x202124[p];[p][${input}:v]overlay=0:0:eof_action=repeat,format=yuv420p[v]`);
  maps.unshift('-map', '[v]');
  maps.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23');
} else maps.unshift('-map', '0:v', '-c:v', 'copy');
args.push(...maps, '-movflags', '+faststart', opts.out);
run('ffmpeg', args);
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`review video: ${opts.out}`);
if (vtt) console.log(`transcript: ${vtt}`);
console.log(`length: ${fmt(reviewLength)} (raw ${fmt(rawLength)} in ${parts.length} part${parts.length > 1 ? 's' : ''}, stills ${opts.stillSpeedup}x faster outside reading time)`);
for (const c of chapters) console.log(`  ${fmt(c.start)}  ${c.title}${c.verdict ? `  [${c.verdict}]` : ''}`);
for (const w of warnings) console.error(`finish-video: warning: ${w}`);
