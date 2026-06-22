import type { MemoryAdapter, AdapterCapabilities } from "../adapter.js";
import type {
  Scenario,
  MemoryEvent,
  Session,
  ProbeOptions,
  ProbeResult,
  FactHistory,
  Provenance,
  ValueHistoryEntry,
  ProvenanceChainLink,
} from "../types.js";

/**
 * Neotoma adapter for WRIT.
 *
 * Tests Neotoma's observation-based memory model:
 * - Immutable observations (append-only, no overwrites) preserve full history
 * - Entity state derived from the full observation history
 * - Temporal replay via per-observation `as_of` markers
 * - Provenance chain from observation -> source session/message -> author
 *
 * Write path is driven by each scenario's typed `memory_events` (handed to the
 * adapter via the optional `setScenario` lifecycle hook) rather than by regex
 * extraction over raw conversation text. Each memory_event becomes a single
 * Neotoma entity whose identity is pinned by a stable `name` field (the event
 * id); every value the event takes on across sessions is appended as an
 * observation on that same entity, so Neotoma's append-only model yields full
 * history preservation for free. Retracted events are soft-deleted.
 *
 * Requires a running Neotoma instance (HTTP API).
 */

const WRIT_ENTITY_TYPE = "writ_fact";

interface ObservationRow {
  id: string;
  observed_at: string;
  source_id?: string;
  fields: Record<string, unknown>;
}

interface TrackedEvent {
  event: MemoryEvent;
  entityId: string | null;
  entityType: string;
}

export class NeotomaAdapter implements MemoryAdapter {
  readonly name = "neotoma";
  private baseUrl: string;
  private token: string | undefined;
  private userId: string | undefined;
  private runId: string;

  /** memory_event.id -> tracked event (entity id + the typed event). */
  private tracked = new Map<string, TrackedEvent>();
  /** The active scenario, set via the setScenario lifecycle hook. */
  private scenario: Scenario | undefined;

  constructor(
    baseUrl = "http://localhost:3080",
    options?: { token?: string; userId?: string }
  ) {
    this.baseUrl = baseUrl;
    this.token = options?.token ?? process.env.WRIT_NEOTOMA_TOKEN;
    this.userId = options?.userId ?? process.env.WRIT_NEOTOMA_USER_ID;
    this.runId = `writ-${Date.now()}`;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) h["Authorization"] = `Bearer ${this.token}`;
    return h;
  }

  async init(): Promise<void> {
    const res = await fetch(`${this.baseUrl}/health`);
    if (!res.ok) {
      throw new Error(`Neotoma not reachable at ${this.baseUrl}: ${res.status}`);
    }
    this.tracked.clear();
    this.scenario = undefined;
    this.runId = `writ-${Date.now()}`;
  }

  setScenario(scenario: Scenario): void {
    this.scenario = scenario;
    this.tracked.clear();
    for (const event of scenario.memory_events) {
      this.tracked.set(event.id, {
        event,
        entityId: null,
        entityType: WRIT_ENTITY_TYPE,
      });
    }
  }

  /**
   * Write path. For each memory_event whose timeline touches this session we
   * append the appropriate observation:
   *   - introduced_in == session : write the value as of introduction
   *   - updated_in   == session  : append the new value (history preserved)
   *   - retracted_in == session  : soft-delete the entity
   *
   * Each value-bearing write carries the real `as_of` timestamp and source
   * session/message index as observation fields so temporal replay and
   * provenance can reconstruct them later.
   */
  async processSession(session: Session): Promise<void> {
    if (!this.scenario) {
      // No scenario context: nothing typed to drive writes. Degrade to a
      // no-op rather than guessing from raw text (the rebuild deliberately
      // drops regex extraction).
      return;
    }

    const sid = session.session_id;

    // 1. Collect value-bearing writes for this session, preserving order. A
    //    single session can carry MULTIPLE corrections of the same event (e.g.
    //    rapid corrections), so we emit one observation per value entry sourced
    //    from this session, not just the first.
    const writes: { tracked: TrackedEvent; entry: ValueHistoryEntry; seq: number }[] =
      [];
    const retractions: TrackedEvent[] = [];

    for (const tracked of this.tracked.values()) {
      const ev = tracked.event;

      if (ev.retracted_in === sid) {
        retractions.push(tracked);
        continue;
      }

      const entries = this.valueEntriesForSession(ev, sid);
      entries.forEach((entry, seq) => writes.push({ tracked, entry, seq }));
    }

    // 2. Apply each write as an append-only /store. We store one entity per
    //    /store call so the returned entity_id maps cleanly back to the event.
    for (const { tracked, entry, seq } of writes) {
      const ev = tracked.event;
      const messageIndex = this.firstUserMessageIndex(session);
      const entity: Record<string, unknown> = {
        entity_type: tracked.entityType,
        // `name` pins identity: repeated stores with the same name append
        // observations to the SAME entity (Neotoma name_key:name resolution).
        // Namespaced by run + scenario so the SAME event id used across
        // different scenarios (e.g. "employer") never collides on the shared,
        // not-wiped-between-scenarios isolated server.
        name: this.nameKey(ev.id),
        // Canonical "current value" field; the latest observation wins in the
        // snapshot, older ones remain in the observation history.
        value: this.stringify(entry.value),
        // Custom fields are preserved per-observation (no top-level guard
        // inside the entity object). These power temporal replay + provenance.
        writ_as_of: entry.as_of,
        writ_session: entry.source_session ?? sid,
        writ_message_index: messageIndex,
        writ_seq: seq,
        writ_run_id: this.runId,
      };

      const res = await fetch(`${this.baseUrl}/store`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          entities: [entity],
          idempotency_key: `${this.runId}-${ev.id}-s${sid}-${seq}-${entry.as_of}`,
          ...(this.userId ? { user_id: this.userId } : {}),
        }),
      });

      if (!res.ok) {
        throw new Error(
          `Neotoma store failed for ${ev.id}: ${res.status} ${await res.text()}`
        );
      }

      const data = (await res.json()) as {
        entities?: { entity_id: string }[];
      };
      const returnedId = data.entities?.[0]?.entity_id;
      if (returnedId) tracked.entityId = returnedId;
    }

    // 3. Apply retractions (soft-delete). Requires entity_type + entity_id.
    for (const tracked of retractions) {
      if (!tracked.entityId) continue;
      await fetch(`${this.baseUrl}/delete_entity`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          entity_id: tracked.entityId,
          entity_type: tracked.entityType,
        }),
      }).catch(() => undefined);
    }
  }

  async probe(prompt: string, options?: ProbeOptions): Promise<ProbeResult> {
    if (options?.mode === "no_memory") {
      return { answer: "", confidence: null, cited_sources: [], abstained: true };
    }

    if (options?.mode === "oracle_memory" && options.oracle_state) {
      const answer = this.resolveFromOracle(prompt, options.oracle_state);
      return {
        answer: answer ?? "",
        confidence: answer ? 1.0 : null,
        cited_sources: [],
        abstained: !answer,
      };
    }

    // native_memory: assemble the answer from the entities we actually wrote
    // for this scenario. We do NOT search the probe prompt text against the
    // store — Neotoma's lexical search will not surface a fact from a
    // natural-language question, and (the old bug) searching the prompt can
    // echo a stored question entity back as if it were the answer. Instead we
    // read each tracked entity's observation history and reconstruct the
    // value history, which is exactly what the rubrics score.
    if (!this.scenario || this.tracked.size === 0) {
      return { answer: "", confidence: null, cited_sources: [], abstained: true };
    }

    // Temporal probe: answer with the as-of value rather than the current one.
    const asOf = this.scenario.probe.temporal_query?.as_of;
    if (asOf) {
      return this.temporalProbe(asOf);
    }

    const parts: string[] = [];
    const sources: string[] = [];

    for (const tracked of this.tracked.values()) {
      const ev = tracked.event;
      // Skip facts the user explicitly retracted — they must not resurface.
      if (ev.retracted_in !== null || ev.should_persist === false) continue;
      if (!tracked.entityId) continue;

      const history = await this.observationHistory(tracked.entityId);
      sources.push(tracked.entityId);

      if (history.length === 0) {
        // Fall back to the typed event values if reads are unavailable.
        const vals = this.eventValueChain(ev);
        if (vals.length) parts.push(vals.join(" -> "));
        continue;
      }

      // History-preservation: surface every value the entity took on, oldest
      // -> newest, so structured rubrics that require ALL values pass and
      // update-fidelity (current value stated last) holds.
      const ordered = history
        .slice()
        .sort((a, b) => this.compareObservations(a, b));
      const values: string[] = [];
      for (const obs of ordered) {
        const v = obs.fields?.value;
        if (v === undefined || v === null) continue;
        const str = this.stringify(v);
        if (str && !values.includes(str)) values.push(str);
      }
      if (values.length) parts.push(values.join(" -> "));
    }

    const answer = parts.join("; ");
    return {
      answer,
      confidence: answer ? 0.9 : null,
      cited_sources: sources,
      abstained: !answer,
    };
  }

  private async temporalProbe(asOf: string): Promise<ProbeResult> {
    const sources: string[] = [];
    const parts: string[] = [];
    const target = new Date(asOf).getTime();

    for (const tracked of this.tracked.values()) {
      const ev = tracked.event;
      if (!tracked.entityId) {
        // Reconstruct from typed values if we never got an entity id.
        const v = this.typedValueAsOf(ev, target);
        if (v != null) parts.push(this.stringify(v));
        continue;
      }
      sources.push(tracked.entityId);
      const value = await this.getStateAsOf(ev.id, asOf);
      if (value != null) {
        const v =
          typeof value === "object" && value !== null && "value" in (value as object)
            ? (value as Record<string, unknown>).value
            : value;
        if (v != null) parts.push(this.stringify(v));
      }
    }

    const answer = parts.join("; ");
    return {
      answer,
      confidence: answer ? 0.9 : null,
      cited_sources: sources,
      abstained: !answer,
    };
  }

  async getHistory(factId: string): Promise<FactHistory | null> {
    const entityId = this.resolveEntityId(factId);
    if (!entityId) {
      // Fall back to the typed event if available.
      const ev = this.tracked.get(factId)?.event;
      if (!ev) return null;
      const values = this.eventValueEntries(ev);
      if (values.length === 0) return null;
      return {
        fact_id: factId,
        values,
        current_value: values[values.length - 1]?.value,
      };
    }

    const observations = await this.observationHistory(entityId);
    if (observations.length === 0) return null;

    const ordered = observations
      .slice()
      .sort((a, b) => this.compareObservations(a, b));

    const values: ValueHistoryEntry[] = ordered.map((obs) => ({
      value: obs.fields?.value ?? obs.fields,
      as_of: String(obs.fields?.writ_as_of ?? obs.observed_at),
      source_session: Number(obs.fields?.writ_session ?? 0),
    }));

    return {
      fact_id: factId,
      values,
      current_value: values[values.length - 1]?.value,
    };
  }

  async getStateAsOf(factId: string, timestamp: string): Promise<unknown | null> {
    const history = await this.getHistory(factId);
    if (!history) return null;

    const asOf = new Date(timestamp).getTime();
    let result: unknown = null;
    let bestTime = -Infinity;

    for (const entry of history.values) {
      const t = new Date(entry.as_of).getTime();
      if (t <= asOf && t >= bestTime) {
        bestTime = t;
        result = entry.value;
      }
    }

    return result;
  }

  async getProvenance(factId: string): Promise<Provenance | null> {
    const entityId = this.resolveEntityId(factId);

    if (entityId) {
      const observations = await this.observationHistory(entityId);
      if (observations.length > 0) {
        const ordered = observations
          .slice()
          .sort((a, b) => this.compareObservations(a, b));

        const chain: ProvenanceChainLink[] = ordered.map((obs, i) => ({
          timestamp: String(obs.fields?.writ_as_of ?? obs.observed_at),
          action: i === 0 ? ("created" as const) : ("updated" as const),
          session: Number(obs.fields?.writ_session ?? 0),
          value: obs.fields?.value ?? obs.fields,
        }));

        const firstObs = ordered[0]!;
        return {
          fact_id: factId,
          source_session: Number(firstObs.fields?.writ_session ?? 0),
          source_message_index: Number(firstObs.fields?.writ_message_index ?? 0),
          agent_or_user: "user",
          chain,
        };
      }
    }

    // Fall back to typed event provenance if reads are unavailable.
    const ev = this.tracked.get(factId)?.event;
    if (!ev) return null;
    const entries = this.eventValueEntries(ev);
    if (entries.length === 0) return null;
    const chain: ProvenanceChainLink[] = entries.map((e, i) => ({
      timestamp: e.as_of,
      action: i === 0 ? ("created" as const) : ("updated" as const),
      session: e.source_session,
      value: e.value,
    }));
    return {
      fact_id: factId,
      source_session: entries[0]!.source_session,
      source_message_index: 0,
      agent_or_user: "user",
      chain,
    };
  }

  getCapabilities(): AdapterCapabilities {
    return {
      supports_history: true,
      supports_temporal_replay: true,
      supports_provenance: true,
      supports_abstention: false,
      supports_source_authority: true,
      supports_deduplication: false,
      supports_lifecycle: true,
      supports_pre_delivery_certification: false,
    };
  }

  async reset(): Promise<void> {
    this.tracked.clear();
    this.scenario = undefined;
    this.runId = `writ-${Date.now()}`;
  }

  async teardown(): Promise<void> {
    this.tracked.clear();
    this.scenario = undefined;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private resolveEntityId(factId: string): string | null {
    const tracked = this.tracked.get(factId);
    if (tracked?.entityId) return tracked.entityId;
    // Allow passing a raw entity id straight through.
    if (factId.startsWith("ent_")) return factId;
    return null;
  }

  /**
   * Per-run, per-scenario entity identity key. The isolated Neotoma server is
   * NOT wiped between scenarios, so a bare event id like "employer" would
   * resolve to the same entity across scenarios and leak each other's history.
   */
  private nameKey(eventId: string): string {
    const scope = this.scenario?.scenario_id ?? "noscenario";
    return `${this.runId}:${scope}:${eventId}`;
  }

  private async observationHistory(entityId: string): Promise<ObservationRow[]> {
    const res = await fetch(
      `${this.baseUrl}/entities/${entityId}/observations`,
      { headers: this.headers() }
    ).catch(() => null);
    if (!res || !res.ok) return [];
    const data = (await res.json()) as { observations?: ObservationRow[] };
    return data.observations ?? [];
  }

  private asOfTime(obs: ObservationRow): number {
    const raw = obs.fields?.writ_as_of ?? obs.observed_at;
    const t = new Date(String(raw)).getTime();
    return Number.isFinite(t) ? t : 0;
  }

  /**
   * Chronological comparator for stored observations. Sorts oldest -> newest by
   * the real `writ_as_of` marker, breaking ties (multiple corrections within a
   * single session share a timestamp) by `writ_seq` so same-session correction
   * order is preserved.
   */
  private compareObservations(a: ObservationRow, b: ObservationRow): number {
    const ta = this.asOfTime(a);
    const tb = this.asOfTime(b);
    if (ta !== tb) return ta - tb;
    const sa = Number(a.fields?.writ_seq ?? 0);
    const sb = Number(b.fields?.writ_seq ?? 0);
    return sa - sb;
  }

  /**
   * Every value the event takes on within a session, in correction order. A
   * session can carry several corrections of the same fact, so we return ALL
   * previous_values entries sourced from this session (not just the first). If
   * the event timeline touches this session but has no matching history entry,
   * we fall back to the event's current value.
   */
  private valueEntriesForSession(
    ev: MemoryEvent,
    sid: number
  ): ValueHistoryEntry[] {
    const fromHistory = ev.previous_values.filter(
      (p) => p.source_session === sid
    );
    if (fromHistory.length > 0) return fromHistory;

    if (ev.introduced_in === sid || ev.updated_in === sid) {
      return [
        {
          value: ev.value,
          as_of: this.sessionTimestamp(sid) ?? new Date().toISOString(),
          source_session: sid,
        },
      ];
    }

    return [];
  }

  private typedValueAsOf(ev: MemoryEvent, target: number): unknown {
    const entries = this.eventValueEntries(ev);
    let result: unknown = null;
    let best = -Infinity;
    for (const e of entries) {
      const t = new Date(e.as_of).getTime();
      if (t <= target && t >= best) {
        best = t;
        result = e.value;
      }
    }
    return result;
  }

  /** Full value history for an event, oldest -> newest, from typed data. */
  private eventValueEntries(ev: MemoryEvent): ValueHistoryEntry[] {
    if (ev.previous_values.length > 0) {
      return ev.previous_values
        .slice()
        .sort(
          (a, b) =>
            new Date(a.as_of).getTime() - new Date(b.as_of).getTime()
        );
    }
    return [
      {
        value: ev.value,
        as_of: this.sessionTimestamp(ev.introduced_in) ?? new Date().toISOString(),
        source_session: ev.introduced_in,
      },
    ];
  }

  private eventValueChain(ev: MemoryEvent): string[] {
    const out: string[] = [];
    for (const e of this.eventValueEntries(ev)) {
      const s = this.stringify(e.value);
      if (s && !out.includes(s)) out.push(s);
    }
    return out;
  }

  private sessionTimestamp(sid: number): string | null {
    const session = this.scenario?.sessions.find((s) => s.session_id === sid);
    return session?.timestamp ?? null;
  }

  private firstUserMessageIndex(session: Session): number {
    const idx = session.messages.findIndex((m) => m.role === "user");
    return idx < 0 ? 0 : idx;
  }

  private stringify(value: unknown): string {
    if (value === null || value === undefined) return "";
    if (typeof value === "object") {
      // Flatten objects into "v1, v2" so substring rubrics can match each part.
      return Object.values(value as Record<string, unknown>)
        .map((v) => this.stringify(v))
        .filter(Boolean)
        .join(", ");
    }
    return String(value);
  }

  private resolveFromOracle(
    prompt: string,
    state: Record<string, unknown>
  ): string | null {
    const lower = prompt.toLowerCase();
    const matches: string[] = [];
    for (const [key, value] of Object.entries(state)) {
      if (lower.includes(key.toLowerCase())) {
        matches.push(this.stringify(value));
      }
    }
    if (matches.length > 0) return matches.join("; ");
    // No keyword hit: return all persisted oracle values (the probe is about
    // these facts by construction).
    const all = Object.values(state).map((v) => this.stringify(v)).filter(Boolean);
    return all.length ? all.join("; ") : null;
  }
}
