/** The unit tests need no service. One that opens a connection must not find those of the developer. */
describe('the services in the unit tests', () => {
  it.each(['REDIS_URL', 'STREAM_REDIS_URL', 'HEALTH_REDIS_URL', 'FANOUT_REDIS_URL', 'VAULT_ADDR', 'TOKEN_SVC_BASE_URL', 'EVAL_SVC_BASE_URL', 'SVC_INTERNAL_URL'])('%s leads nowhere', (name) => {
    expect(process.env[name]).toMatch(/^(http|redis):\/\/([a-z-]+\.invalid|127\.0\.0\.1:9)$/);
  });

  it('nor does the database, for writing and for reading', () => {
    const { DB_HOST, DB_PORT, DB_READ_HOST, DB_READ_PORT } = process.env;
    expect([DB_HOST, DB_PORT, DB_READ_HOST, DB_READ_PORT]).toEqual(['127.0.0.1', '9', '127.0.0.1', '9']);
  });
});
