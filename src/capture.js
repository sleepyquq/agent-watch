import { setTimeout as wait } from 'node:timers/promises';
import { Edge } from './edge.js';
import { ensureExtension, extensionVersion } from './extension.js';
import { MemoryMedia } from './memory.js';
import { coverageTolerance, frameCoverageFailures, inspectTracks, mediaFormat, validateDecoding } from './ffmpeg.js';

const stateKey = '__agentWatch';
const downloadKey = '__agentWatchPayload';
const chunkBytes = 1024 * 1024;

export function videoUrl(input) {
  let url;
  try { url = new URL(input); } catch { throw new Error('Provide a valid HTTP(S) video URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Provide a HTTP(S) video URL without credentials.');
  }
  return url.href;
}

export function douyinVideoId(input) {
  const url = new URL(input);
  if (!/(^|\.)douyin\.com$/.test(url.hostname)) return null;
  const id = url.searchParams.get('modal_id') || /^\/video\/(\d+)\/?$/.exec(url.pathname)?.[1];
  return /^\d+$/.test(id || '') ? id : null;
}

async function poll(read, until, milliseconds, signal, interval = 650) {
  const deadline = Date.now() + milliseconds;
  do {
    signal.throwIfAborted();
    const result = await read();
    if (until(result)) return result;
    if (Date.now() < deadline) await wait(interval, undefined, { signal });
  } while (Date.now() < deadline);
  return undefined;
}

export function choosePlayer(key, requiredId) {
  const scope = requiredId
    ? `[data-e2e-vid="${requiredId}"], [data-aweme-id="${requiredId}"], [data-e2e="player-container"].video_${requiredId}`
    : null;
  if (window[key]) return window[key].snapshot();

  const primary = [...document.querySelectorAll('video')]
    .filter(video => video.readyState >= 2 && video.videoWidth > 0 && Number.isFinite(video.duration) && video.duration > 0)
    .filter(video => (!scope || video.closest(scope)) && (video.currentSrc.startsWith('blob:') || video.srcObject
      || (requiredId && /^https?:\/\//.test(video.currentSrc))))
    .map(video => {
      const rect = video.getBoundingClientRect();
      const visibleWidth = Math.min(innerWidth, rect.right) - Math.max(0, rect.left);
      const visibleHeight = Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top);
      return { video, area: Math.max(0, visibleWidth) * Math.max(0, visibleHeight) };
    })
    .filter(candidate => candidate.area > 0)
    .sort((a, b) => b.area - a.area || b.video.videoWidth * b.video.videoHeight - a.video.videoWidth * a.video.videoHeight)[0];
  if (!primary) return null;

  const video = primary.video;
  const pendingKey = key + 'Pending';
  const pending = window[pendingKey];
  if (pending?.video !== video) {
    window[pendingKey] = { video, since: performance.now() };
    return null;
  }
  if (performance.now() - pending.since < 1300) return null;
  delete window[pendingKey];
  const state = {
    peak_seconds: video.currentTime,
    completed: false,
    encrypted: Boolean(video.mediaKeys),
  };
  const controller = {
    video, state,
    snapshot() {
      return {
        ...state,
        peak_seconds: Math.max(state.peak_seconds, video.currentTime),
        completed: state.completed || (video.ended && video.currentTime >= video.duration - 0.25),
        encrypted: state.encrypted || Boolean(video.mediaKeys),
        attached: video.isConnected && (!scope || Boolean(video.closest(scope))),
        direct_source: !video.srcObject && /^https?:\/\//.test(video.currentSrc) ? video.currentSrc : null,
        duration_seconds: video.duration,
        position_seconds: video.currentTime,
        buffered_ranges: Array.from({ length: video.buffered.length }, (_, i) =>
          [video.buffered.start(i), video.buffered.end(i)]),
        visibility: document.visibilityState,
        width: video.videoWidth,
        height: video.videoHeight,
        has_audio: Boolean(video.webkitAudioDecodedByteCount || video.audioTracks?.length),
        title: document.title.slice(0, 200),
        location: location.href,
      };
    },
    play() {
      video.muted = true;
      video.loop = false;
      video.playbackRate = 1;
      void video.play().then(() => { delete state.play_error; }, error => { state.play_error = error.name; });
    },
  };

  window.addEventListener('ended', event => {
    if (event.target !== video || state.completed) return;
    state.peak_seconds = Math.max(state.peak_seconds, video.currentTime);
    state.completed = true;
    video.pause();
    event.stopImmediatePropagation();
  }, true);
  video.addEventListener('timeupdate', () => {
    const now = video.currentTime;
    const wrap = Math.min(1.2, video.duration * 0.08);
    if (state.peak_seconds > video.duration - wrap && now < wrap && now < state.peak_seconds) {
      state.completed = true;
      video.pause();
    }
    state.peak_seconds = Math.max(state.peak_seconds, now);
  });
  video.addEventListener('encrypted', () => { state.encrypted = true; });
  new MutationObserver(() => { if (video.loop) video.loop = false; })
    .observe(video, { attributes: true, attributeFilter: ['loop'] });

  window[key] = controller;
  return controller.snapshot();
}

function readPlayer(key) {
  return window[key]?.snapshot();
}

function startPlayer(key, fromStart) {
  const player = window[key];
  if (!player) return false;
  if (fromStart && player.video.currentTime > 0.25) {
    player.video.currentTime = 0;
    player.state.peak_seconds = 0;
  }
  player.play();
  return true;
}

async function extensionInventory(url) {
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find(item => item.url === url);
  if (tab?.id === undefined) return [];
  const result = await chrome.runtime.sendMessage({ type: 'LIST', tabId: tab.id });
  return (result?.frames || []).filter(frame => frame.frameId === 0).flatMap(frame =>
    frame.items.map(({ id, type, size, saveable, truncated, note }) =>
      ({ id, type, size, saveable, truncated, note })));
}

function prepareBlob(id, key, limit) {
  return new Promise(resolve => {
    const requestId = 'cvf-' + Math.random().toString(36).slice(2);
    function finish(result) {
      clearTimeout(timer);
      document.removeEventListener('blobdl:event', onPrepared);
      resolve(result);
    }
    async function onPrepared(event) {
      let message;
      try { message = JSON.parse(event.detail); } catch { return; }
      if (message.type !== 'prepared' || message.requestId !== requestId) return;
      document.removeEventListener('blobdl:event', onPrepared);
      const url = message.result?.url;
      if (!message.result?.ok || typeof url !== 'string' || !url.startsWith('blob:' + location.origin + '/')) {
        finish({ error: 'The extension did not provide a same-origin media Blob' });
        return;
      }
      try {
        const blob = await (await fetch(url)).blob();
        if (!blob.size || blob.size > limit) {
          finish({ error: 'The captured track exceeded the available memory budget or was empty' });
          return;
        }
        window[key] = blob;
        finish({ size: blob.size });
      } catch {
        finish({ error: 'The extension media Blob could not be read' });
      }
    }
    const timer = setTimeout(() => finish({ error: 'The extension did not respond' }), 6500);
    document.addEventListener('blobdl:event', onPrepared);
    document.dispatchEvent(new CustomEvent('blobdl:command', {
      detail: JSON.stringify({ type: 'prepare', requestId, id }),
    }));
  });
}

async function blobSlice(key, from, to) {
  const blob = window[key];
  if (!blob) return null;
  const bytes = new Uint8Array(await blob.slice(from, to).arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 16384) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
  }
  return btoa(binary);
}

async function prepareDirect(key, playerKey, source, limit) {
  const player = window[playerKey]?.snapshot();
  if (!player?.attached || player.encrypted || player.direct_source !== source) {
    return { error: 'The requested player no longer exposes the selected media.' };
  }
  try {
    const response = await fetch(source, { signal: AbortSignal.timeout(40000) });
    if (!response.ok || !response.body) return { error: 'The player media returned HTTP ' + response.status };
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      if (Number(response.headers.get('content-length')) > limit) {
        return { error: 'The player media exceeded the available memory budget.' };
      }
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) return { error: 'The player media exceeded the available memory budget.' };
        chunks.push(value);
      }
      window[key] = new Blob(chunks);
      return { size };
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch {
    return { error: 'The selected player media could not be fetched in Edge.' };
  }
}

async function readBlob(edge, tab, prepare, args, signal, timeout) {
  try {
    const result = await edge.evaluate(tab, prepare, args, signal, timeout);
    if (!result?.size) throw new Error(result?.error || 'No data in captured track');
    const buffer = Buffer.allocUnsafe(result.size);
    for (let offset = 0; offset < buffer.length; offset += chunkBytes) {
      const end = Math.min(offset + chunkBytes, buffer.length);
      const data = await edge.evaluate(tab, blobSlice, [downloadKey, offset, end], signal);
      if (!data || buffer.write(data, offset, end - offset, 'base64') !== end - offset) {
        throw new Error('The browser returned an incomplete media chunk');
      }
    }
    return buffer;
  } finally {
    await edge.evaluate(tab, key => { delete window[key]; }, [downloadKey], signal).catch(() => {});
  }
}

export class TrackCoverageError extends Error {
  constructor(message, coverage) {
    super(message);
    this.name = 'TrackCoverageError';
    this.coverage = coverage;
  }
}

function failedCoverageChecks(track, duration, origin) {
  const tolerance = coverageTolerance(duration);
  const checks = {
    start_offset: Math.abs(track.first_seconds - origin) <= tolerance,
    end_offset: Math.abs(track.end_seconds - origin - duration) <= tolerance,
    max_gap: track.max_gap_seconds <= tolerance,
    duplicate_pts: !track.duplicate_pts,
    backwards_dts: !track.backwards_dts,
  };
  return Object.keys(checks).filter(key => !checks[key]);
}

function covers(track, duration, origin) {
  return failedCoverageChecks(track, duration, origin).length === 0;
}

function coverageError(message, type, duration, choices, reasons, range) {
  return new TrackCoverageError([message, ...reasons.slice(0, 1)].join(' '), {
    track_type: type,
    playback_duration_seconds: duration,
    tolerance_seconds: coverageTolerance(duration),
    requested_range: range,
    tracks: choices.slice(0, 4).map(({ track, origin }) => {
      const { coverage, ...summary } = track;
      return {
        ...summary,
        timeline_origin_seconds: origin,
        failed_checks: range ? frameCoverageFailures(track, range, origin, duration)
          : failedCoverageChecks(track, duration, origin),
      };
    }),
  });
}

async function collectTracks(edge, tab, popup, player, media, memoryLimit, { range, forSave, signal, id }) {
  const duration = player.duration_seconds;
  if (id && await edge.evaluate(tab, (width, height) =>
    Array.from(document.querySelectorAll('video')).filter(video =>
      video.videoWidth === width && video.videoHeight === height).length !== 1,
  [player.width, player.height], signal)) {
    throw coverageError('The extension tracks cannot be attributed to one player at this resolution.',
      'video', duration, [], [], range);
  }
  await edge.evaluate(popup, extensionInventory, [player.location], signal);
  await wait(550, undefined, { signal });
  const items = await edge.evaluate(popup, extensionInventory, [player.location], signal);
  const playerLabel = `<video> ${player.width}×${player.height}`;
  const candidates = items.filter(item =>
    item.saveable && !item.truncated && item.size > 0
    && (!id || item.note?.split(' · ')[0] === playerLabel)
    && (item.type.startsWith('video/') || (!range && item.type.startsWith('audio/'))))
    .sort((a, b) => b.size - a.size);
  if (!candidates.length) {
    const message = 'Blob Downloader did not capture a playable media track in this page.';
    if (range || forSave) throw coverageError(message, 'video', duration, [], [], range);
    throw new Error(message);
  }
  const collected = [];
  const reasons = [];
  let stored = 0;

  for (const item of candidates) {
    signal.throwIfAborted();
    const available = memoryLimit - stored;
    if (item.size > available) {
      reasons.push('a captured track exceeded the memory budget');
      continue;
    }
    let asset;
    try {
      const buffer = await readBlob(edge, tab, prepareBlob, [item.id, downloadKey, available], signal);
      const format = mediaFormat(buffer);
      if (!format) throw new Error('track is neither MP4 nor WebM');
      asset = { ...media.add(buffer), format };
      const tracks = await inspectTracks(asset, signal, coverageTolerance(duration));
      if (tracks.length) {
        stored += buffer.length;
        collected.push({ asset, tracks });
      } else asset.release();
    } catch (error) {
      asset?.release();
      signal.throwIfAborted();
      reasons.push(error.message.split('\n')[0]);
    }
  }

  return selectTracks(collected, player, { range, forSave, reasons,
    hasAudio: player.has_audio || candidates.some(item => item.type.startsWith('audio/')) });
}

async function collectDirect(edge, tab, player, media, memoryLimit, { range, forSave, signal }) {
  const buffer = await readBlob(edge, tab, prepareDirect,
    [downloadKey, stateKey, player.direct_source, memoryLimit], signal, 45000);
  const format = mediaFormat(buffer);
  if (!format) throw new Error('The selected player media is neither MP4 nor WebM.');
  const asset = { ...media.add(buffer), format };
  const tracks = await inspectTracks(asset, signal, coverageTolerance(player.duration_seconds));
  return selectTracks([{ asset, tracks }], player, { range, forSave, hasAudio: player.has_audio });
}

function selectTracks(collected, player, { range, forSave, reasons = [], hasAudio }) {
  const duration = player.duration_seconds;
  const choices = collected.flatMap(({ asset, tracks }) => tracks.map(track => ({ asset, track })));
  const videoChoices = choices.filter(({ track }) => track.type === 'video')
    .map(choice => {
      const { track } = choice;
      // An incomplete capture cannot establish a new origin from its first packet.
      const origin = !covers(track, duration, 0) && covers(track, duration, track.first_seconds)
        ? track.first_seconds : 0;
      const available = track.coverage.ranges.reduce((sum, [start, end]) => sum + end - start, 0);
      return { ...choice, origin, available };
    })
    .sort((a, b) => {
      const distance = ({ track }) => Math.abs(track.width - player.width) + Math.abs(track.height - player.height);
      return distance(a) - distance(b) || b.track.packets - a.track.packets;
    });

  let video;
  if (range) {
    video = videoChoices.find(({ track, origin }) => !frameCoverageFailures(track, range, origin, duration).length);
  } else {
    video = videoChoices.find(({ track, origin }) => covers(track, duration, origin));
    if (!video && !forSave) video = videoChoices.sort((a, b) => b.available - a.available)[0];
  }

  if (!video) {
    let message = forSave ? 'Captured video did not cover the full playback timeline.' : 'No usable video track was captured.';
    if (range) message = 'Captured video did not cover the requested frame range.';
    throw coverageError(message, 'video', duration, videoChoices, reasons, range);
  }
  const fullVideo = covers(video.track, duration, video.origin);
  const audioChoices = choices.filter(({ track }) => track.type === 'audio');
  const alignedAudio = fullVideo && !range
    ? audioChoices.filter(({ track }) => covers(track, duration, video.origin)) : [];
  const audio = alignedAudio.find(choice => choice.asset === video.asset) || alignedAudio[0];
  hasAudio ||= audioChoices.length > 0;
  if (forSave && hasAudio && !audio) {
    throw coverageError('The page had audio, but no captured audio track covered the full playback timeline.',
      'audio', duration, audioChoices.map(choice => ({ ...choice, origin: video.origin })), reasons);
  }
  for (const { asset } of collected) {
    if (asset !== video.asset && asset !== audio?.asset) asset.release();
  }

  const frameRanges = fullVideo ? [{ start_seconds: 0, end_seconds: duration }]
    : video.track.coverage.ranges.map(([start, end]) => ({
      start_seconds: Math.max(0, start - video.origin), end_seconds: Math.min(duration, end - video.origin),
    })).filter(({ start_seconds, end_seconds }) => end_seconds > start_seconds);
  return { video, audio: audio ?? null, frame_ranges: frameRanges, save_ready: !range && fullVideo && (!hasAudio || Boolean(audio)) };
}

export async function captureVideo(input, { signal, update = () => {}, range, forSave = false } = {}) {
  const url = videoUrl(input);
  const memoryLimit = Number(process.env.VIDEO_FRAME_MAX_MEDIA_MIB || 512) * 1024 * 1024;
  if (!Number.isSafeInteger(memoryLimit) || memoryLimit <= 0) {
    throw new Error('VIDEO_FRAME_MAX_MEDIA_MIB must be a positive memory size.');
  }
  const clientSignal = signal || new AbortController().signal;
  const id = douyinVideoId(url);
  update({ phase: 'starting_edge' });
  const extension = await ensureExtension({ signal: clientSignal });
  const edge = await Edge.launch(clientSignal);
  let media, completed = false;

  try {
    const installed = await edge.call('Extensions.loadUnpacked', { path: extension }, undefined, clientSignal)
      .catch(error => {
        throw new Error('Edge could not load Blob Downloader. Use a current Edge release with Extensions.loadUnpacked support.', { cause: error });
      });
    const popup = await edge.tab(clientSignal);
    await edge.navigate(popup, 'chrome-extension://' + installed.id + '/popup.html', clientSignal);
    const tab = await edge.tab(clientSignal);
    await edge.activate(tab.targetId, clientSignal);
    update({ phase: 'loading_player' });
    const loadPlayer = async address => {
      await edge.navigate(tab, address, clientSignal);
      return poll(async () => {
        try {
          const page = await edge.evaluate(tab, () => document.visibilityState, [], clientSignal);
          if (page === 'hidden') await edge.activate(tab.targetId, clientSignal);
          return await edge.evaluate(tab, choosePlayer, [stateKey, id], clientSignal);
        } catch {
          clientSignal.throwIfAborted();
          return null;
        }
      }, Boolean, 35000, clientSignal);
    };
    // Use the single-work player when a feed link identifies a specific work.
    const detailUrl = id ? 'https://www.douyin.com/video/' + id : url;
    let loaded = await loadPlayer(detailUrl);
    if (!loaded && detailUrl !== url) loaded = await loadPlayer(url);
    if (!loaded) throw new Error('No ready player for the requested video was found in isolated Edge.');
    if (loaded.encrypted) throw new Error('The player reported encrypted media.');

    const checkRange = player => {
      if (range && range.end_seconds > player.duration_seconds + 0.000001) {
        throw new Error('end_seconds exceeds the video duration of ' + player.duration_seconds + ' seconds.');
      }
    };
    const finish = async (player, tracks, visibleFallback = false) => {
      if (forSave) {
        update({ phase: 'validating_decode', duration_seconds: player.duration_seconds });
        await validateDecoding(tracks, clientSignal);
      }
      completed = true;
      return {
        ...tracks,
        decode_verified: forSave,
        source_url: url, title: player.title, duration_seconds: player.duration_seconds,
        timeline_origin_seconds: tracks.video.origin,
        edge_version: edge.product, extension_version: extensionVersion,
        visibility: player.visibility, used_headless_active_tab: visibleFallback,
        close: () => media.close(),
      };
    };

    if (loaded.direct_source) {
      checkRange(loaded);
      update({ phase: 'reading_player_media', duration_seconds: loaded.duration_seconds });
      media = await MemoryMedia.open();
      const tracks = await collectDirect(edge, tab, loaded, media, memoryLimit, { range, forSave, signal: clientSignal });
      return await finish(loaded, tracks);
    }

    await edge.evaluate(tab, startPlayer, [stateKey, true], clientSignal);
    const started = await poll(() => edge.evaluate(tab, readPlayer, [stateKey], clientSignal),
      state => state?.position_seconds > 0.22 || state?.completed || state?.encrypted,
      18000, clientSignal, 350);
    if (!started) throw new Error('The video did not start playback in isolated Edge.');
    if (started.encrypted) throw new Error('The player reported encrypted media.');

    await edge.activate(edge.blank, clientSignal);
    let stalled = Date.now(), peak = started.peak_seconds, visibleFallback = false;
    let lastProgress = 0;
    const readPlayback = async () => {
      const state = await edge.evaluate(tab, readPlayer, [stateKey], clientSignal);
      if (!state?.attached) throw new Error('The requested player was replaced before playback finished.');
      if (state.encrypted) throw new Error('The player reported encrypted media.');
      if (state.peak_seconds > peak + 0.04) {
        stalled = Date.now();
        peak = state.peak_seconds;
      }
      if (!state.completed && Date.now() - stalled > 25000) {
        if (visibleFallback) throw new Error('Playback stalled at ' + peak.toFixed(2) + ' seconds.');
        visibleFallback = true;
        stalled = Date.now();
        await edge.activate(tab.targetId, clientSignal);
        await edge.evaluate(tab, startPlayer, [stateKey, false], clientSignal);
      }
      if (state.completed || Date.now() - lastProgress >= 5000) {
        lastProgress = Date.now();
        update({
          phase: 'playing',
          duration_seconds: state.duration_seconds,
          position_seconds: peak,
          visibility: state.visibility,
          used_headless_active_tab: visibleFallback,
        });
      }
      return state;
    };
    const reachedEnd = state => state.completed || (range && state.peak_seconds >= range.end_seconds);
    const bufferedThrough = state => range && state.buffered_ranges.some(([start, end]) =>
      start <= range.start_seconds + 0.000001 && end >= range.end_seconds);
    const targetTime = Math.min(loaded.duration_seconds, range?.end_seconds ?? Infinity);
    const waitForPlayback = async condition => {
      const state = await poll(readPlayback, condition, targetTime * 1000 + 110000, clientSignal, 1050);
      if (!state) throw new Error('The video did not reach the requested playback position.');
      return state;
    };
    const collect = async state => {
      checkRange(state);
      update({ phase: 'validating_tracks', position_seconds: state.peak_seconds, duration_seconds: state.duration_seconds });
      media = await MemoryMedia.open();
      return collectTracks(edge, tab, popup, state, media, memoryLimit, { range, forSave, signal: clientSignal, id });
    };

    let player = await waitForPlayback(state => reachedEnd(state) || bufferedThrough(state));
    let tracks;
    try {
      tracks = await collect(player);
    } catch (error) {
      if (!range || reachedEnd(player) || !(error instanceof TrackCoverageError)) throw error;
      media.close();
      media = undefined;
      lastProgress = 0;
      player = await waitForPlayback(reachedEnd);
      tracks = await collect(player);
    }
    return await finish(player, tracks, visibleFallback);
  } finally {
    if (!completed) media?.close();
    await edge.close().catch(error => process.stderr.write('Could not remove the isolated Edge profile: ' + error.message + '\n'));
  }
}
