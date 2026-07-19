/** Discriminates how a dropped_llm_usage_records row came to exist. */
export enum DroppedUsageSourceENUM {
  /** Runner emitted the drop (empty provider/model past the compile-time guard). */
  RUNNER_DROP = 'RUNNER_DROP',
  /** token-svc permanently rejected a well-formed billing submission (e.g. uncatalogued model). */
  TOKEN_SVC_REJECT = 'TOKEN_SVC_REJECT',
}
