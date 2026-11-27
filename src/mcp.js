import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { dispatch } from './service.js';

const id = z.string().describe('The video_id from open_video');
const maxWidth = z.number().int().min(32).max(4096).optional();
const frameOutputDir = z.string().min(1).optional().describe('User-selected local directory. A frames-* subdirectory holds the JPEGs and timeline. If omitted, uses the agent-watch folder in the system temporary directory.');
const inlineLimit = 16;

async function frameImages(frames, limit) {
  const count = Math.min(frames.length, limit);
  const images = [];
  let remaining = 2 * 1024 * 1024;
  for (let i = 0; i < count; i++) {
    const index = count === 1 ? 0 : Math.round(i * (frames.length - 1) / (count - 1));
    const data = await readFile(frames[index].path);
    if (data.length > remaining) continue;
    remaining -= data.length;
    images.push({
      type: 'text',
      text: 'Video timestamp ' + frames[index].time_seconds + ' s (slot ' + frames[index].slot + ')',
    }, { type: 'image', data: data.toString('base64'), mimeType: 'image/jpeg' });
  }
  return images;
}

export async function startMcp(service) {
  const server = new McpServer({ name: 'agent-watch', version: '0.1.0' });
  function register(name, description, inputSchema, defaultInline = 0) {
    server.registerTool(name, { description, inputSchema }, async args => {
      try {
        const result = await dispatch(service, name, args);
        const content = [{ type: 'text', text: JSON.stringify(result) }];
        if (result.frames) {
          content.push(...await frameImages(result.frames, Math.min(inlineLimit, args.inline_images ?? defaultInline)));
        }
        return { content, structuredContent: result };
      } catch (error) {
        return { content: [{ type: 'text', text: error.message }], isError: true };
      }
    });
  }

  register('open_video',
    'Collect media in memory in isolated headless Edge. Provide both start_seconds and end_seconds when the desired frame range is known. Capture stops as soon as that video range is validated. Omit both for a preview. Set for_save only if the user explicitly asks to save the full video. Poll video_status until ready or failed. Coverage failures retry once under the same video_id.',
    {
      url: z.string().url(),
      start_seconds: z.number().finite().min(0).optional(),
      end_seconds: z.number().finite().positive().optional(),
      for_save: z.boolean().optional(),
    });
  register('video_status', 'Inspect capture progress, frame_ranges, save_ready, and coverage failure details.', { video_id: id });
  register('video_overview', 'Read sparse timestamped images across the video so you can choose a narrower range.', {
    video_id: id,
    frame_count: z.number().int().min(1).max(30).optional(),
    max_width: maxWidth,
    output_dir: frameOutputDir,
    inline_images: z.number().int().min(0).max(inlineLimit).optional(),
  }, 8);
  register('sample_frames',
    'Export one actual decoded frame per sampling slot in [start_seconds, end_seconds). Missing slots are reported explicitly. This does not duplicate frames to match the requested FPS.',
    {
      video_id: id,
      start_seconds: z.number().finite().min(0),
      end_seconds: z.number().finite().positive(),
      fps: z.number().finite().positive(),
      max_width: maxWidth,
      output_dir: frameOutputDir,
      inline_images: z.number().int().min(0).max(inlineLimit).optional(),
    }, 6);
  register('save_video', 'Save the captured full video and its audio to a local file. Call only when explicitly requested. If video_status reports save_ready is false, open the same URL with for_save: true and wait for ready. Returns the absolute path.', {
    video_id: id,
    filename: z.string().min(1).optional().describe('File name. Include .mp4, .webm or .mkv to choose a container.'),
    output_dir: z.string().min(1).optional().describe('User-selected local directory. If omitted, uses the agent-watch folder in the system temporary directory.'),
  });
  register('close_video', 'Release the in-memory media and close this video session.', { video_id: id });

  let shutdown;
  const closeMedia = () => shutdown ??= service.closeAll();
  const onStdinEnd = () => {
    void closeMedia().then(() => server.close()).catch(error => {
      process.stderr.write('Could not close the MCP session: ' + error.message + '\n');
    });
  };
  process.stdin.once('end', onStdinEnd);
  server.server.onclose = () => {
    process.stdin.off('end', onStdinEnd);
    void closeMedia();
  };
  await server.connect(new StdioServerTransport());
  return server;
}
