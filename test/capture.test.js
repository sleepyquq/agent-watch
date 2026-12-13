import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { choosePlayer, douyinVideoId } from '../src/capture.js';

test('locks onto the requested Douyin player instead of a larger preloaded video', () => {
  const id = '7713077285549909686';
  const url = 'https://www.douyin.com/jingxuan?modal_id=' + id;
  const makeVideo = (source, width, matches) => ({
    currentSrc: source, videoWidth: width, videoHeight: width, readyState: 4, duration: 30,
    currentTime: 0, isConnected: true, buffered: { length: 0 },
    closest: selector => matches && selector.includes(`[data-e2e-vid="${id}"]`),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: width, bottom: width }),
    addEventListener() {},
  });
  const unrelated = makeVideo('blob:https://www.douyin.com/other', 640, false);
  const requested = makeVideo('https://v26-web.douyinvod.com/requested.mp4', 320, true);
  const document = { title: 'Requested work', visibilityState: 'visible', querySelectorAll: () => [unrelated] };
  let now = 0;
  const page = {
    window: { addEventListener() {} }, location: { href: url }, document,
    innerWidth: 1000, innerHeight: 1000, performance: { now: () => now },
    MutationObserver: class { observe() {} }, id,
  };
  const select = () => runInNewContext(`(${choosePlayer})('player', id)`, page);
  assert.equal(douyinVideoId(url), id);
  assert.equal(douyinVideoId('https://www.douyin.com/video/' + id), id);
  assert.equal(douyinVideoId('https://www.douyin.com.example/video/' + id), null);
  assert.equal(select(), null);
  document.querySelectorAll = () => [unrelated, requested];
  assert.equal(select(), null);
  now = 1500;
  assert.equal(select().direct_source, requested.currentSrc);
  requested.isConnected = false;
  assert.equal(select().attached, false);
});
