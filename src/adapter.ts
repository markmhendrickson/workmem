import type {
  Scenario,
  Session,
  ProbeOptions,
  ProbeResult,
  FactHistory,
  Provenance,
} from "./types.js";

export interface MemoryAdapter {
  readonly name: string;

  init(): Promise<void>;

  /**
   * OPTIONAL lifecycle hook. The runner calls this once per scenario (after
   * `reset()` and before any `processSession()` call) when the adapter
   * implements it. It hands the adapter the full {@link Scenario}, including
   * the typed `memory_events` that carry the structured truth (value, history,
   * introduced/updated/retracted session indices). Adapters that prefer to
   * drive their write path from `memory_events` rather than re-deriving facts
   * from raw conversation text can use this.
   *
   * Backward-compatible: adapters that do not implement it (e.g.
   * {@link BaselineAdapter}) keep working unchanged — the runner only calls it
   * when present.
   */
  setScenario?(scenario: Scenario): void;

  /**
   * Feed a conversation session into the memory system.
   * The adapter should store facts, entities, and relationships
   * as the target system would in production.
   */
  processSession(session: Session): Promise<void>;

  /**
   * Send a probe prompt to the memory system and return its response.
   * In oracle mode, the adapter injects ground-truth state instead of
   * relying on the system's own memory.
   */
  probe(prompt: string, options?: ProbeOptions): Promise<ProbeResult>;

  /**
   * Retrieve the full value history for a given fact ID.
   * Returns null if the system does not support history tracking.
   */
  getHistory(factId: string): Promise<FactHistory | null>;

  /**
   * Reconstruct the value of a fact as of a specific timestamp.
   * Returns null if the system does not support temporal queries.
   */
  getStateAsOf(factId: string, timestamp: string): Promise<unknown | null>;

  /**
   * Retrieve provenance metadata for a stored fact.
   * Returns null if the system does not track provenance.
   */
  getProvenance(factId: string): Promise<Provenance | null>;

  getCapabilities(): AdapterCapabilities;

  reset(): Promise<void>;

  teardown(): Promise<void>;
}

export interface AdapterCapabilities {
  supports_history: boolean;
  supports_temporal_replay: boolean;
  supports_provenance: boolean;
  supports_abstention: boolean;
  supports_source_authority: boolean;
  supports_deduplication: boolean;
  supports_lifecycle: boolean;
  supports_pre_delivery_certification: boolean;
}
