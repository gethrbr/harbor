// Backend-side KG telemetry sink.
//
// Closed event vocabulary, emitted as a structured JSON line via
// `console.info` so any log aggregator can capture baselines for latency,
// staging acceptance, and convention gate health. A different sink plugs in
// at the sink seam without touching callers.

type KgEventName =
  | 'kg_prepend_emitted'
  | 'kg_prepend_empty'
  | 'kg_mcp_tool_called'
  | 'kg_chat_close_distilled'
  // Capture telemetry. `kg_capture_recorded` fires when a learning is staged
  // (carries the trigger `kind`); `kg_capture_reinforced` fires when a capture
  // restated an already-live atom (dedupe). The rest of the lifecycle rides the
  // staging events below, tagged with `kind`. The authoritative counters are a
  // DB aggregate over StagedMemoryChunk (getCaptureStats); these events are the
  // streaming layer.
  | 'kg_capture_recorded'
  | 'kg_capture_reinforced'
  // A reviewer dismissed this exact body before; nothing staged.
  | 'kg_capture_dismissed_before'
  // A personal preference auto-inserted into its author's memory without a
  // per-item human Approve (Tier A, hybrid/auto mode). Pairs with the
  // revoke-rate metric as the auto-insert volume denominator.
  | 'kg_capture_auto_promoted'
  // An emergence-corroborated convention (3 or more distinct
  // authors) auto-promoted into the shared brain as provisional, without a human
  // Approve. Distinct from `kg_capture_auto_promoted` (Tier A, personal) so the
  // revoke-rate north-star can segment shared-scope auto from personal auto.
  | 'kg_emergence_auto_promoted'
  // A candidate distilled from a connected source (Slack, Drive, a merged PR)
  // auto-inserted into the shared brain under the workspace capture mode, with
  // no per-item human Approve. Kept separate from `kg_capture_auto_promoted`
  // because its evidence is a distiller's reading of another author's prose, not
  // an agent's deliberate capture, so its revoke rate must be readable alone.
  | 'kg_connector_auto_promoted'
  // The same inlet's other outcome: a candidate that reached the auto-insert
  // decision and was held, tagged with which veto held it (`untrusted`,
  // `tier`, `review_policy`, `unverified_reality`, `no_identity`).
  //
  // Held and promoted are indistinguishable in the ledger without this: both
  // leave a pending row, and so does a promote that lost a race.
  | 'kg_connector_hold'
  | 'kg_staging_promoted'
  | 'kg_staging_discarded'
  | 'kg_convention_suggestion';

type KgEventProps = Readonly<Record<string, string | number | boolean | null>>;

interface KgEventEnvelope {
  readonly event: KgEventName;
  readonly ts: string;
  readonly props: KgEventProps;
}

type Sink = (envelope: KgEventEnvelope) => void;

const DEFAULT_SINK: Sink = (envelope) => {
  try {
    console.info(`[kg-telemetry] ${JSON.stringify(envelope)}`);
  } catch {
    // JSON.stringify can throw on circular refs in caller-supplied props;
    // telemetry must never poison its caller.
  }
};

let sink: Sink = DEFAULT_SINK;

export function trackKgEvent(event: KgEventName, props: KgEventProps): void {
  try {
    sink({ event, ts: new Date().toISOString(), props });
  } catch {
    // Defense in depth - sink errors must never propagate.
  }
}
