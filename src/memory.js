import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export class MemoryMedia {
  #media = new Map();
  #server;
  #port;

  static async open() {
    const media = new MemoryMedia();
    await new Promise((ok, fail) => {
      media.#server.once('error', fail);
      media.#server.listen(0, '127.0.0.1', () => {
        media.#server.removeListener('error', fail);
        media.#port = media.#server.address().port;
        media.#server.unref();
        ok();
      });
    });
    return media;
  }

  constructor() {
    this.#server = createServer((req, res) => this.#serve(req, res));
  }

  add(buffer) {
    const path = '/' + randomUUID();
    this.#media.set(path, buffer);
    return {
      url: 'http://127.0.0.1:' + this.#port + path,
      bytes: buffer.length,
      release: () => this.#media.delete(path),
    };
  }

  close() {
    this.#media.clear();
    this.#server.close();
    this.#server.closeAllConnections();
  }

  #serve(req, res) {
    const data = this.#media.get(req.url);
    if (!data || !['GET', 'HEAD'].includes(req.method)) {
      return res.writeHead(404).end();
    }

    let start = 0, end = data.length - 1;
    const range = req.headers.range;
    if (range) {
      const bounds = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!bounds || !(bounds[1] || bounds[2])) {
        return res.writeHead(416, { 'Content-Range': 'bytes */' + data.length }).end();
      }
      if (!bounds[1]) start = Math.max(0, data.length - Number(bounds[2]));
      else {
        start = Number(bounds[1]);
        if (bounds[2]) end = Math.min(end, Number(bounds[2]));
      }
      if (start > end) {
        return res.writeHead(416, { 'Content-Range': 'bytes */' + data.length }).end();
      }
    }

    const headers = {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
    };
    if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + data.length;
    res.writeHead(range ? 206 : 200, headers);
    res.end(req.method === 'HEAD' ? undefined : data.subarray(start, end + 1));
  }
}
