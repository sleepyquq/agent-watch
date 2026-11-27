import { randomUUID } from 'node:crypto';
import { captureVideo, TrackCoverageError, videoUrl } from './capture.js';
import { sampleFrames, saveVideo, validateFrameRange } from './ffmpeg.js';

const maxJobs = 4;

function trackStatus({ asset, track: { coverage, ...track } }) {
  return { ...track, bytes: asset.bytes };
}

export class VideoService {
  #capture;
  #jobs = new Map();
  #queue = Promise.resolve();

  constructor(capture = captureVideo) {
    this.#capture = capture;
  }

  open(url, onUpdate, { start_seconds, end_seconds, for_save = false } = {}) {
    const source = videoUrl(url);
    let range;
    if (start_seconds !== undefined || end_seconds !== undefined) {
      validateFrameRange(start_seconds, end_seconds);
      range = { start_seconds, end_seconds };
    }
    if (typeof for_save !== 'boolean' || (for_save && range)) {
      throw new Error('for_save must be a boolean. A full save capture cannot specify a frame range.');
    }
    if (this.#jobs.size >= maxJobs) {
      throw new Error('Close a previous video before opening another. This process holds up to ' + maxJobs + ' videos.');
    }
    const video_id = randomUUID();
    const job = {
      controller: new AbortController(),
      operations: new Set(),
      data: {
        video_id, source_url: source, status: 'queued', phase: 'queued',
        capture_attempt: 1, capture_range: range, for_save,
      },
    };
    const update = data => {
      Object.assign(job.data, data);
      onUpdate?.({ ...job.data });
    };

    job.task = this.#queue.then(async () => {
      const signal = job.controller.signal;
      if (signal.aborted) return;
      update({ status: 'capturing' });
      const options = { signal, update, range, forSave: for_save };
      try {
        let captured;
        try {
          captured = await this.#capture(source, options);
        } catch (error) {
          if (signal.aborted || !(error instanceof TrackCoverageError)) throw error;
          update({
            phase: 'retrying_capture', capture_attempt: 2, position_seconds: 0,
            duration_seconds: undefined, visibility: undefined, used_headless_active_tab: undefined,
            retry_failure: { error: error.message, coverage: error.coverage },
          });
          signal.throwIfAborted();
          captured = await this.#capture(source, options);
        }
        if (signal.aborted) {
          captured.close();
          return;
        }
        job.video = captured;
        update({
          status: 'ready', phase: 'ready', title: job.video.title,
          duration_seconds: job.video.duration_seconds,
          edge_version: job.video.edge_version,
          extension_version: job.video.extension_version,
          visibility: job.video.visibility,
          used_headless_active_tab: job.video.used_headless_active_tab,
          timeline_origin_seconds: job.video.timeline_origin_seconds,
          frame_ranges: job.video.frame_ranges, save_ready: job.video.save_ready,
          video: trackStatus(job.video.video), audio: job.video.audio ? trackStatus(job.video.audio) : null,
        });
      } catch (error) {
        update({
          status: signal.aborted ? 'closed' : 'failed',
          phase: signal.aborted ? 'closed' : 'failed',
          error: error.message,
          coverage_error: error instanceof TrackCoverageError ? error.coverage : undefined,
        });
      }
    });
    this.#queue = job.task.catch(() => {});
    this.#jobs.set(video_id, job);
    return this.status(video_id);
  }

  #get(videoId) {
    const job = this.#jobs.get(videoId);
    if (!job) throw new Error('No video with that ID is open in this session.');
    return job;
  }

  status(videoId) {
    return { ...this.#get(videoId).data };
  }

  async wait(videoId) {
    const job = this.#get(videoId);
    await job.task;
    if (job.data.status !== 'ready') throw new Error(job.data.error || 'Video is not ready.');
    return { ...job.data };
  }

  async #withReadyVideo(video_id, action) {
    const job = this.#get(video_id);
    if (job.data.status !== 'ready') {
      throw new Error(job.data.error || 'Video is still being captured. Call video_status first.');
    }
    const operation = action(job.video, job.controller.signal);
    job.operations.add(operation);
    try { return await operation; }
    finally { job.operations.delete(operation); }
  }

  frames({ video_id, ...options }) {
    return this.#withReadyVideo(video_id, (video, signal) => sampleFrames(video, options, signal));
  }

  async save({ video_id, ...options }) {
    const result = await this.#withReadyVideo(video_id, (video, signal) => {
      if (!video.save_ready) {
        throw new Error('This session cannot save the full video. Open the same URL with for_save: true and wait until it is ready.');
      }
      return saveVideo(video, options, signal);
    });
    return { video_id, ...result };
  }

  overview({ video_id, frame_count = 8, max_width = 480, output_dir }) {
    if (!Number.isInteger(frame_count) || frame_count < 1 || frame_count > 30) {
      throw new Error('frame_count must be an integer from 1 to 30.');
    }
    const { capture_range, frame_ranges, status } = this.status(video_id);
    if (status !== 'ready') throw new Error('Video is not ready. Call video_status first.');
    const longest = (frame_ranges ?? []).reduce((best, range) => {
      if (!best || range.end_seconds - range.start_seconds > best.end_seconds - best.start_seconds) return range;
      return best;
    }, undefined);
    const range = capture_range ?? longest;
    if (!range) throw new Error('This session has no continuous video range to preview.');
    const fps = frame_count / (range.end_seconds - range.start_seconds);
    return this.frames({ video_id, ...range, fps, max_width, output_dir });
  }

  close(videoId) {
    const job = this.#get(videoId);
    const queued = job.data.status === 'queued';
    this.#jobs.delete(videoId);
    job.controller.abort(new Error('Video session closed'));
    job.video?.close();
    return Promise.allSettled([...(queued ? [] : [job.task]), ...job.operations])
      .then(() => ({ video_id: videoId, status: 'closed' }));
  }

  async closeAll() {
    await Promise.allSettled([...this.#jobs.keys()].map(id => this.close(id)));
  }
}

export function dispatch(service, name, args = {}) {
  switch (name) {
    case 'open_video': return service.open(args.url, undefined, args);
    case 'video_status': return service.status(args.video_id);
    case 'video_overview': return service.overview(args);
    case 'sample_frames': return service.frames(args);
    case 'save_video': return service.save(args);
    case 'close_video': return service.close(args.video_id);
    default: throw new Error('Unknown method: ' + name);
  }
}
