import { copyFile, mkdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

const FILE_ID_PATTERN = /^[a-zA-Z0-9_-]{8,80}$/;

function guessMime(name, fallback = 'application/octet-stream') {
  const ext = extname(name || '').toLowerCase();
  return EXT_TO_MIME[ext] || fallback;
}

function sanitizeFilename(raw, fallback = 'file.bin') {
  const leaf = basename(String(raw || '').replace(/\\/g, '/')).replace(/[\r\n\0"/\\<>:|?*]/g, '_').trim();
  return leaf && leaf !== '.' && leaf !== '..' ? leaf.slice(0, 180) : fallback;
}

function contentDisposition(filename, mimeType) {
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '') || 'file';
  const encoded = encodeURIComponent(filename);
  const inline = mimeType.startsWith('image/') || mimeType === 'application/pdf';
  return `${inline ? 'inline' : 'attachment'}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

async function readRequestBody(request, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error('payload_too_large');
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Outbound cloud-to-phone file & image delivery API.
 * Mount behind the host's existing gateway authentication before SPA fallback routes.
 *
 * Routes:
 * - POST /api/relay/files           Publish a file from disk ({ path }), JSON base64, or raw binary (?name=...)
 * - GET  /api/relay/files/by-path   Stream a file under allowedRoots (?path=/root/workspace/plot.png)
 * - GET  /api/relay/files/:id       Stream a published file by id with Content-Type & Content-Disposition
 *
 * @param {object} options
 * @param {string} options.directory
 * @param {(request: import('node:http').IncomingMessage) => boolean | Promise<boolean>} options.authorize
 * @param {string[]} [options.allowedRoots]
 * @param {number} [options.maxBytes]
 * @param {number} [options.ttlMs]
 */
export async function createFilesApi({
  directory,
  authorize,
  allowedRoots = [],
  maxBytes = 24 * 1024 * 1024,
  ttlMs = 7 * 24 * 3600_000,
}) {
  if (!directory || typeof authorize !== 'function') {
    throw new Error('directory and authorize are required');
  }
  const storageDir = resolve(directory);
  await mkdir(storageDir, { recursive: true });

  const resolvedRoots = [];
  for (const root of allowedRoots) {
    try {
      resolvedRoots.push(await realpath(resolve(root)));
    } catch {
      resolvedRoots.push(resolve(root));
    }
  }

  async function resolveAllowedPath(rawPath) {
    if (!rawPath || typeof rawPath !== 'string') return null;
    if (resolvedRoots.length === 0) return null;
    const trimmed = rawPath.trim();
    const candidates = trimmed.startsWith('/')
      ? [resolve(trimmed)]
      : resolvedRoots.map((root) => resolve(root, trimmed));

    for (const candidate of candidates) {
      let canonical;
      try {
        canonical = await realpath(candidate);
      } catch {
        continue;
      }
      const allowed = resolvedRoots.some(
        (root) => canonical === root || canonical.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
      );
      if (!allowed) continue;
      const info = await stat(canonical);
      if (!info.isFile()) continue;
      if (info.size > maxBytes) {
        const err = new Error('file_too_large');
        err.status = 413;
        throw err;
      }
      return { canonical, size: info.size };
    }
    return null;
  }

  async function writeMeta(id, meta) {
    await writeFile(join(storageDir, `${id}.meta.json`), JSON.stringify(meta), { mode: 0o600 });
  }

  async function readMeta(id) {
    if (!FILE_ID_PATTERN.test(id)) return null;
    try {
      const meta = JSON.parse(await readFile(join(storageDir, `${id}.meta.json`), 'utf8'));
      if (meta.expiresAt && Date.now() > meta.expiresAt) {
        await unlink(join(storageDir, `${id}.meta.json`)).catch(() => undefined);
        await unlink(join(storageDir, `${id}.bin`)).catch(() => undefined);
        return null;
      }
      return meta;
    } catch {
      return null;
    }
  }

  async function publishBuffer(buffer, { name, mimeType } = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error('empty file');
    }
    if (buffer.length > maxBytes) {
      const err = new Error('file_too_large');
      err.status = 413;
      throw err;
    }
    const id = `rf_${randomUUID().replace(/-/g, '')}`;
    const safeName = sanitizeFilename(name, `${id}.bin`);
    const resolvedMime = (mimeType && String(mimeType).split(';')[0].trim()) || guessMime(safeName);
    await writeFile(join(storageDir, `${id}.bin`), buffer, { mode: 0o600 });
    const meta = {
      id,
      name: safeName,
      mimeType: resolvedMime,
      size: buffer.length,
      createdAt: Date.now(),
      expiresAt: ttlMs > 0 ? Date.now() + ttlMs : 0,
    };
    await writeMeta(id, meta);
    return {
      ok: true,
      ...meta,
      downloadUrl: `/api/relay/files/${id}`,
    };
  }

  /**
   * Programmatic helper for cloud agents/tools to publish a generated file or image
   * and get a stable `/api/relay/files/<id>` downloadUrl for Markdown or `relay-card`.
   */
  async function publishFile(filePath, opts = {}) {
    const canonical = await realpath(resolve(String(filePath || '')));
    if (resolvedRoots.length > 0) {
      const allowed = resolvedRoots.some(
        (root) => canonical === root || canonical.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
      );
      if (!allowed) throw new Error('path_outside_allowed_roots');
    }
    const info = await stat(canonical);
    if (!info.isFile()) throw new Error('not_a_file');
    if (info.size > maxBytes) {
      const err = new Error('file_too_large');
      err.status = 413;
      throw err;
    }
    const id = `rf_${randomUUID().replace(/-/g, '')}`;
    const safeName = sanitizeFilename(opts.name || basename(canonical), `${id}.bin`);
    const resolvedMime = (opts.mimeType && String(opts.mimeType).split(';')[0].trim()) || guessMime(safeName);
    await copyFile(canonical, join(storageDir, `${id}.bin`));
    const meta = {
      id,
      name: safeName,
      mimeType: resolvedMime,
      size: info.size,
      createdAt: Date.now(),
      expiresAt: ttlMs > 0 ? Date.now() + ttlMs : 0,
    };
    await writeMeta(id, meta);
    return {
      ok: true,
      ...meta,
      downloadUrl: `/api/relay/files/${id}`,
    };
  }

  const sendJson = (response, status, body) => {
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(JSON.stringify(body));
  };

  async function handler(request, response) {
    const parsedUrl = new URL(request.url, 'http://localhost');
    const pathname = parsedUrl.pathname;
    if (pathname !== '/api/relay/files' && !pathname.startsWith('/api/relay/files/')) {
      return false;
    }

    try {
      const authorized = await authorize(request);
      if (!authorized) {
        sendJson(response, 401, { ok: false, error: 'unauthorized' });
        return true;
      }

      if (request.method === 'POST' && pathname === '/api/relay/files') {
        const ct = String(request.headers['content-type'] || '').toLowerCase();
        if (ct.includes('application/json')) {
          const raw = await readRequestBody(request, Math.ceil(maxBytes * 1.4));
          const body = JSON.parse(raw.toString('utf8'));
          if (typeof body.path === 'string' && body.path.trim()) {
            const matched = await resolveAllowedPath(body.path);
            if (!matched) {
              sendJson(response, 404, { ok: false, error: 'file_not_found_or_disallowed' });
              return true;
            }
            const published = await publishFile(matched.canonical, {
              name: body.name,
              mimeType: body.mimeType,
            });
            sendJson(response, 201, published);
            return true;
          }
          if (typeof body.base64 === 'string' && body.base64.trim()) {
            const rawB64 = body.base64.includes(',') ? body.base64.split(',')[1] : body.base64;
            const buf = Buffer.from(rawB64.replace(/\s+/g, ''), 'base64');
            const published = await publishBuffer(buf, {
              name: body.name,
              mimeType: body.mimeType,
            });
            sendJson(response, 201, published);
            return true;
          }
          sendJson(response, 400, { ok: false, error: 'missing_path_or_base64' });
          return true;
        }

        const rawBuf = await readRequestBody(request, maxBytes);
        const published = await publishBuffer(rawBuf, {
          name: parsedUrl.searchParams.get('name') || 'file.bin',
          mimeType: ct && !ct.includes('octet-stream') ? ct.split(';')[0].trim() : undefined,
        });
        sendJson(response, 201, published);
        return true;
      }

      if (request.method === 'GET' && pathname === '/api/relay/files/by-path') {
        const targetPath = parsedUrl.searchParams.get('path') || '';
        const matched = await resolveAllowedPath(targetPath);
        if (!matched) {
          sendJson(response, 404, { ok: false, error: 'file_not_found_or_disallowed' });
          return true;
        }
        const safeName = sanitizeFilename(basename(matched.canonical));
        const mime = guessMime(safeName);
        const bytes = await readFile(matched.canonical);
        response.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': String(bytes.length),
          'Content-Disposition': contentDisposition(safeName, mime),
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(bytes);
        return true;
      }

      if (request.method === 'GET' && pathname.startsWith('/api/relay/files/')) {
        const id = decodeURIComponent(pathname.slice('/api/relay/files/'.length));
        const meta = await readMeta(id);
        if (!meta) {
          sendJson(response, 404, { ok: false, error: 'not_found' });
          return true;
        }
        const bytes = await readFile(join(storageDir, `${meta.id}.bin`));
        response.writeHead(200, {
          'Content-Type': meta.mimeType || 'application/octet-stream',
          'Content-Length': String(bytes.length),
          'Content-Disposition': contentDisposition(meta.name, meta.mimeType || 'application/octet-stream'),
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(bytes);
        return true;
      }

      sendJson(response, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    } catch (err) {
      const status = err && typeof err.status === 'number' ? err.status : 500;
      sendJson(response, status, {
        ok: false,
        error: err instanceof Error ? err.message : 'files_api_error',
      });
      return true;
    }
  }

  return { handler, publishFile, publishBuffer };
}
