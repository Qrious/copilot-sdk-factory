import pg from "pg";
import type { FactoryState, Goal, NewSessionEvent, SavedInstruction, SessionEvent, Settings } from "@cf/shared";

export interface Store {
  init(): Promise<void>;
  createGoal(goal: Goal): Promise<void>;
  getGoal(id: string): Promise<Goal | undefined>;
  listGoals(): Promise<Goal[]>;
  /** Returns the updated goal, or undefined when it does not exist. */
  updateGoal(id: string, patch: Partial<Goal>): Promise<Goal | undefined>;
  addEvents(goalId: string, events: NewSessionEvent[]): Promise<SessionEvent[]>;
  listEvents(goalId: string, afterSeq?: number): Promise<SessionEvent[]>;
  /** Every goal's events since a moment, for the metrics. */
  listEventsSince(since: string): Promise<SessionEvent[]>;
  getState(): Promise<FactoryState>;
  setState(state: FactoryState): Promise<void>;
  /** What a person set on the board. Kept apart from the state, which a pause and a resume rewrite. */
  getSettings(): Promise<Settings>;
  setSettings(settings: Settings): Promise<void>;
  addInstruction(instruction: SavedInstruction): Promise<void>;
  /** All saved instructions, or one repository's, oldest first. */
  listInstructions(repoId?: string): Promise<SavedInstruction[]>;
  deleteInstruction(id: string): Promise<boolean>;
}

/** For `npm run dev:api` and the tests. Nothing survives a restart. */
export class MemoryStore implements Store {
  private goals = new Map<string, Goal>();
  private events = new Map<string, SessionEvent[]>();
  private state: FactoryState = { paused: false };
  private instructions: SavedInstruction[] = [];

  async addInstruction(instruction: SavedInstruction): Promise<void> {
    this.instructions.push({ ...instruction });
  }

  async listInstructions(repoId?: string): Promise<SavedInstruction[]> {
    return this.instructions.filter((i) => repoId === undefined || i.repoId === repoId).map((i) => ({ ...i }));
  }

  async deleteInstruction(id: string): Promise<boolean> {
    const before = this.instructions.length;
    this.instructions = this.instructions.filter((i) => i.id !== id);
    return this.instructions.length < before;
  }

  async getState(): Promise<FactoryState> {
    return { ...this.state };
  }

  async setState(state: FactoryState): Promise<void> {
    this.state = { ...state };
  }

  private settings: Settings = {};

  async getSettings(): Promise<Settings> {
    return { ...this.settings };
  }

  async setSettings(settings: Settings): Promise<void> {
    this.settings = { ...settings };
  }

  async init(): Promise<void> {}

  async createGoal(goal: Goal): Promise<void> {
    this.goals.set(goal.id, { ...goal });
  }

  async getGoal(id: string): Promise<Goal | undefined> {
    const goal = this.goals.get(id);
    return goal ? { ...goal } : undefined;
  }

  async listGoals(): Promise<Goal[]> {
    return [...this.goals.values()].map((goal) => ({ ...goal })).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async updateGoal(id: string, patch: Partial<Goal>): Promise<Goal | undefined> {
    const goal = this.goals.get(id);
    if (!goal) return undefined;
    const next: Goal = { ...goal, ...patch, id, updatedAt: new Date().toISOString() };
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete (next as unknown as Record<string, unknown>)[key];
    this.goals.set(id, next);
    return { ...next };
  }

  async addEvents(goalId: string, events: NewSessionEvent[]): Promise<SessionEvent[]> {
    const list = this.events.get(goalId) ?? [];
    const added = events.map((event, i) => ({ ...event, goalId, seq: list.length + i + 1 }));
    this.events.set(goalId, [...list, ...added]);
    return added;
  }

  async listEvents(goalId: string, afterSeq = 0): Promise<SessionEvent[]> {
    return (this.events.get(goalId) ?? []).filter((event) => event.seq > afterSeq);
  }

  async listEventsSince(since: string): Promise<SessionEvent[]> {
    return [...this.events.values()].flat().filter((event) => event.at >= since);
  }
}

/** Goals are stored as one JSON document each; Phase 4 adds the tables the metrics need. */
export class PgStore implements Store {
  private pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 5 });
  }

  async init(): Promise<void> {
    await this.pool.query(`
      create table if not exists goals (
        id text primary key,
        created_at timestamptz not null,
        data jsonb not null
      );
      create table if not exists events (
        goal_id text not null references goals(id) on delete cascade,
        seq integer not null,
        at timestamptz not null,
        type text not null,
        text text not null,
        data jsonb,
        primary key (goal_id, seq)
      );
      create table if not exists instructions (
        id text primary key,
        repo_id text not null,
        created_at timestamptz not null,
        data jsonb not null
      );
      create table if not exists factory_state (
        id integer primary key check (id = 1),
        data jsonb not null
      );
      create table if not exists factory_settings (
        id integer primary key check (id = 1),
        data jsonb not null
      );
    `);
  }

  async addInstruction(instruction: SavedInstruction): Promise<void> {
    await this.pool.query("insert into instructions (id, repo_id, created_at, data) values ($1, $2, $3, $4)", [instruction.id, instruction.repoId, instruction.createdAt, instruction]);
  }

  async listInstructions(repoId?: string): Promise<SavedInstruction[]> {
    const result = repoId === undefined
      ? await this.pool.query<{ data: SavedInstruction }>("select data from instructions order by created_at")
      : await this.pool.query<{ data: SavedInstruction }>("select data from instructions where repo_id = $1 order by created_at", [repoId]);
    return result.rows.map((row) => row.data);
  }

  async deleteInstruction(id: string): Promise<boolean> {
    return ((await this.pool.query("delete from instructions where id = $1", [id])).rowCount ?? 0) > 0;
  }

  /** Kept in the database so a pause survives a restart of the API. */
  async getState(): Promise<FactoryState> {
    const result = await this.pool.query<{ data: FactoryState }>("select data from factory_state where id = 1");
    return result.rows[0]?.data ?? { paused: false };
  }

  async setState(state: FactoryState): Promise<void> {
    await this.pool.query("insert into factory_state (id, data) values (1, $1) on conflict (id) do update set data = excluded.data", [state]);
  }

  /** In a table of its own: the state's row is rewritten by a pause and a resume. */
  async getSettings(): Promise<Settings> {
    const result = await this.pool.query<{ data: Settings }>("select data from factory_settings where id = 1");
    return result.rows[0]?.data ?? {};
  }

  async setSettings(settings: Settings): Promise<void> {
    await this.pool.query("insert into factory_settings (id, data) values (1, $1) on conflict (id) do update set data = excluded.data", [settings]);
  }

  async createGoal(goal: Goal): Promise<void> {
    await this.pool.query("insert into goals (id, created_at, data) values ($1, $2, $3)", [goal.id, goal.createdAt, goal]);
  }

  async getGoal(id: string): Promise<Goal | undefined> {
    const result = await this.pool.query<{ data: Goal }>("select data from goals where id = $1", [id]);
    return result.rows[0]?.data;
  }

  async listGoals(): Promise<Goal[]> {
    const result = await this.pool.query<{ data: Goal }>("select data from goals order by created_at");
    return result.rows.map((row) => row.data);
  }

  async updateGoal(id: string, patch: Partial<Goal>): Promise<Goal | undefined> {
    const merged = { ...patch, id, updatedAt: new Date().toISOString() };
    // JSON drops undefined values, so a field set to undefined is removed explicitly.
    const removed = Object.entries(patch).filter(([, value]) => value === undefined).map(([key]) => key);
    const result = await this.pool.query<{ data: Goal }>(
      "update goals set data = (data || $2::jsonb) - $3::text[] where id = $1 returning data",
      [id, JSON.stringify(merged), removed],
    );
    return result.rows[0]?.data;
  }

  async addEvents(goalId: string, events: NewSessionEvent[]): Promise<SessionEvent[]> {
    if (events.length === 0) return [];
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      // One writer per goal at a time, so sequence numbers have no gaps or clashes.
      await client.query("select pg_advisory_xact_lock(hashtext($1))", [goalId]);
      const last = await client.query<{ seq: number }>("select coalesce(max(seq), 0) as seq from events where goal_id = $1", [goalId]);
      let seq = last.rows[0]?.seq ?? 0;
      const added: SessionEvent[] = [];
      for (const event of events) {
        seq += 1;
        await client.query("insert into events (goal_id, seq, at, type, text, data) values ($1, $2, $3, $4, $5, $6)", [
          goalId, seq, event.at, event.type, event.text, event.data ?? null,
        ]);
        added.push({ ...event, goalId, seq });
      }
      await client.query("commit");
      return added;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async listEventsSince(since: string): Promise<SessionEvent[]> {
    const result = await this.pool.query<{ goal_id: string; seq: number; at: Date; type: string; text: string; data: Record<string, unknown> | null }>(
      "select goal_id, seq, at, type, text, data from events where at >= $1 order by goal_id, seq",
      [since],
    );
    return result.rows.map((row) => ({ goalId: row.goal_id, seq: row.seq, at: row.at.toISOString(), type: row.type, text: row.text, data: row.data ?? undefined }));
  }

  async listEvents(goalId: string, afterSeq = 0): Promise<SessionEvent[]> {
    const result = await this.pool.query<{ seq: number; at: Date; type: string; text: string; data: Record<string, unknown> | null }>(
      "select seq, at, type, text, data from events where goal_id = $1 and seq > $2 order by seq",
      [goalId, afterSeq],
    );
    return result.rows.map((row) => ({
      goalId, seq: row.seq, at: row.at.toISOString(), type: row.type, text: row.text, data: row.data ?? undefined,
    }));
  }
}
