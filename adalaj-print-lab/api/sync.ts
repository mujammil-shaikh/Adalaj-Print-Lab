/**
 * Vercel Serverless API for Real-Time Cloud Server Sync (Turso / libSQL)
 * Provides zero-config cross-browser, cross-device live persistence.
 */

const DEFAULT_WORKSPACE_ID = 'adalaj_main';

interface TursoArg {
  type: 'text' | 'integer';
  value: string;
}

interface TursoPipelineRequest {
  type: 'execute' | 'close';
  stmt?: {
    sql: string;
    args?: TursoArg[];
  };
}

function getTursoConfig() {
  const rawUrl = process.env.TURSO_DATABASE_URL || '';
  const authToken = process.env.TURSO_AUTH_TOKEN || '';
  if (!rawUrl || !authToken) {
    return null;
  }
  const httpUrl = rawUrl
    .replace(/^libsql:\/\//i, 'https://')
    .replace(/\/+$/, '') + '/v2/pipeline';
  return { httpUrl, authToken };
}

async function tursoPipeline(requests: TursoPipelineRequest[]) {
  const cfg = getTursoConfig();
  if (!cfg) {
    throw new Error('Server sync database credentials (TURSO_DATABASE_URL / TURSO_AUTH_TOKEN) are not configured.');
  }

  const response = await fetch(cfg.httpUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [...requests, { type: 'close' }],
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Turso HTTP ${response.status}: ${errText || response.statusText}`);
  }

  const data = await response.json() as {
    results?: Array<{
      type: 'ok' | 'error';
      response?: {
        type: string;
        result?: {
          cols: Array<{ name: string }>;
          rows: Array<Array<{ type: string; value: string | null }>>;
        };
      };
      error?: { message: string };
    }>;
  };

  const results = data.results || [];
  for (const r of results) {
    if (r.type === 'error') {
      throw new Error(r.error?.message || 'Turso SQL execution failed');
    }
  }
  return results;
}

async function ensureSchema() {
  await tursoPipeline([
    {
      type: 'execute',
      stmt: {
        sql: `CREATE TABLE IF NOT EXISTS workspace_sync_state (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL,
          client_id TEXT DEFAULT ''
        )`,
      },
    },
  ]);
}

function parseBody(req: any): Promise<any> {
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      return Promise.resolve(JSON.parse(req.body));
    } catch {
      return Promise.resolve({});
    }
  }
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk: any) => {
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res: any, statusCode: number, body: unknown) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    res.status(statusCode).json(body);
  } else {
    res.statusCode = statusCode;
    res.end(JSON.stringify(body));
  }
}

export async function handleSyncRequest(req: any, res: any) {
  if (req.method === 'OPTIONS') {
    sendJson(res, 200, { ok: true });
    return;
  }

  try {
    await ensureSchema();

    const urlObj = new URL(req.url || '/api/sync', 'http://localhost');
    const workspace =
      (req.query?.workspace as string) ||
      urlObj.searchParams.get('workspace') ||
      DEFAULT_WORKSPACE_ID;

    if (req.method === 'GET') {
      const metaOnly =
        req.query?.metaOnly === '1' || urlObj.searchParams.get('metaOnly') === '1';

      const sql = metaOnly
        ? 'SELECT revision, updated_at, client_id FROM workspace_sync_state WHERE id = ? LIMIT 1'
        : 'SELECT payload, revision, updated_at, client_id FROM workspace_sync_state WHERE id = ? LIMIT 1';

      const results = await tursoPipeline([
        {
          type: 'execute',
          stmt: {
            sql,
            args: [{ type: 'text', value: workspace }],
          },
        },
      ]);

      const rows = results[0]?.response?.result?.rows || [];
      if (rows.length === 0) {
        sendJson(res, 200, {
          ok: true,
          workspace,
          hasData: false,
          revision: 0,
          updatedAt: null,
          clientId: null,
          snapshot: null,
        });
        return;
      }

      const row = rows[0];
      if (metaOnly) {
        const revision = Number(row[0]?.value || 0);
        const updatedAt = row[1]?.value || null;
        const clientId = row[2]?.value || null;
        sendJson(res, 200, {
          ok: true,
          workspace,
          hasData: true,
          revision,
          updatedAt,
          clientId,
        });
        return;
      }

      const payloadRaw = row[0]?.value || '{}';
      const revision = Number(row[1]?.value || 0);
      const updatedAt = row[2]?.value || null;
      const clientId = row[3]?.value || null;
      const snapshot = JSON.parse(payloadRaw);

      sendJson(res, 200, {
        ok: true,
        workspace,
        hasData: true,
        revision,
        updatedAt,
        clientId,
        snapshot,
      });
      return;
    }

    if (req.method === 'POST') {
      const body = await parseBody(req);
      const targetWorkspace = body?.workspace || workspace || DEFAULT_WORKSPACE_ID;
      const clientId = String(body?.clientId || '');
      const snapshot = body?.snapshot;

      if (!snapshot || !snapshot.tables) {
        sendJson(res, 400, {
          ok: false,
          error: 'Invalid snapshot payload. Expected { snapshot: { tables: ... } }.',
        });
        return;
      }

      const nowIso = new Date().toISOString();
      const snapshotToStore = {
        ...snapshot,
        timestamp: snapshot.timestamp || nowIso,
      };
      const serialized = JSON.stringify(snapshotToStore);

      const results = await tursoPipeline([
        {
          type: 'execute',
          stmt: {
            sql: `INSERT INTO workspace_sync_state (id, payload, revision, updated_at, client_id)
                  VALUES (?, ?, 1, ?, ?)
                  ON CONFLICT(id) DO UPDATE SET
                    payload = excluded.payload,
                    revision = workspace_sync_state.revision + 1,
                    updated_at = excluded.updated_at,
                    client_id = excluded.client_id
                  RETURNING revision, updated_at`,
            args: [
              { type: 'text', value: targetWorkspace },
              { type: 'text', value: serialized },
              { type: 'text', value: nowIso },
              { type: 'text', value: clientId },
            ],
          },
        },
      ]);

      const rows = results[0]?.response?.result?.rows || [];
      const newRevision = Number(rows[0]?.[0]?.value || 1);
      const updatedAt = rows[0]?.[1]?.value || nowIso;

      sendJson(res, 200, {
        ok: true,
        workspace: targetWorkspace,
        revision: newRevision,
        updatedAt,
        clientId,
      });
      return;
    }

    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  } catch (err: any) {
    console.error('[API /api/sync] Error:', err);
    sendJson(res, 500, {
      ok: false,
      error: err?.message || 'Internal server sync error',
    });
  }
}

export default handleSyncRequest;
