import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { sanitize } from './trace-store.mjs';

// The installed workbench and Engram share a parent directory.
export function memoryFile() {
  const folder = process.env.ENGRAM_DATA_DIR || fileURLToPath(new URL('../../../engram/data/', import.meta.url));
  return path.join(folder, 'engram.db');
}

// Only expose visible observations and summaries. Never read prompt history.
const visible = `WITH memories AS (
  SELECT 'o-' || id AS key, COALESCE(project, '') AS project,
    CASE WHEN type = 'session_summary' THEN 'summary' ELSE scope END AS kind,
    type, title, content, updated_at AS stamp
  FROM observations
  WHERE deleted_at IS NULL AND NULLIF(superseded_by_sync_id, '') IS NULL
    AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
    AND scope IN ('project','global')
  UNION ALL
  SELECT 's-' || id, COALESCE(project,''), 'summary', 'session_summary',
    '会话摘要', summary, COALESCE(ended_at, started_at)
  FROM sessions s WHERE length(trim(summary)) > 0
    AND NOT EXISTS (SELECT 1 FROM observations o WHERE o.session_id=s.id AND o.type='session_summary')
)`;

export function readMemories(file, query) {
  const project = query.get('project') || '';
  const kind = query.get('kind') || '';
  const term = (query.get('q') || '').trim().slice(0, 256);
  const key = query.get('key') || '';
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    const projects = db.prepare(`${visible} SELECT DISTINCT project FROM memories
      WHERE project <> '' ORDER BY project COLLATE NOCASE`).all().map(row => row.project);
    const filtered = `${visible}, matches AS (SELECT * FROM memories WHERE
      (?='' OR project=?) AND (?='' OR kind=?) AND
      (?='' OR instr(lower(title || char(10) || content), lower(?)) > 0))`;
    const args = [project, project, kind, kind, term, term];
    const total = db.prepare(`${filtered} SELECT count(*) AS n FROM matches`).get(...args).n;
    const pages = Math.max(1, Math.ceil(total / 40));
    const page = Math.max(1, Math.min(pages, parseInt(query.get('page'),10) || 1));
    const rows = db.prepare(`${filtered} SELECT key, project, kind, type, title, stamp,
      substr(content,1,150) AS preview FROM matches
      ORDER BY datetime(stamp) DESC, key DESC LIMIT 40 OFFSET ?`).all(...args, (page-1)*40);
    const selected = rows.find(row => row.key === key) ?? rows[0];
    const content = selected ? db.prepare(`${filtered} SELECT content FROM matches WHERE key=?`)
      .get(...args,selected.key).content : '';
    return { projects, rows: sanitize(rows), total, page, pages,
      selected: selected?.key ?? null, content: sanitize(content), truncated: content.length > 32000 };
  } finally { db.close(); }
}
