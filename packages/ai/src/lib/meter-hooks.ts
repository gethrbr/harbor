/**
 * What a model call is for: the workspace and the feature. Callers name it on
 * each call. Nothing on this machine meters or caps spend, so the context
 * is carried and nothing more.
 */

/**
 * The feature a chokepoint call is attributed to.
 * `packages/ai` never
 * emits a literal here; every value comes from a backend caller, so grep for
 * `feature: 'x'` before adding one.
 */
export type MeterFeature =
  /**
   * Asking the company brain from the web. Its own feature so this cost can be
   * quoted on its own.
   */
  | "context_ask"
  /**
   * In-app chat, one row per agent run (`ai-agent.service`).
   */
  | "agent_completion"
  /** Connector → KG distillation. */
  | "connector_distill"
  /** Contradiction detection over the graph. */
  | "contradiction"
  /**
   * The conflict card's merge draft: two contradicting rules to one, for a person
   * to edit and confirm. A KG write: it puts a rule into the corpus, so it is in
   * the write-spend numerator (`write-spend.ts` lists it).
   *
   * Its own value rather than a fold into `contradiction`: this is authoring and
   * that is detection, and nothing on a stored row could separate them afterwards.
   */
  | "conflict_merge"
  /**
   * "Enforce this": one rule to a guardrail matcher, for a curator to edit and
   * save. Not a KG write (it produces a guardrail, never an atom), so it stays
   * out of `write-spend.ts`'s numerator.
   */
  | "guardrail_draft"
  /**
   * Knowledge-source extraction: a source's content to atoms. A KG write, so it
   * counts toward write spend. Stored rows written before this tag was
   * narrowed to extraction only are still counted as write spend.
   */
  | "intelligence"
  /**
   * Cross-encoder rerank of a recall candidate set. A KG read: it reorders
   * atoms that already exist and writes nothing back, so it stays out of the
   * write-spend numerator (like `kg_embed_query`).
   *
   * Billed per turn, not per capture: it fires on the serving path, so its spend
   * tracks how much the product is used. It is off by default (`KG_RERANK_MODE`),
   * so a nonzero total means someone turned it on.
   */
  | "kg_rerank"
  /**
   * Embeddings, split into four values rather than one `embedding`. The
   * cost-per-cited-atom number divides KG write spend by cited atoms, so folding
   * recall queries into that numerator would bill a read as a write. The split
   * must exist at write time because nothing on a stored row can recover it later.
   */
  /** Atom bodies to stored vectors. A KG write, in the write-spend numerator. */
  | "kg_embed_write"
  /**
   * An atom's help kind, labelled once by the sweep. A derived value written onto
   * the atom, like its vector, so a KG write.
   */
  | "kg_label"
  /**
   * One read of a reply a person typed to their agent, writing the standing rule
   * in it. A KG write when it fires, so it counts toward write spend.
   */
  | "correction_rule"
  /** A recall query to its vector. A KG read, not in the write-spend numerator. */
  | "kg_embed_query"
  /** Contradiction detector's semantic candidate pool. */
  | "contradiction_embed";


/**
 * The meter context threaded through a chokepoint call.
 * `userId` is the human initiator, or a resolved system/virtual actor for
 * background ops.
 */
export interface MeterContext {
  workspaceId: string;
  userId: string;
  feature: MeterFeature;
  /** Optional scoping of the call. */
  conversationId?: string;
  spaceId?: string;
  requestId?: string;
  /** Extra metadata about the call. */
  metadata?: Record<string, unknown>;
}


/**
 * A call the spend gate is asked about before it runs.
 */
export interface SpendGateCall {
  workspaceId: string;
  /** The person the call is counted against, when the caller names one. */
  userId?: string;
  /** The `TokenUsage.operation` the call will be recorded under. */
  operation?: string;
  /**
   * A chat turn that finishes a question already asked: a cut-off answer
   * resumed. Spend caps still apply; a question count does not refuse it.
   */
  followUp?: boolean;
}


/** Nothing caps spend on this machine, so every call may run. */
export function checkSpendGate(_call: SpendGateCall | undefined): Promise<void> {
  return Promise.resolve();
}

/** No spend gate runs on this machine, so no error is one of its refusals. */
export function isSpendGateRefusal(_error: unknown): boolean {
  return false;
}
