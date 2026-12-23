/**
 * The runner names the API it calls, token-svc's model catalog the vendor of the model, and
 * token-svc refuses usage of a vendor it does not know. (token-svc-014-01)
 *
 * Azure, Bedrock, Mistral, Perplexity, Groq and OpenRouter are not in the catalog.
 */
const CATALOG_PROVIDER: ReadonlyMap<string, string> = new Map([
  ['gemini', 'google'],
  ['vertex-ai', 'google'],
]);

export function catalogProviderOf(provider: string): string {
  return CATALOG_PROVIDER.get(provider) ?? provider;
}
