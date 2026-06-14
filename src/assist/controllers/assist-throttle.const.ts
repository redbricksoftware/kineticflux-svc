// 20 streaming calls per minute per IP. Each call spawns a new Anthropic SDK
// stream that may run up to 12 dispatch-loop iterations with max_tokens:4096 —
// an uncapped endpoint is a direct path to platform API-key exhaustion. Sec H1.
export const ASSIST_STREAM_THROTTLE = { default: { ttl: 60_000, limit: 20 } } as const;
