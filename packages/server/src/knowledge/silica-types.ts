/**
 * What Layman reads of Silica's answers. Copied by hand from Silica's
 * `packages/core/src/model.ts` (`Verdict`, `StoreUpdate`, `RecipeOp`, `LookupFact`, `LookupGap`,
 * `Coverage`) and `packages/mcp-server/src/server.ts` (`lookupOutput`, the shape the MCP tool
 * returns) at Silica commit 3ff3e93. This is another project's output: every field may be absent,
 * and the code that reads it checks before it trusts.
 */

export interface SilicaVerdict {
  /** `re-derived` | `unchanged` | `terms-present` | `attested` | `unverified`. */
  level?: string;
  /** True only for `re-derived` and `unchanged`. */
  verified?: boolean;
  /** `drifted`, `stale`, `source-unreachable`, … */
  problem?: string;
  /** One plain sentence, including what was not checked. */
  detail?: string;
  source?: { id?: string; resource?: string; rev?: string };
  checkedAt?: string;
  cached?: boolean;
}

/** One step a client performs to make a store change. Paths are relative to the store's root. */
export type SilicaRecipeOp =
  | { op: 'create_branch'; branch?: string; from?: string }
  | { op: 'create_or_update_file'; branch?: string; path?: string; content?: string; message?: string }
  | { op: 'create_pull_request'; head?: string; base?: string; title?: string; body?: string }
  | { op?: string; [key: string]: unknown };

export interface SilicaStoreUpdate {
  /** `recipe` is the only one a Layman store gives (its write mode). */
  status?: string;
  detail?: string;
  recipe?: SilicaRecipeOp[];
}

export interface SilicaFact {
  /** `<concept>#<fact id>`. */
  key?: string;
  title?: string;
  value?: string;
  verdict?: SilicaVerdict;
  storeUpdate?: SilicaStoreUpdate;
}

export interface SilicaGap {
  key?: string;
  title?: string;
  state?: string;
  verdict?: SilicaVerdict;
}

/** `silica_lookup`'s structured result. */
export interface SilicaLookup {
  coverage?: 'covered' | 'partial' | 'not-covered';
  summary?: string;
  stores?: Array<{ id?: string; revision?: string; coverage?: string; facts?: number }>;
  facts?: SilicaFact[];
  gaps?: SilicaGap[];
  /** Present when the answer was longer than the service's `--max-output` and was cut. */
  truncated?: { note?: string; omitted?: Record<string, number> };
}

/**
 * `silica_verify { keys }`'s structured result (Silica's `verifyKeys`, `packages/mcp-server/src/server.ts`,
 * checked at Silica commit 1283fb2): each fact checked now, without its value, and the keys the store
 * no longer has.
 */
export interface SilicaVerifyKeys {
  facts?: Array<{ key?: string; title?: string; verdict?: SilicaVerdict; ok?: boolean }>;
  unknown?: string[];
}

/** `silica_status`'s structured result, the part Layman reads. */
export interface SilicaStatus {
  stores?: Array<{ id?: string; state?: string; revision?: string; errors?: number; warnings?: number; problem?: string }>;
}
