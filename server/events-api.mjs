import { mkdir, readdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

const EVENT_ID_RE = /^evt_[a-f0-9]{16,64}$/;
const DEVICE_ID_RE = /^[a-zA-Z0-9._:-]{1,80}$/;
const ALLOWED_SOURCES = new Set(['android', 'desktop', 'web', 'external']);
const ALLOWED_TYPES = new Set(['notification', 'location', 'health', 'heartbeat', 'system']);

function boundedString(value, maxLen, required = false) {
  if (typeof value !== 'string') {
    if (required) throw new Error('invalid string field');
    return '';
  }
  const trimmed = value.trim();
  if (required && !trimmed) throw new Error('missing required string field');
  if (trimmed.length > maxLen) throw new Error('string field exceeds limit');
  return trimmed;
}

function validTimestamp(value, now, required = true) {
  if (value === undefined || value === null) {
    if (required) throw new Error('missing timestamp');
    return 0;
  }
  if (!Number.isSafeInteger(value) || value <= 0 || value > now + 86_400_000) {
    throw new Error('invalid timestamp');
  }
  return value;
}

function sanitizePayload(eventType, rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    throw new Error('invalid payload');
  }
  if (eventType === 'notification') {
    const packageName = boundedString(rawPayload.package_name, 160, true);
    const app = boundedString(rawPayload.app, 80, true);
    const title = boundedString(rawPayload.title, 240, false);
    const content = boundedString(rawPayload.content, 1000, false);
    if (!title && !content) throw new Error('notification payload empty');
    const out = { package_name: packageName, app, title, content };
    const subText = boundedString(rawPayload.sub_text, 200, false);
    const category = boundedString(rawPayload.category, 64, false);
    if (subText) out.sub_text = subText;
    if (category) out.category = category;
    return out;
  }
  // Other P2 event types (location / health / heartbeat / system): admit only bounded flat primitives
  const entries = Object.entries(rawPayload);
  if (entries.length > 24) throw new Error('payload too many keys');
  const out = {};
  for (const [key, val] of entries) {
    if (!/^[a-zA-Z0-9_]{1,40}$/.test(key)) continue;
    if (typeof val === 'string') out[key] = boundedString(val, 400, false);
    else if (typeof val === 'number' && Number.isFinite(val)) out[key] = val;
    else if (typeof val === 'boolean') out[key] = val;
  }
  return out;
}

/**
 * Validates and normalizes a single unified P2 perception event.
 * Strips unrecognized fields and enforces bounded strings & integer timestamps.
 */
export function validatePerceptionEvent(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid perception event');
  }
  const eventId = boundedString(raw.event_id, 68, true);
  if (!EVENT_ID_RE.test(eventId)) throw new Error('invalid event_id');

  const source = boundedString(raw.source, 32, true);
  if (!ALLOWED_SOURCES.has(source)) throw new Error('invalid source');

  const deviceId = boundedString(raw.device_id, 80, true);
  if (!DEVICE_ID_RE.test(deviceId)) throw new Error('invalid device_id');

  const eventType = boundedString(raw.event_type, 32, true);
  if (!ALLOWED_TYPES.has(eventType)) throw new Error('invalid event_type');

  const occurredAt = validTimestamp(raw.occurred_at, now, true);
  const capturedAt = validTimestamp(raw.captured_at ?? occurredAt, now, true);
  const enqueuedAt = validTimestamp(raw.enqueued_at ?? capturedAt, now, true);

  let timestamp = typeof raw.timestamp === 'string' && raw.timestamp.trim()
    ? raw.timestamp.trim()
    : new Date(occurredAt).toISOString();
  if (timestamp.length > 40 || Number.isNaN(Date.parse(timestamp))) {
    throw new Error('invalid iso timestamp');
  }

  const payload = sanitizePayload(eventType, raw.payload);
  return {
    event_id: eventId,
    source,
    device_id: deviceId,
    event_type: eventType,
    timestamp,
    occurred_at: occurredAt,
    captured_at: capturedAt,
    enqueued_at: enqueuedAt,
    payload,
  };
}

function canonicalEventFingerprint(event) {
  return JSON.stringify({
    event_id: event.event_id,
    source: event.source,
    device_id: event.device_id,
    event_type: event.event_type,
    occurred_at: event.occurred_at,
    payload: event.payload,
  });
}

function percentile(sorted, ratio) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[idx];
}

/**
 * Mountable P2 Cloud Event Center API (zero external dependencies, Node 22+).
 * Must be mounted behind the host gateway's real authentication (`authorize`).
 *
 * Routes:
 * - POST /api/events/ingest   (single or batch up to 50 events, idempotent with receipts)
 * - GET  /api/events/recent   (recent persisted events for P3 cognition & inspection)
 * - GET  /api/events/stats    (P2 reliability latency metrics across the 4 timestamps)
 *
 * @param {object} options
 * @param {string} options.directory
 * @param {(request: any) => boolean | Promise<boolean>} options.authorize
 * @param {number} [options.maxRetained]
 * @param {((record: any) => any)} [options.onEventAccepted]
 */
export async function createEventsApi({
  directory,
  authorize,
  maxRetained = 10000,
  onEventAccepted = undefined,
}) {
  if (!directory || typeof authorize !== 'function') {
    throw new Error('directory and authorize are required');
  }
  const notifyAccepted = typeof onEventAccepted === 'function' ? onEventAccepted : null;
  const baseDir = resolve(directory);
  await mkdir(baseDir, { recursive: true });

  const records = new Map();
  let mutation = Promise.resolve();

  function safeRecordPath(eventId) {
    if (!EVENT_ID_RE.test(eventId)) throw new Error('unsafe event_id');
    const target = resolve(join(baseDir, `${eventId}.json`));
    if (!target.startsWith(baseDir + sep)) throw new Error('path escapes base directory');
    return target;
  }

  async function persist(record) {
    const filePath = safeRecordPath(record.event.event_id);
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
    await rename(temporary, filePath);
  }

  async function pruneIfNeeded() {
    if (records.size <= maxRetained) return;
    const ordered = [...records.values()].sort((a, b) => a.received_at - b.received_at);
    const excess = records.size - maxRetained;
    for (let i = 0; i < excess; i++) {
      const victim = ordered[i];
      records.delete(victim.event.event_id);
      try {
        await unlink(safeRecordPath(victim.event.event_id));
      } catch {
        // ignore missing files during prune
      }
    }
  }

  for (const name of await readdir(baseDir)) {
    if (!/^evt_[a-f0-9]{16,64}\.json$/.test(name)) continue;
    try {
      const parsed = JSON.parse(await readFile(join(baseDir, name), 'utf8'));
      const validated = validatePerceptionEvent(parsed.event, Date.now() + 86_400_000);
      const receivedAt = Number.isSafeInteger(parsed.received_at) ? parsed.received_at : validated.enqueued_at;
      records.set(validated.event_id, {
        event: validated,
        fingerprint: canonicalEventFingerprint(validated),
        received_at: receivedAt,
        capture_delay_ms: Math.max(0, validated.captured_at - validated.occurred_at),
        upload_delay_ms: Math.max(0, receivedAt - validated.enqueued_at),
        end_to_end_delay_ms: Math.max(0, receivedAt - validated.occurred_at),
      });
    } catch {
      // Ignore corrupt or partially written temp files
    }
  }

  const serialize = operation => {
    const next = mutation.then(operation);
    mutation = next.catch(() => undefined);
    return next;
  };

  const reply = (response, code, body) => {
    response.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(JSON.stringify(body));
  };

  async function handler(request, response) {
    const url = new URL(request.url, 'http://localhost');
    const path = url.pathname;
    if (!['/api/events/ingest', '/api/events/recent', '/api/events/stats'].includes(path)) {
      return false;
    }

    try {
      if (!(await authorize(request))) {
        reply(response, 403, { ok: false, error: 'forbidden' });
        return true;
      }

      if (path === '/api/events/recent' && request.method === 'GET') {
        const limitRaw = Number(url.searchParams.get('limit') || 50);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
        const typeFilter = url.searchParams.get('event_type') || '';
        const sinceRaw = Number(url.searchParams.get('since') || 0);
        const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;

        const items = [...records.values()]
          .filter(rec => (!typeFilter || rec.event.event_type === typeFilter) && rec.received_at >= since)
          .sort((a, b) => b.event.occurred_at - a.event.occurred_at || b.received_at - a.received_at)
          .slice(0, limit)
          .map(rec => ({
            ...rec.event,
            received_at: rec.received_at,
            capture_delay_ms: rec.capture_delay_ms,
            upload_delay_ms: rec.upload_delay_ms,
            end_to_end_delay_ms: rec.end_to_end_delay_ms,
          }));

        reply(response, 200, { ok: true, count: items.length, totalCount: records.size, items });
        return true;
      }

      if (path === '/api/events/stats' && request.method === 'GET') {
        const all = [...records.values()];
        const byType = {};
        const e2eDelays = [];
        const uploadDelays = [];
        let lastReceivedAt = 0;

        for (const rec of all) {
          byType[rec.event.event_type] = (byType[rec.event.event_type] || 0) + 1;
          if (rec.received_at > lastReceivedAt) lastReceivedAt = rec.received_at;
          e2eDelays.push(rec.end_to_end_delay_ms);
          uploadDelays.push(rec.upload_delay_ms);
        }
        e2eDelays.sort((a, b) => a - b);
        uploadDelays.sort((a, b) => a - b);

        reply(response, 200, {
          ok: true,
          totalCount: all.length,
          lastReceivedAt,
          byType,
          latencyMs: {
            sampleCount: all.length,
            p50EndToEnd: percentile(e2eDelays, 0.5),
            p95EndToEnd: percentile(e2eDelays, 0.95),
            maxEndToEnd: e2eDelays.length ? e2eDelays[e2eDelays.length - 1] : 0,
            p50Upload: percentile(uploadDelays, 0.5),
            p95Upload: percentile(uploadDelays, 0.95),
          },
        });
        return true;
      }

      if (path === '/api/events/ingest' && request.method === 'POST') {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of request) {
          bytes += chunk.length;
          if (bytes > 262_144) {
            reply(response, 413, { ok: false, error: 'body too large' });
            return true;
          }
          chunks.push(chunk);
        }

        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          reply(response, 400, { ok: false, error: 'invalid json' });
          return true;
        }

        if (body?.schemaVersion !== 1) {
          reply(response, 400, { ok: false, error: 'unsupported schemaVersion' });
          return true;
        }

        const rawList = Array.isArray(body.events)
          ? body.events
          : body.event
            ? [body.event]
            : null;
        if (!rawList || rawList.length === 0 || rawList.length > 50) {
          reply(response, 400, { ok: false, error: 'events batch must contain 1-50 items' });
          return true;
        }

        const outcomes = await serialize(async () => {
          const results = [];
          const now = Date.now();
          let acceptedCount = 0;
          let duplicateCount = 0;
          let rejectedCount = 0;
          let conflictCount = 0;

          for (const rawItem of rawList) {
            const rawId = typeof rawItem?.event_id === 'string' ? rawItem.event_id : '';
            let event;
            try {
              event = validatePerceptionEvent(rawItem, now);
            } catch (err) {
              rejectedCount += 1;
              results.push({
                event_id: rawId,
                accepted: false,
                rejected: true,
                error: err instanceof Error ? err.message : 'invalid event',
              });
              continue;
            }

            const fingerprint = canonicalEventFingerprint(event);
            const existing = records.get(event.event_id);
            if (existing) {
              if (existing.fingerprint !== fingerprint) {
                rejectedCount += 1;
                conflictCount += 1;
                results.push({
                  event_id: event.event_id,
                  accepted: false,
                  rejected: true,
                  conflict: true,
                  error: 'event identity conflict',
                });
                continue;
              }
              duplicateCount += 1;
              results.push({
                event_id: event.event_id,
                accepted: true,
                duplicate: true,
                receipt_id: event.event_id,
                received_at: existing.received_at,
                status: 'duplicate',
              });
              continue;
            }

            const receivedAt = Date.now();
            const record = {
              event,
              fingerprint,
              received_at: receivedAt,
              capture_delay_ms: Math.max(0, event.captured_at - event.occurred_at),
              upload_delay_ms: Math.max(0, receivedAt - event.enqueued_at),
              end_to_end_delay_ms: Math.max(0, receivedAt - event.occurred_at),
            };
            await persist(record);
            records.set(event.event_id, record);
            acceptedCount += 1;
            results.push({
              event_id: event.event_id,
              accepted: true,
              duplicate: false,
              receipt_id: event.event_id,
              received_at: receivedAt,
              status: 'accepted',
            });
            if (notifyAccepted) {
              try {
                await notifyAccepted(record);
              } catch {
                // Isolate downstream consumers (e.g. P3 cognition) so P2 persistence & ack never fail.
              }
            }
          }

          await pruneIfNeeded();
          return { results, acceptedCount, duplicateCount, rejectedCount, conflictCount };
        });

        let code = 202;
        if (outcomes.acceptedCount === 0 && outcomes.duplicateCount > 0 && outcomes.rejectedCount === 0) {
          code = 200;
        } else if (outcomes.acceptedCount === 0 && outcomes.duplicateCount === 0) {
          code = outcomes.conflictCount > 0 && outcomes.conflictCount === outcomes.rejectedCount ? 409 : 400;
        }

        reply(response, code, {
          ok: code === 200 || code === 202,
          acceptedCount: outcomes.acceptedCount,
          duplicateCount: outcomes.duplicateCount,
          rejectedCount: outcomes.rejectedCount,
          results: outcomes.results,
        });
        return true;
      }

      reply(response, 405, { ok: false, error: 'method not allowed' });
      return true;
    } catch {
      if (!response.headersSent) {
        reply(response, 500, { ok: false, error: 'events service unavailable' });
      } else {
        response.end();
      }
      return true;
    }
  }

  return {
    handler,
    async close() {
      await mutation;
    },
  };
}
