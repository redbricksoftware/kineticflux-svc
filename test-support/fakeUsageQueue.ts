/** The `usage-retry` queue for specs of the run-events consumer. `llm` and `connector` get the body of each job. */
export function fakeUsageQueue() {
  const llm = jest.fn<void, [Record<string, unknown>]>();
  const connector = jest.fn<void, [Record<string, unknown>]>();
  const addBulk = jest.fn((jobs: Array<{ name: string; data: { type: string; body: Record<string, unknown>; eventSeq?: string }; opts: unknown }>) => {
    for (const { data } of jobs) (data.type === 'llm' ? llm : connector)(data.body);
    return Promise.resolve([]);
  });
  return { addBulk, llm, connector };
}
