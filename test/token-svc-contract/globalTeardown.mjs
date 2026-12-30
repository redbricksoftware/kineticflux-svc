export default async function teardown() {
  const { containers = [], children = [] } = globalThis.__TOKEN_SVC_CONTRACT ?? {};
  for (const child of children) child.kill('SIGKILL');
  await Promise.all(containers.map((container) => container.stop()));
}
