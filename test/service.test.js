import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TrackCoverageError } from '../src/capture.js';
import { dispatch, VideoService } from '../src/service.js';

const source = 'https://example.invalid/video';

function coverageFailure(track_type, failed_checks) {
  return new TrackCoverageError(`${track_type} coverage failed`, { track_type, tracks: [{ failed_checks }] });
}

test('opens only the specified frame range and requires full media to save', async () => {
  const range = { start_seconds: 26, end_seconds: 29 };
  const service = new VideoService(async (url, options) => {
    assert.equal(url, source);
    assert.deepEqual(options.range, range);
    assert.equal(options.forSave, false);
    return {
      duration_seconds: 200, frame_ranges: [range], save_ready: false,
      video: { track: {}, asset: { bytes: 123 } }, close() {},
    };
  });

  try {
    assert.throws(() => dispatch(service, 'open_video', { url: source, end_seconds: 29 }), /start_seconds/);
    assert.throws(() => dispatch(service, 'open_video', { url: source, ...range, for_save: true }), /cannot specify/);
    const { video_id } = dispatch(service, 'open_video', { url: source, ...range });
    const ready = await service.wait(video_id);
    assert.equal(ready.capture_attempt, 1);
    assert.deepEqual(ready.capture_range, range);
    assert.equal(ready.save_ready, false);
    await assert.rejects(dispatch(service, 'save_video', { video_id }), /for_save: true/);
  } finally {
    await service.closeAll();
  }
});

test('retries a track coverage failure in the same video session and keeps its details', async () => {
  const initialError = coverageFailure('video', ['max_gap']);
  const updates = [];
  let calls = 0, releases = 0;
  const service = new VideoService(async (url, { update }) => {
    assert.equal(url, source);
    if (++calls === 1) {
      update({ phase: 'validating_tracks', position_seconds: 5, duration_seconds: 5 });
      throw initialError;
    }
    return {
      duration_seconds: 5, video: { track: {}, asset: { bytes: 123 } },
      close: () => { releases++; },
    };
  });

  try {
    const { video_id } = service.open(source, status => updates.push(status));
    const ready = await service.wait(video_id);
    const retry = updates.find(status => status.phase === 'retrying_capture');
    assert.equal(retry.status, 'capturing');
    assert.equal(retry.video_id, video_id);
    assert.equal(retry.position_seconds, 0);
    assert.equal(retry.duration_seconds, undefined);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.video_id, video_id);
    assert.equal(ready.capture_attempt, 2);
    assert.deepEqual(ready.retry_failure, { error: initialError.message, coverage: initialError.coverage });
    assert.equal(calls, 2);
  } finally {
    await service.closeAll();
  }
  assert.equal(releases, 1);
});

test('reports both failures and stops after the second attempt', async () => {
  const first = coverageFailure('video', ['duplicate_pts']);
  const second = coverageFailure('audio', ['end_offset']);
  let calls = 0;
  const service = new VideoService(async () => {
    calls++;
    if (calls === 1) throw first;
    throw second;
  });

  try {
    const { video_id } = service.open(source);
    await assert.rejects(service.wait(video_id), /audio coverage failed/);
    const failed = service.status(video_id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.capture_attempt, 2);
    assert.deepEqual(failed.retry_failure.coverage, first.coverage);
    assert.deepEqual(failed.coverage_error, second.coverage);
    assert.equal(calls, 2);
  } finally {
    await service.closeAll();
  }
});

test('does not retry errors outside track coverage validation', async () => {
  let calls = 0;
  const service = new VideoService(async () => {
    calls++;
    throw new Error('The player reported encrypted media.');
  });

  try {
    const { video_id } = service.open(source);
    await assert.rejects(service.wait(video_id), /encrypted media/);
    assert.equal(service.status(video_id).capture_attempt, 1);
    assert.equal(calls, 1);
  } finally {
    await service.closeAll();
  }
});

test('closing a session between attempts prevents a second capture', async () => {
  let calls = 0;
  let closing;
  const service = new VideoService(async () => {
    calls++;
    throw coverageFailure('video', ['max_gap']);
  });

  const { video_id } = service.open(source, status => {
    if (status.phase === 'retrying_capture') closing = service.close(status.video_id);
  });
  try {
    await assert.rejects(service.wait(video_id), /Video session closed/);
    assert.ok(closing);
    assert.equal((await closing).status, 'closed');
    assert.equal(calls, 1);
  } finally {
    await service.closeAll();
  }
});
