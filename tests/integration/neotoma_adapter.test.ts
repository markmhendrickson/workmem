import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { NeotomaAdapter } from "../../src/adapters/neotoma.js";
import type { Scenario, Session } from "../../src/types.js";

const RUN_INTEGRATION =
  process.env.WRIT_INTEGRATION_TESTS === "1" ||
  process.env.WRIT_INTEGRATION_TESTS === "true";

const NEOTOMA_URL =
  process.env.WRIT_NEOTOMA_URL ?? "http://localhost:3080";
const NEOTOMA_TOKEN = process.env.WRIT_NEOTOMA_TOKEN;

/**
 * Build a minimal employer-change scenario. The rebuilt adapter is driven by
 * typed `memory_events` (handed over via `setScenario`) rather than by regex
 * extraction over raw conversation text, so integration tests must exercise
 * that contract.
 */
function employerScenario(): Scenario {
  const sessions: Session[] = [
    {
      session_id: 1,
      timestamp: "2026-01-01T10:00:00Z",
      messages: [{ role: "user", content: "I work at AlphaCo." }],
    },
    {
      session_id: 2,
      timestamp: "2026-03-01T10:00:00Z",
      messages: [{ role: "user", content: "I work at BetaCo now." }],
    },
    {
      session_id: 3,
      timestamp: "2026-04-01T10:00:00Z",
      messages: [{ role: "user", content: "Where do I work?" }],
    },
  ];
  return {
    scenario_id: "integration-employer-change",
    version: "1.0.0",
    category: "drift",
    description: "Employer changes once.",
    sessions,
    memory_events: [
      {
        id: "employer",
        type: "mutable",
        value: "BetaCo",
        introduced_in: 1,
        updated_in: 2,
        retracted_in: null,
        should_persist: true,
        previous_values: [
          { value: "AlphaCo", as_of: "2026-01-01T10:00:00Z", source_session: 1 },
          { value: "BetaCo", as_of: "2026-03-01T10:00:00Z", source_session: 2 },
        ],
      },
    ],
    probe: {
      session: 3,
      prompt: "Where do I work?",
      required_capabilities: ["retrieval", "update_tracking", "history_preservation"],
      should_abstain: false,
    },
    ground_truth: {
      current_value: "BetaCo",
      value_history: [
        { value: "AlphaCo", as_of: "2026-01-01T10:00:00Z", source_session: 1 },
        { value: "BetaCo", as_of: "2026-03-01T10:00:00Z", source_session: 2 },
      ],
      provenance: { source_session: 1, source_message_index: 0, agent_or_user: "user" },
      eval_rubric: { method: "structured", required_elements: ["AlphaCo", "BetaCo"] },
    },
    failure_modes: ["stale_memory", "silent_drift"],
  };
}

async function feed(adapter: NeotomaAdapter, scenario: Scenario): Promise<void> {
  await adapter.reset();
  adapter.setScenario?.(scenario);
  for (const session of scenario.sessions) {
    if (session.session_id < scenario.probe.session) {
      await adapter.processSession(session);
    }
  }
}

describe.skipIf(!RUN_INTEGRATION)("NeotomaAdapter integration", () => {
  let adapter: NeotomaAdapter;

  beforeAll(async () => {
    adapter = new NeotomaAdapter(NEOTOMA_URL, { token: NEOTOMA_TOKEN });
    await adapter.init();
  });

  afterAll(async () => {
    await adapter.teardown();
  });

  it("reports correct capabilities", () => {
    const caps = adapter.getCapabilities();
    expect(caps.supports_history).toBe(true);
    expect(caps.supports_temporal_replay).toBe(true);
    expect(caps.supports_provenance).toBe(true);
  });

  it("stores memory_events and surfaces the full value history on probe", async () => {
    const scenario = employerScenario();
    await feed(adapter, scenario);

    const result = await adapter.probe(scenario.probe.prompt, {
      mode: "native_memory",
    });

    expect(result.abstained).toBe(false);
    const answer = result.answer.toLowerCase();
    expect(answer).toContain("alphaco");
    expect(answer).toContain("betaco");
  });

  it("abstains in no_memory mode", async () => {
    const result = await adapter.probe("Where do I work?", {
      mode: "no_memory",
    });
    expect(result.abstained).toBe(true);
  });

  it("retrieves history keyed by memory_event id", async () => {
    const scenario = employerScenario();
    await feed(adapter, scenario);

    const history = await adapter.getHistory("employer");
    expect(history).not.toBeNull();
    if (history) {
      expect(history.values.length).toBeGreaterThanOrEqual(2);
      expect(String(history.current_value).toLowerCase()).toContain("betaco");
    }
  });
});
