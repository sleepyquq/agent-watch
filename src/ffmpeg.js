import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

export const maxFrames = 900;
const bin = name => process.env[name.toUpperCase() + '_PATH'] || name;
const rounded = x => Math.round(x * 1e6) / 1e6;
const decimal = String;
const binEpsilon = 0.0000001;

export function runMediaTool(name, args, { signal, stdout, stderr, timeout = 180000 } = {}) {
  signal?.throwIfAborted();
  return new Promise((ok, fail) => {
    const child = spawn(bin(name), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let deadline, cancelled = false;
    const abort = () => { cancelled = true; child.kill(); };
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { deadline = true; child.kill(); }, timeout);
    const tail = [];
    const standard = createInterface({ input: child.stdout });
    const errors = createInterface({ input: child.stderr });
    standard.on('line', line => stdout?.(line));
    errors.on('line', line => {
      tail.push(line);
      if (tail.length > 7) tail.shift();
      stderr?.(line);
    });
    child.once('error', error => {
      fail(new Error('Could not run ' + name + ': ' + error.message));
    });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (cancelled) fail(signal?.reason || new Error('Cancelled'));
      else if (deadline) fail(new Error(name + ' timed out'));
      else if (code !== 0) fail(new Error(name + ' exited with code ' + code + ': ' + tail.join('\n')));
      else ok();
    });
  });
}

export function mediaFormat(header) {
  if (header.length >= 8 && header.toString('ascii', 4, 8) === 'ftyp') return 'mov';
  if (header.length >= 4 && header.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
  return null;
}

function mediaInput({ url, format }) {
  return ['-protocol_whitelist', 'http,tcp', '-f', format, '-i', url];
}

function selectedMediaInputs({ video, audio }) {
  const separateAudio = audio && audio.asset !== video.asset;
  const inputs = mediaInput(video.asset);
  if (separateAudio) inputs.push(...mediaInput(audio.asset));
  const maps = ['-map', '0:' + video.track.index];
  if (audio) maps.push('-map', (separateAudio ? '1:' : '0:') + audio.track.index);
  return [...inputs, ...maps];
}

export async function validateDecoding(capture, signal) {
  await runMediaTool('ffmpeg', [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror',
    ...selectedMediaInputs(capture), '-f', 'null', '-',
  ], { signal });
}

const containers = { mp4: 'mp4', webm: 'webm', mkv: 'matroska' };
const invalidFilename = /[<>:"/\\|?*\x00-\x1f]|[. ]$/;
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export function resolveOutputDirectory(directory = join(tmpdir(), 'agent-watch')) {
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) {
    throw new Error('Specify a valid output directory.');
  }
  return resolve(directory);
}

function defaultContainer({ video, audio }) {
  if (video.asset.format === 'mov' && (!audio || audio.asset.format === 'mov')) return 'mp4';
  if (['vp8', 'vp9', 'av1'].includes(video.track.codec)
    && (!audio || ['opus', 'vorbis'].includes(audio.track.codec))) return 'webm';
  return 'mkv';
}

function saveName(capture, filename) {
  if (filename === undefined) {
    const title = [...(capture.title || '').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').trim()].slice(0, 60).join('').trimEnd();
    const extension = defaultContainer(capture);
    const basename = (title ? 'video-' + title + '-' : 'video-') + randomUUID().slice(0, 8);
    return { name: basename + '.' + extension, extension };
  }

  if (typeof filename !== 'string' || !filename.trim() || invalidFilename.test(filename) || windowsDevice.test(filename)) {
    throw new Error('filename must be a valid file name. Use output_dir to specify a directory.');
  }
  const suffix = extname(filename).slice(1).toLowerCase();
  if (suffix && !Object.hasOwn(containers, suffix)) {
    throw new Error('Use a .mp4, .webm or .mkv file extension, or omit the extension to choose automatically.');
  }
  const extension = suffix || defaultContainer(capture);
  return { name: suffix ? filename : filename + '.' + extension, extension };
}

export async function saveVideo(capture, options, signal) {
  signal?.throwIfAborted();
  const { name, extension } = saveName(capture, options.filename);
  const outputDir = resolveOutputDirectory(options.output_dir);
  if (!capture.decode_verified) await validateDecoding(capture, signal);
  await mkdir(outputDir, { recursive: true });
  const destination = join(outputDir, name);
  const stage = await mkdtemp(join(outputDir, '.saving-'));
  try {
    const staged = join(stage, name);
    await runMediaTool('ffmpeg', [
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-copyts', ...selectedMediaInputs(capture),
      '-c', 'copy', '-avoid_negative_ts', 'make_zero',
      ...(extension === 'mp4' ? ['-movflags', '+faststart'] : []),
      '-f', containers[extension], staged,
    ], { signal });

    const { size } = await stat(staged);
    if (!size) throw new Error('FFmpeg returned an empty video file.');
    signal?.throwIfAborted();
    try {
      await link(staged, destination);
    } catch (error) {
      if (['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV'].includes(error.code)) {
        await copyFile(staged, destination, constants.COPYFILE_EXCL);
      } else {
        throw error;
      }
    }
    return {
      path: destination, bytes: size, format: extension,
      duration_seconds: capture.duration_seconds, has_audio: Boolean(capture.audio),
    };
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('A file already exists at ' + destination + '. Choose another name.');
    throw error;
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

export function coverageTolerance(duration) {
  return Math.min(1, Math.max(0.35, duration * 0.0015));
}

export async function inspectTracks(media, signal, gapTolerance = coverageTolerance(0)) {
  const tracks = new Map(), packets = new Map();
  function parse(line) {
    const [kind, ...fields] = line.split('|');
    const values = Object.fromEntries(fields.filter(field => field.includes('='))
      .map(field => field.split('=', 2)));
    if (kind === 'packet') {
      const index = Number(values.stream_index), pts = Number(values.pts_time);
      if (!Number.isFinite(pts)) return;
      if (!packets.has(index)) packets.set(index, []);
      packets.get(index).push({
        pts, dts: Number(values.dts_time), duration: Number(values.duration_time) || 0,
      });
    } else if (kind === 'stream') {
      tracks.set(Number(values.index), {
        index: Number(values.index),
        type: values.codec_type,
        codec: values.codec_name,
        ...(values.codec_type === 'video' ? { width: Number(values.width), height: Number(values.height) } : {}),
      });
    }
  }
  await runMediaTool('ffprobe', [
    '-v', 'error', '-show_packets', '-show_streams', '-show_entries',
    'packet=stream_index,pts_time,dts_time,duration_time:stream=index,codec_type,codec_name,width,height',
    '-of', 'compact=p=1:nk=0', ...mediaInput(media),
  ], { signal, stdout: parse });

  return [...tracks.values()].flatMap(track => {
    const rows = packets.get(track.index);
    if (!rows?.length) return [];
    const backwards = [];
    for (let i = 1; i < rows.length; ++i) {
      if (rows[i].dts < rows[i - 1].dts - 0.00001) backwards.push(rows[i].pts);
    }
    rows.sort((a, b) => a.pts - b.pts);
    const first = rows[0].pts;
    let last = first, rangeStart = first, gap = 0;
    const ranges = [], repeated = [];
    for (let i = 0; i < rows.length; i++) {
      const { pts, duration } = rows[i];
      if (i && pts === rows[i - 1].pts) repeated.push(pts);
      if (pts - last > gapTolerance) {
        ranges.push([rangeStart, last]);
        rangeStart = pts;
      }
      gap = Math.max(gap, pts - last);
      last = Math.max(last, pts + duration);
    }
    ranges.push([rangeStart, last]);
    return [{
      ...track, first_seconds: rounded(first), end_seconds: rounded(last),
      max_gap_seconds: rounded(gap), packets: rows.length,
      backwards_dts: backwards.length, duplicate_pts: repeated.length,
      coverage: { ranges, backwards, repeated },
    }];
  });
}

export function frameCoverageFailures(track, range, origin, duration) {
  const start = origin + range.start_seconds, end = origin + range.end_seconds;
  const epsilon = 0.000001;
  const tolerance = coverageTolerance(duration);
  const startSlack = range.start_seconds === 0 ? tolerance : epsilon;
  const endSlack = Math.abs(range.end_seconds - duration) <= epsilon ? tolerance : epsilon;
  const includes = time => time >= start - epsilon && time < end - binEpsilon;
  const { ranges, repeated, backwards } = track.coverage;
  const checks = {
    range_coverage: ranges.some(([from, to]) => from < end && to > start
      && from <= start + startSlack && to >= end - endSlack),
    duplicate_pts: !repeated.some(includes),
    backwards_dts: !backwards.some(includes),
  };
  return Object.keys(checks).filter(key => !checks[key]);
}

export function validateFrameRange(start, end) {
  if (![start, end].every(Number.isFinite) || start < 0 || end <= start) {
    throw new Error('Provide finite start_seconds >= 0 and end_seconds > start_seconds.');
  }
}

export function frameGrid(start, end, fps) {
  validateFrameRange(start, end);
  if (!Number.isFinite(fps) || fps <= 0) throw new Error('Provide finite fps > 0.');
  const expected = Math.max(1, Math.ceil((end - start) * fps - binEpsilon));
  if (expected > maxFrames) throw new Error('The requested interval exceeds ' + maxFrames + ' frames. Use a shorter interval or a lower FPS.');
  return expected;
}

export async function sampleFrames(video, options, signal) {
  const { start_seconds: start, end_seconds: end, fps, output_dir } = options;
  const expected = frameGrid(start, end, fps);
  if (end > video.duration_seconds + 0.000001) {
    throw new Error('end_seconds exceeds the captured duration of ' + video.duration_seconds + ' seconds.');
  }
  const width = options.max_width ?? 1080;
  if (!Number.isInteger(width) || width < 32 || width > 4096) {
    throw new Error('max_width must be an integer from 32 to 4096.');
  }

  const root = resolveOutputDirectory(output_dir);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'frames-'));
  try {
    const inputStart = start + video.timeline_origin_seconds;
    const inputEnd = end + video.timeline_origin_seconds;
    const bucket = time => 'floor((' + time + '-(' + decimal(inputStart) + '))*' + decimal(fps) + '+0.0000001)';
    const test = 'gte(t,' + decimal(inputStart) + ')*lt(t,' + decimal(inputEnd)
      + ')*(isnan(prev_selected_t)+gt(' + bucket('t') + ',' + bucket('prev_selected_t') + '))';
    const filter = "trim=end=" + decimal(inputEnd) + ",select='" + test + "',scale=w='min(iw,"
      + width + ")':h=-2,showinfo";
    const timestamps = [];
    let timeBase;
    const seek = inputStart > 3 ? ['-seek_timestamp', '1', '-ss', decimal(inputStart - 2)] : [];
    const framePattern = join(dir.replaceAll('%', '%%'), 'frame-%05d.jpg');
    await runMediaTool('ffmpeg', [
      '-hide_banner', '-nostdin', '-loglevel', 'info', '-copyts', ...seek,
      ...mediaInput(video.video.asset), '-map', '0:' + video.video.track.index,
      '-an', '-vf', filter, '-fps_mode', 'passthrough',
      '-frames:v', String(expected), '-q:v', '3', framePattern,
    ], {
      signal,
      stderr: line => {
        if (!line.includes('Parsed_showinfo_')) return;
        const base = /config in time_base:\s*(\d+)\/(\d+)/.exec(line);
        if (base) timeBase = Number(base[1]) / Number(base[2]);
        const frame = /\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\s*([-+.e\d]+)/i.exec(line);
        if (frame) timestamps[Number(frame[1])] = timeBase ? Number(frame[2]) * timeBase : Number(frame[3]);
      },
    });

    const filenames = (await readdir(dir)).filter(name => /^frame-\d{5}\.jpg$/.test(name)).sort();
    if (filenames.length !== timestamps.length || filenames.some((_, i) => !Number.isFinite(timestamps[i]))) {
      throw new Error('FFmpeg output could not be paired with source frame timestamps.');
    }
    const slots = new Set();
    const frames = filenames.map((name, i) => {
      const time = timestamps[i] - video.timeline_origin_seconds;
      const slot = Math.floor((time - start) * fps + binEpsilon);
      if (slot < 0 || slot >= expected || slots.has(slot)) {
        throw new Error('FFmpeg returned a frame outside the requested sampling grid.');
      }
      slots.add(slot);
      return {
        slot, requested_seconds: rounded(start + slot / fps), time_seconds: rounded(time),
        source_pts_seconds: rounded(timestamps[i]), path: join(dir, name),
      };
    });
    const missing = Array.from({ length: expected }, (_, slot) => slot).filter(slot => !slots.has(slot));
    const manifest = {
      source_url: video.source_url,
      start_seconds: start, end_seconds: end, fps,
      expected_frames: expected, actual_frames: frames.length,
      missing_slots: missing,
      missing_seconds: missing.map(slot => rounded(start + slot / fps)),
      frames,
      manifest_path: join(dir, 'timeline.json'),
    };
    await writeFile(manifest.manifest_path, JSON.stringify(manifest, null, 2) + '\n', { signal });
    return manifest;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
