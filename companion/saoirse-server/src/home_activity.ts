import { randomUUID } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';

const maxEntries = 100;
const retentionMs = 30 * 24 * 60 * 60_000;

export type HomeActivityOutcome = {
  kind: 'device' | 'reminder';
  target: string;
  action: 'on' | 'off' | 'brightness' | 'reminder';
  status: 'confirmed' | 'unconfirmed' | 'skipped';
};

export type HomeActivityInput = {
  source: 'voice' | 'routine' | 'app';
  action: 'device control' | 'routine run';
  outcomes: HomeActivityOutcome[];
};

export type HomeActivityEntry = HomeActivityInput & { id: string; at: number };

export class HomeActivity {
  constructor(private readonly sql: NeonQueryFunction<false, false>, private readonly owner: string) {}

  async list(limit: 1 | typeof maxEntries = maxEntries): Promise<HomeActivityEntry[]> {
    const rows = await this.sql`SELECT id, at::float8 AS at, source, action, outcomes FROM companion_home_activity
      WHERE owner = ${this.owner} AND at >= ${Date.now() - retentionMs} ORDER BY at DESC, id DESC LIMIT ${limit}`;
    return rows as HomeActivityEntry[];
  }

  async record(input: HomeActivityInput): Promise<void> {
    if (!input.outcomes.length) return;
    const at = Date.now();
    const id = randomUUID();
    const outcomes = input.outcomes.slice(0, 16).map(({ kind, target, action, status }) => ({
      kind, target: kind === 'reminder' ? 'Reminder' : target.slice(0, 60), action, status,
    }));
    const sql = this.sql;
    await sql.transaction([
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'saoirse-home-activity:' + this.owner}, 0))`,
      sql`INSERT INTO companion_home_activity (owner, id, at, source, action, outcomes)
        VALUES (${this.owner}, ${id}, ${at}, ${input.source}, ${input.action}, ${JSON.stringify(outcomes)}::jsonb)`,
      sql`DELETE FROM companion_home_activity WHERE owner = ${this.owner}
        AND (at < ${at - retentionMs} OR id IN (SELECT id FROM companion_home_activity WHERE owner = ${this.owner}
          ORDER BY at DESC, id DESC OFFSET ${maxEntries}))`,
    ]);
  }
}
