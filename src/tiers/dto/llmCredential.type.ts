/**
 * Platform LLM credential contract — mirrors assist/llm/types.ts LlmCredential
 * but lives here for tier isolation. Discriminated union: api_key (Anthropic/OpenAI)
 * or aws (Bedrock). Never persisted; resolved JIT and forwarded only to cloud workers.
 */
export type LlmCredential =
  | { kind: 'api_key'; apiKey: string; baseUrl: string | null }
  | { kind: 'aws'; region: string; accessKeyId?: string; secretAccessKey?: string; sessionToken?: string; roleArn?: string };
