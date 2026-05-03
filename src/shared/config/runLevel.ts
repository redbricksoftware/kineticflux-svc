export const envRunLevel = (process.env.RUN_LEVEL ?? '').toUpperCase();
export const runLevel: 'LOCAL' | 'DEBUG' | 'PROD' =
  envRunLevel === 'LOCAL'
    ? 'LOCAL'
    : envRunLevel === 'DEBUG'
      ? 'DEBUG'
      : 'PROD';
export const isProd = runLevel === 'PROD';
