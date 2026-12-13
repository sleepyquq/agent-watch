import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { frameCoverageFailures, frameGrid, inspectTracks, resolveOutputDirectory, sampleFrames, saveVideo } from '../src/ffmpeg.js';
import { MemoryMedia } from '../src/memory.js';

test('computes a half-open frame grid with fractional FPS', () => {
  assert.equal(frameGrid(26, 29, 15), 45);
  assert.equal(frameGrid(26.4, 27.8, 7.5), 11);
  assert.equal(frameGrid(0, 0.02, 10), 1);
  assert.throws(() => frameGrid(1, 1, 15));
  assert.throws(() => frameGrid(1, 2, Infinity));
});

test('checks coverage and timing faults within the requested frame range', () => {
  const track = { coverage: { ranges: [[0, 34], [38, 50]], repeated: [40], backwards: [44] } };
  const check = (start_seconds, end_seconds) => frameCoverageFailures(track, { start_seconds, end_seconds }, 0, 60);

  assert.deepEqual(check(26, 29), []);
  assert.deepEqual(check(32, 39), ['range_coverage']);
  assert.deepEqual(check(38, 41), ['duplicate_pts']);
  assert.deepEqual(check(43, 45), ['backwards_dts']);
  assert.deepEqual(check(46, 53), ['range_coverage']);

  const lateTrack = { coverage: { ranges: [[0.2, 0.8]], repeated: [], backwards: [] } };
  assert.deepEqual(frameCoverageFailures(lateTrack, { start_seconds: 0, end_seconds: 0.1 }, 0, 1), ['range_coverage']);
  assert.deepEqual(frameCoverageFailures(lateTrack, { start_seconds: 0.9, end_seconds: 1 }, 0, 1), ['range_coverage']);
});

test('serves seekable media over loopback and can release it', async () => {
  const media = await MemoryMedia.open();
  try {
    const asset = media.add(Buffer.from('abcdef'));
    const head = await fetch(asset.url, { method: 'HEAD' });
    assert.equal(head.headers.get('content-length'), '6');
    assert.equal(await head.text(), '');
    const partial = await fetch(asset.url, { headers: { Range: 'bytes=-3' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 3-5/6');
    assert.equal(await partial.text(), 'def');
    const invalid = await fetch(asset.url, { headers: { Range: 'bytes=20-40' } });
    assert.equal(invalid.status, 416);
    asset.release();
    assert.equal((await fetch(asset.url)).status, 404);
  } finally { media.close(); }
});

test('samples genuine frames after seeking and reports unfilled slots', async () => {
  const fixture = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=5:d=8',
    '-c:v', 'mpeg4', '-bf', '0', '-g', '5', '-movflags', 'empty_moov+default_base_moof+frag_keyframe',
    '-f', 'mp4', 'pipe:1',
  ], { windowsHide: true });
  assert.equal(fixture.status, 0, String(fixture.stderr || fixture.error));
  const media = await MemoryMedia.open();
  const output = await mkdtemp(join(tmpdir(), 'video frame 100%-'));
  try {
    const asset = { ...media.add(fixture.stdout), format: 'mov' };
    const [track] = await inspectTracks(asset);
    assert.equal(track.packets, 40);
    assert.deepEqual(frameCoverageFailures(track, { start_seconds: 3.5, end_seconds: 4.5 }, 0, 8), []);
    const result = await sampleFrames({
      source_url: 'https://example.invalid/test', duration_seconds: 8,
      timeline_origin_seconds: 0, video: { asset, track },
    }, { start_seconds: 3.5, end_seconds: 4.5, fps: 10, output_dir: output });
    assert.equal(result.expected_frames, 10);
    assert.equal(result.actual_frames, 5);
    assert.deepEqual(result.missing_slots, [0, 2, 4, 6, 8]);
    assert.deepEqual(result.frames.map(row => row.time_seconds), [3.6, 3.8, 4, 4.2, 4.4]);
    assert.equal(dirname(dirname(result.manifest_path)), output);
    assert.equal((await readFile(result.frames[0].path)).readUInt16BE(0), 0xffd8);
  } finally {
    media.close();
    await rm(output, { recursive: true, force: true });
  }
});

test('uses the system temporary directory unless an output directory is selected', () => {
  const selected = join(tmpdir(), 'selected output');
  assert.equal(resolveOutputDirectory(), resolve(tmpdir(), 'agent-watch'));
  assert.equal(resolveOutputDirectory(selected), resolve(selected));
  assert.throws(() => resolveOutputDirectory(' '), /valid output directory/);
});

test('saves two memory tracks as a local video and keeps an existing file intact', async () => {
  const makeTrack = (input, codec, type) => {
    const result = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', input,
      '-c:' + type, codec, '-movflags', 'empty_moov+default_base_moof+frag_keyframe',
      '-f', 'mp4', 'pipe:1',
    ], { windowsHide: true });
    assert.equal(result.status, 0, String(result.stderr || result.error));
    return result.stdout;
  };

  const media = await MemoryMedia.open();
  const output = await mkdtemp(join(tmpdir(), 'video-frame-save-test-'));
  try {
    const video = { asset: { ...media.add(makeTrack('testsrc2=size=96x64:rate=5:d=1', 'mpeg4', 'v')), format: 'mov' },
      track: { index: 0, codec: 'mpeg4' } };
    const audio = { asset: { ...media.add(makeTrack('sine=frequency=440:duration=1', 'aac', 'a')), format: 'mov' },
      track: { index: 0, codec: 'aac' } };
    const capture = { video, audio, title: 'Fixture', duration_seconds: 1 };
    const options = { output_dir: output, filename: 'saved.mp4' };
    const saved = await saveVideo(capture, options);
    assert.equal(saved.path, join(output, 'saved.mp4'));
    assert.equal(saved.has_audio, true);
    const bytes = await readFile(saved.path);
    assert.equal(saved.bytes, bytes.length);
    await assert.rejects(() => saveVideo(capture, options), /already exists/);
    await assert.rejects(() => saveVideo(capture, { ...options, filename: '../escape.mp4' }), /valid file name/);
    assert.deepEqual(await readdir(output), ['saved.mp4']);
    assert.deepEqual(await readFile(saved.path), bytes);

    const bad = { ...media.add(Buffer.from('ftyp without any playable data')), format: 'mov' };
    await assert.rejects(() => saveVideo({ ...capture, video: { ...video, asset: bad } },
      { ...options, filename: 'corrupt.mp4' }), /ffmpeg exited with code/);
    assert.deepEqual(await readdir(output), ['saved.mp4']);

    media.close();
    const checked = spawnSync(process.env.FFPROBE_PATH || 'ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', saved.path,
    ], { windowsHide: true });
    assert.equal(checked.status, 0, String(checked.stderr || checked.error));
    assert.deepEqual(JSON.parse(checked.stdout).streams.map(track => track.codec_type), ['video', 'audio']);
  } finally {
    media.close();
    await rm(output, { recursive: true, force: true });
  }
});
