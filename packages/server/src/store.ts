import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ActiveRun,
  Effort,
  EventPayload,
  PermissionMode,
  Session,
  SessionEvent,
} from '@t3-claude-tunnel/protocol';

export class Store {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        auto_title INTEGER NOT NULL DEFAULT 0,
        project_path TEXT NOT NULL,
        device_id TEXT,
        device_name TEXT,
        permission_mode TEXT NOT NULL DEFAULT 'auto',
        model TEXT,
        effort TEXT,
        native_session_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        run_id TEXT,
        created_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (session_id, sequence),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS turn_stats (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_creation_tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
    `);
  }

  close() {
    this.db.close();
  }

  private rowToSession(row: Record<string, unknown>, activeRun: ActiveRun | null = null): Session {
    return {
      id: String(row.id),
      title: String(row.title),
      projectPath: String(row.project_path),
      ...(row.device_id
        ? {
            device: {
              id: String(row.device_id),
              ...(row.device_name ? { name: String(row.device_name) } : {}),
            },
          }
        : {}),
      permissionMode: (row.permission_mode as PermissionMode) || 'auto',
      model: (row.model as string | null) ?? null,
      effort: (row.effort as Effort) ?? null,
      activeRun,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createSession(input: {
    title: string;
    autoTitle?: boolean;
    projectPath: string;
    deviceId?: string;
    deviceName?: string;
  }): Session {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, auto_title, project_path, device_id, device_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.autoTitle ? 1 : 0,
        input.projectPath,
        input.deviceId ?? null,
        input.deviceName ?? null,
        now,
        now,
      );
    return this.getSession(id)!;
  }

  getSession(id: string, activeRun: ActiveRun | null = null): Session | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToSession(row, activeRun) : undefined;
  }

  listSessions(activeRuns?: Map<string, ActiveRun>): Session[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions ORDER BY updated_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((row) => this.rowToSession(row, activeRuns?.get(String(row.id)) ?? null));
  }

  updateSession(
    id: string,
    patch: {
      title?: string;
      permissionMode?: PermissionMode;
      model?: string | null;
      effort?: Effort;
      nativeSessionId?: string | null;
    },
    activeRun: ActiveRun | null = null,
  ): Session | undefined {
    const existing = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE sessions
         SET title = ?, permission_mode = ?, model = ?, effort = ?, native_session_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? String(existing.title),
        patch.permissionMode ?? String(existing.permission_mode),
        'model' in patch ? (patch.model ?? null) : ((existing.model as string | null) ?? null),
        'effort' in patch ? (patch.effort ?? null) : ((existing.effort as string | null) ?? null),
        'nativeSessionId' in patch
          ? (patch.nativeSessionId ?? null)
          : ((existing.native_session_id as string | null) ?? null),
        now,
        id,
      );
    return this.getSession(id, activeRun);
  }

  getNativeSessionId(id: string): string | undefined {
    const row = this.db.prepare('SELECT native_session_id FROM sessions WHERE id = ?').get(id) as
      | { native_session_id?: string | null }
      | undefined;
    return row?.native_session_id || undefined;
  }

  deleteSession(id: string): boolean {
    const res = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // Removes stale auto-titled probe sessions (e.g. periodic editor health checks) that never
  // received a user message and are older than maxAgeMs, keeping `ready` frames lean over time.
  pruneEmptyProbeSessions(
    maxAgeMs = 24 * 60 * 60 * 1000,
    excludeIds?: ReadonlySet<string>,
  ): number {
    const cutoff = new Date(Date.now() - Math.max(0, maxAgeMs)).toISOString();
    const candidates = this.db
      .prepare(
        `SELECT s.id
         FROM sessions s
         WHERE s.auto_title = 1
           AND s.updated_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM events e
             WHERE e.session_id = s.id
               AND json_extract(e.payload, '$.type') = 'message.user'
           )`,
      )
      .all(cutoff) as { id: string }[];
    let removed = 0;
    const del = this.db.prepare('DELETE FROM sessions WHERE id = ?');
    for (const row of candidates) {
      if (excludeIds?.has(row.id)) continue;
      removed += Number(del.run(row.id).changes);
    }
    return removed;
  }

  lastSequence(sessionId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(sequence), 0) AS seq FROM events WHERE session_id = ?')
      .get(sessionId) as { seq: number };
    return Number(row?.seq ?? 0);
  }

  appendEvent(sessionId: string, payload: EventPayload, runId?: string): SessionEvent {
    const sequence = this.lastSequence(sessionId) + 1;
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO events (session_id, sequence, run_id, created_at, payload)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sessionId, sequence, runId ?? null, createdAt, JSON.stringify(payload));
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(createdAt, sessionId);
    return {
      sessionId,
      ...(runId ? { runId } : {}),
      sequence,
      createdAt,
      payload,
    };
  }

  snapshot(
    sessionId: string,
    afterSequence = 0,
    activeRun: ActiveRun | null = null,
    limit = 400,
  ): { session: Session; events: SessionEvent[]; lastSequence: number } {
    const session = this.getSession(sessionId, activeRun);
    if (!session) throw Object.assign(new Error('Session not found'), { code: 'not_found' });
    const last = this.lastSequence(sessionId);
    if (afterSequence > last) {
      throw Object.assign(new Error('Invalid event cursor'), { code: 'invalid_cursor' });
    }
    const rows =
      afterSequence > 0
        ? (this.db
            .prepare(
              `SELECT session_id, sequence, run_id, created_at, payload
               FROM events
               WHERE session_id = ? AND sequence > ?
               ORDER BY sequence ASC
               LIMIT ?`,
            )
            .all(sessionId, afterSequence, limit) as Record<string, unknown>[])
        : (this.db
            .prepare(
              `SELECT session_id, sequence, run_id, created_at, payload
               FROM (
                 SELECT session_id, sequence, run_id, created_at, payload
                 FROM events
                 WHERE session_id = ?
                 ORDER BY sequence DESC
                 LIMIT ?
               )
               ORDER BY sequence ASC`,
            )
            .all(sessionId, limit) as Record<string, unknown>[]);

    const events: SessionEvent[] = rows.map((row) => ({
      sessionId: String(row.session_id),
      ...(row.run_id ? { runId: String(row.run_id) } : {}),
      sequence: Number(row.sequence),
      createdAt: String(row.created_at),
      payload: JSON.parse(String(row.payload)) as EventPayload,
    }));
    return { session, events, lastSequence: last };
  }

  recordTurnStats(
    sessionId: string,
    stats: {
      messageId: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      costUsd: number;
    },
  ) {
    this.db
      .prepare(
        `INSERT INTO turn_stats (id, session_id, message_id, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        sessionId,
        stats.messageId,
        Math.round(stats.inputTokens),
        Math.round(stats.outputTokens),
        Math.round(stats.cacheReadTokens),
        Math.round(stats.cacheCreationTokens),
        stats.costUsd,
        new Date().toISOString(),
      );
  }

  sessionCostUsd(sessionId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM turn_stats WHERE session_id = ?')
      .get(sessionId) as { total: number };
    return Number(row?.total ?? 0);
  }
}
