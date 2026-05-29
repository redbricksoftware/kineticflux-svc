import { buildRefreshTokenStrategyOptions } from './refreshToken.strategy.js';

describe('RefreshTokenStrategy options', () => {
  it('pins HS256 as the only accepted verification algorithm (G13)', () => {
    const opts = buildRefreshTokenStrategyOptions('test-secret');
    expect(opts.algorithms).toEqual(['HS256']);
    expect(opts.ignoreExpiration).toBe(false);
    expect(opts.secretOrKey).toBe('test-secret');
    expect(opts.passReqToCallback).toBe(true);
  });
});
