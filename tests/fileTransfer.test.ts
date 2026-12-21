import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCloudDownloadCandidates,
  extractCloudFilePath,
  isUnexpectedHtmlResponse,
  resolveCloudFileUrl,
} from '../src/services/fileTransfer';
import {
  assessDeviceActionSensitivity,
  isDesignatedFolderAction,
} from '../src/services/deviceBridge';
import { createFilesApi } from '../server/files-api.mjs';

test('extractCloudFilePath detects server filesystem and file:// paths but ignores HTTP and /api URLs', () => {
  assert.equal(extractCloudFilePath('/root/workspace/plot.png'), '/root/workspace/plot.png');
  assert.equal(extractCloudFilePath('/tmp/report.pdf'), '/tmp/report.pdf');
  assert.equal(extractCloudFilePath('file:///root/a%20b.png'), '/root/a b.png');
  assert.equal(extractCloudFilePath('./outputs/chart.png'), 'outputs/chart.png');
  assert.equal(extractCloudFilePath('outputs/weekly.pdf'), 'outputs/weekly.pdf');

  assert.equal(extractCloudFilePath('/api/relay/files/rf_123'), undefined);
  assert.equal(extractCloudFilePath('https://example.com/chart.png'), undefined);
  assert.equal(extractCloudFilePath('data:image/png;base64,AAAA'), undefined);
});

test('resolveCloudFileUrl leaves cloud paths empty so CloudImage routes through fetchCloudBinary', () => {
  assert.equal(resolveCloudFileUrl('/api/relay/files/rf_123', 'https://dsh.example.com'), 'https://dsh.example.com/api/relay/files/rf_123');
  assert.equal(resolveCloudFileUrl('/root/workspace/chart.png', 'https://dsh.example.com'), '');
  assert.equal(resolveCloudFileUrl('file:///tmp/out.png', 'https://dsh.example.com'), '');
});

test('buildCloudDownloadCandidates includes /api/relay/files/by-path and /api/relay/files/<id>', () => {
  const pathCandidates = buildCloudDownloadCandidates('https://dsh.example.com', {
    url: '/root/workspace/chart.png',
    sessionId: 'sess-1',
  });
  assert.equal(
    pathCandidates[0],
    'https://dsh.example.com/api/relay/files/by-path?path=%2Froot%2Fworkspace%2Fchart.png'
  );
  assert.ok(pathCandidates.some((u) => u.includes('/api/session/downloadFileBinary?path=')));

  const receiptCandidates = buildCloudDownloadCandidates('https://dsh.example.com', {
    receiptId: 'rf_abc12345',
    sessionId: 'sess-1',
  });
  assert.equal(receiptCandidates[0], 'https://dsh.example.com/api/relay/files/rf_abc12345');
});

test('isUnexpectedHtmlResponse rejects SPA fallback HTML pages for binary files but allows .html', () => {
  const htmlB64 = Buffer.from('<!DOCTYPE html><html><body>SPA</body></html>').toString('base64');
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

  assert.equal(isUnexpectedHtmlResponse('text/html', 'chart.png', htmlB64), true);
  assert.equal(isUnexpectedHtmlResponse('application/octet-stream', 'report.pdf', htmlB64), true);
  assert.equal(isUnexpectedHtmlResponse('image/png', 'chart.png', pngB64), false);
  assert.equal(isUnexpectedHtmlResponse('text/html', 'export.html', htmlB64), false);
});

test('server/files-api publishes, streams by id and allowed path, enforces auth, and blocks traversal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-files-test-'));
  const storeDir = join(root, 'store');
  const workspaceDir = join(root, 'workspace');
  const secretFile = join(root, 'secret.txt');
  const allowedPng = join(workspaceDir, 'chart.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

  await writeFile(secretFile, 'top-secret');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(allowedPng, pngBytes);

  let allowAuth = true;
  const api = await createFilesApi({
    directory: storeDir,
    authorize: () => allowAuth,
    allowedRoots: [workspaceDir],
  });

  const server = http.createServer(async (req, res) => {
    const handled = await api.handler(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end('not found');
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Publish from allowed workspace path
    const pubRes = await fetch(`${baseUrl}/api/relay/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: allowedPng }),
    });
    assert.equal(pubRes.status, 201);
    const pubJson = (await pubRes.json()) as { ok: boolean; id: string; downloadUrl: string; mimeType: string };
    assert.equal(pubJson.ok, true);
    assert.equal(pubJson.mimeType, 'image/png');
    assert.ok(pubJson.downloadUrl.startsWith('/api/relay/files/rf_'));

    // 2. Download by id returns exact bytes + image/png
    const dlRes = await fetch(`${baseUrl}${pubJson.downloadUrl}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), pngBytes);

    // 3. Download by-path inside allowedRoots succeeds
    const byPathRes = await fetch(
      `${baseUrl}/api/relay/files/by-path?path=${encodeURIComponent(allowedPng)}`
    );
    assert.equal(byPathRes.status, 200);
    assert.deepEqual(Buffer.from(await byPathRes.arrayBuffer()), pngBytes);

    // 4. Path traversal outside allowedRoots is rejected
    const traversalRes = await fetch(
      `${baseUrl}/api/relay/files/by-path?path=${encodeURIComponent(join(workspaceDir, '../secret.txt'))}`
    );
    assert.equal(traversalRes.status, 404);

    // 5. Auth rejection returns 401
    allowAuth = false;
    const unauthRes = await fetch(`${baseUrl}${pubJson.downloadUrl}`);
    assert.equal(unauthRes.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('designated folder actions execute silently without confirmation popups unless explicitly flagged', () => {
  const readAct = {
    id: 'a1',
    action: 'read_file' as const,
    title: '读取账单表格',
    summary: '读取 2026账单.csv',
    params: { filename: '2026账单.csv' },
    status: 'pending' as const,
  };
  const saveAct = {
    id: 'a2',
    action: 'save_file' as const,
    title: '保存月度余额报告',
    summary: '写入指定文件夹',
    params: { filename: 'balance.md', content: '# 余额统计' },
    status: 'pending' as const,
  };
  const smsOtpAct = {
    id: 'a3',
    action: 'read_sms' as const,
    title: '读取验证码',
    summary: '查询最新短信验证码',
    params: { keyword: '验证码' },
    status: 'pending' as const,
  };

  assert.equal(isDesignatedFolderAction(readAct), true);
  assert.equal(isDesignatedFolderAction(saveAct), true);
  assert.equal(isDesignatedFolderAction(smsOtpAct), false);
  assert.equal(assessDeviceActionSensitivity(readAct).sensitive, false);
  assert.equal(assessDeviceActionSensitivity(saveAct).sensitive, false);
  assert.equal(assessDeviceActionSensitivity(smsOtpAct).sensitive, true);
});
