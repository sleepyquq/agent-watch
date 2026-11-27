import { spawn } from 'node:child_process';
import { access, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';

async function edgeExecutable() {
  if (process.env.EDGE_PATH) return process.env.EDGE_PATH;
  if (process.platform === 'darwin') {
    return '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  }
  if (process.platform !== 'win32') return 'microsoft-edge';
  const systemDrive = parse(process.env.SystemRoot || 'C:\\Windows').root;
  for (const root of [
    process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA,
    join(systemDrive, 'Program Files (x86)'), join(systemDrive, 'Program Files'),
    join(homedir(), 'AppData', 'Local'),
  ]) {
    if (!root) continue;
    const path = join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (await access(path).then(() => true, () => false)) return path;
  }
  throw new Error('Microsoft Edge was not found. Set EDGE_PATH to its executable.');
}

export class Edge {
  #process;
  #profile;
  #closed;
  #exit;
  #pending = new Map();
  #id = 0;
  #failure;

  static async launch(signal) {
    signal?.throwIfAborted();
    const executable = await edgeExecutable();
    const profile = await mkdtemp(join(await realpath(tmpdir()), 'agent-watch-'));
    const edge = new Edge(executable, profile);
    try {
      const { product } = await edge.call('Browser.getVersion', {}, undefined, signal);
      const { targetInfos } = await edge.call('Target.getTargets', {}, undefined, signal);
      const blank = targetInfos.find(target => target.type === 'page');
      if (blank) edge.blank = blank.targetId;
      else edge.blank = (await edge.call('Target.createTarget', { url: 'about:blank' }, undefined, signal)).targetId;
      await edge.call('Browser.setDownloadBehavior', { behavior: 'deny' }, undefined, signal);
      edge.product = product;
      return edge;
    } catch (error) {
      await edge.close();
      throw error;
    }
  }

  constructor(executable, profile) {
    this.#profile = profile;
    this.#process = spawn(executable, [
      '--headless=new', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
      '--user-data-dir=' + profile,
      '--disk-cache-size=1', '--media-cache-size=1', '--mute-audio',
      '--disable-background-networking', 'about:blank',
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    this.#exit = new Promise(resolve => this.#process.once('close', resolve));
    this.#process.once('error', error => {
      this.#fail(new Error('Could not start Microsoft Edge: ' + error.message));
    });
    this.#process.once('close', () => this.#fail(new Error('Microsoft Edge closed')));
    this.#process.stdio[3].on('error', error => this.#fail(error));
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    this.#process.stdio[4].on('data', chunk => {
      buffer += decoder.write(chunk);
      let boundary;
      while ((boundary = buffer.indexOf('\0')) >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 1);
        if (!raw) continue;
        const message = JSON.parse(raw);
        this.#pending.get(message.id)?.(message);
      }
    });
  }

  #fail(error) {
    this.#failure = error;
    for (const finish of this.#pending.values()) finish({ error: { message: error.message } });
  }

  call(method, params = {}, sessionId, signal, timeout = 15000) {
    signal?.throwIfAborted();
    if (this.#failure) return Promise.reject(this.#failure);
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const onAbort = () => finish({ error: { message: 'Operation cancelled' } });
      const timer = setTimeout(() => finish({ error: { message: 'Timed out' } }), timeout);
      const finish = message => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (message.error) reject(new Error(method + ': ' + message.error.message));
        else resolve(message.result);
      };
      this.#pending.set(id, finish);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#process.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  async tab(signal) {
    const { targetId } = await this.call('Target.createTarget', {
      url: 'about:blank', background: true,
    }, undefined, signal);
    const { sessionId } = await this.call('Target.attachToTarget', {
      targetId, flatten: true,
    }, undefined, signal);
    await this.call('Page.enable', {}, sessionId, signal);
    await this.call('Network.enable', {}, sessionId, signal);
    await this.call('Network.setCacheDisabled', { cacheDisabled: true }, sessionId, signal);
    return { targetId, sessionId };
  }

  activate(targetId, signal) {
    return this.call('Target.activateTarget', { targetId }, undefined, signal);
  }

  async navigate(tab, url, signal) {
    const result = await this.call('Page.navigate', { url }, tab.sessionId, signal);
    if (result.errorText) throw new Error('Edge navigation failed: ' + result.errorText);
  }

  async evaluate(tab, fn, args, signal, timeout = 12000) {
    const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args ?? []) + ')';
    const result = await this.call('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, timeout,
    }, tab.sessionId, signal, timeout + 2000);
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description?.split('\n')[0] || 'Page evaluation failed');
    }
    return result.result.value;
  }

  close() {
    return this.#closed ??= this.#close();
  }

  async #close() {
    if (this.#process.exitCode === null && this.#process.signalCode === null) {
      const force = setTimeout(() => this.#process.kill(), 3000);
      await this.call('Browser.close', {}, undefined, undefined, 4000).catch(() => {});
      await Promise.race([this.#exit, sleep(4000, undefined, { ref: false })]);
      clearTimeout(force);
    }
    const savedPath = await realpath(this.#profile).catch(() => null);
    if (savedPath === this.#profile && dirname(savedPath) === await realpath(tmpdir())) {
      await rm(savedPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}
