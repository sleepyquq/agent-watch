#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { ensureExtension } from './extension.js';
import { frameGrid, resolveOutputDirectory } from './ffmpeg.js';
import { dispatch, VideoService } from './service.js';

function json(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

async function jsonl(service) {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of reader) {
    if (!line.trim()) continue;
    let id;
    try {
      const request = JSON.parse(line);
      id = request.id;
      const result = await dispatch(service, request.method, request.args);
      json({ id, result });
    } catch (error) {
      json({ id, error: error.message });
    }
  }
}

const help = [
  'agent-watch setup [--zip release.zip]',
  'agent-watch mcp',
  'agent-watch jsonl',
  'agent-watch extract <url> --start <seconds> --end <seconds> --fps <fps> [--out <directory>] [--max-width <pixels>]',
  'agent-watch save <url> [--out <directory>] [--name <filename>]',
  'Without --out, results go to the agent-watch folder in the system temporary directory.',
].join('\n');

async function main([command, ...rest], service) {
  if (!command || command === '--help' || command === 'help') {
    process.stdout.write(help + '\n');
    return;
  }
  if (command === 'setup') {
    const { values } = parseArgs({ args: rest, options: { zip: { type: 'string' } } });
    json({ extension_path: await ensureExtension({ zipPath: values.zip }) });
    return;
  }
  if (command === 'mcp') {
    const { startMcp } = await import('./mcp.js');
    await startMcp(service);
    return;
  }
  if (command === 'jsonl') {
    await jsonl(service);
    return;
  }
  if (command === 'extract' || command === 'save') {
    const extracting = command === 'extract';
    const flags = extracting ? ['start', 'end', 'fps', 'out', 'max-width'] : ['out', 'name'];
    const { values, positionals } = parseArgs({
      args: rest, allowPositionals: true,
      options: Object.fromEntries(flags.map(key => [key, { type: 'string' }])),
    });
    if (positionals.length !== 1) throw new Error(help);
    const output_dir = resolveOutputDirectory(values.out);
    let options;
    if (extracting) {
      if (['start', 'end', 'fps'].some(key => !values[key]?.trim())) throw new Error(help);
      options = {
        start_seconds: Number(values.start), end_seconds: Number(values.end), fps: Number(values.fps),
        output_dir, max_width: values['max-width'] ? Number(values['max-width']) : undefined,
      };
      frameGrid(options.start_seconds, options.end_seconds, options.fps);
    } else {
      options = { output_dir, filename: values.name };
    }

    const { video_id } = service.open(positionals[0], status => {
      const { status: state, phase, position_seconds, duration_seconds, capture_attempt, retry_failure, coverage_error } = status;
      process.stderr.write(JSON.stringify({
        status: state, phase, position_seconds, duration_seconds, capture_attempt,
        retry_failure: phase === 'retrying_capture' ? retry_failure : undefined,
        coverage_error,
      }) + '\n');
    }, extracting ? { start_seconds: options.start_seconds, end_seconds: options.end_seconds } : { for_save: true });
    const capture = await service.wait(video_id);
    const result = await dispatch(service, extracting ? 'sample_frames' : 'save_video', { video_id, ...options });
    json({ capture, ...result });
    return;
  }
  throw new Error(help);
}

const service = new VideoService();
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, async () => { await service.closeAll(); process.exit(code); });
}
try {
  await main(process.argv.slice(2), service);
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
} finally {
  if (process.argv[2] !== 'mcp') await service.closeAll();
}
