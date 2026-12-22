import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import { TriggerStreamRuntime, type StreamSession } from './triggerStreamRuntime.service.js';

const ROW = {
  trigger_triggerId: 'trg-1',
  trigger_organizationId: 'org-1',
  trigger_flowId: 'flow-1',
  trigger_vertexId: 'vx-1',
  trigger_config: { vendor: 'kafka', componentName: 'kafka-consume', topic: 't', connectorInstanceId: 'ci-1' },
};

function makeSession(): StreamSession & { stop: jest.Mock } {
  let resolveDone!: () => void;
  const done = new Promise<void>((res) => (resolveDone = res));
  return {
    stop: jest.fn().mockImplementation(() => {
      resolveDone();
      return Promise.resolve();
    }),
    done,
  };
}

function makeDeps(rows: Array<typeof ROW> = [ROW]) {
  const qb = {
    comment: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(rows),
  };
  const triggersRead = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
  const connectorInternal = { resolveCredentialsEnvelope: jest.fn().mockResolvedValue({ authType: 'KAFKA_SASL', creds: {} }) };
  const ingest = { ingest: jest.fn().mockResolvedValue('ENQUEUED') };
  const coordinator = new ShutdownCoordinator();
  const runtime = new TriggerStreamRuntime(triggersRead as never, connectorInternal as never, ingest as never, coordinator, { subscribe: jest.fn(() => ({ unsubscribe: jest.fn() })) } as never);
  return { coordinator, qb, triggersRead, connectorInternal, ingest, runtime };
}

describe('TriggerStreamRuntime', () => {
  afterEach(() => jest.useRealTimers());

  it('reconcile starts one session per enabled STREAMING trigger via the registered stream function', async () => {
    const { runtime, connectorInternal } = makeDeps();
    const session = makeSession();
    const fn = jest.fn().mockResolvedValue(session);
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(connectorInternal.resolveCredentialsEnvelope).toHaveBeenCalledWith('ci-1', 'org-1');
    const [cfg, , opts] = fn.mock.calls[0] as [Record<string, unknown>, unknown, { signal: AbortSignal }];
    expect(cfg).toMatchObject({ vendor: 'kafka', componentName: 'kafka-consume' });
    expect(opts.signal.aborted).toBe(false);
  });

  // RUN-BUG-061 svc leg — contract test pinning the wire body runner's
  // kafkaStreamFunction reads: config.config.triggerId (falls back to
  // flowId+vertexId when absent, per runner d2523773's triggerIdentity()).
  // Without this, two identically-configured triggers on different flows
  // silently share ONE kafka consumer group and split the topic's messages
  // between them.
  it('folds triggerId into the stream-function config, alongside — not replacing — the authored config', async () => {
    const { runtime } = makeDeps();
    const fn = jest.fn().mockResolvedValue(makeSession());
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    const [cfg] = fn.mock.calls[0] as [{ vendor: string; componentName: string; config: Record<string, unknown> }];
    expect(cfg.config).toEqual({ ...ROW.trigger_config, triggerId: ROW.trigger_triggerId });
  });

  it('reconcile is idempotent — an unchanged trigger keeps its session', async () => {
    const { runtime } = makeDeps();
    const fn = jest.fn().mockResolvedValue(makeSession());
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    await runtime.reconcile();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('reconcile stops sessions whose trigger disappeared', async () => {
    const { runtime, qb } = makeDeps();
    const session = makeSession();
    const fn = jest.fn().mockResolvedValue(session);
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    qb.getRawMany.mockResolvedValue([]);
    await runtime.reconcile();
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it('reconcile restarts sessions whose config changed', async () => {
    const { runtime, qb } = makeDeps();
    const s1 = makeSession();
    const s2 = makeSession();
    const fn = jest.fn().mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    qb.getRawMany.mockResolvedValue([{ ...ROW, trigger_config: { ...ROW.trigger_config, topic: 't2' } }]);
    await runtime.reconcile();
    expect(s1.stop).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('skips triggers with no registered stream function', async () => {
    const { runtime } = makeDeps();
    await expect(runtime.reconcile()).resolves.toBeUndefined();
  });

  it('routes onMessage through the ingest path with triggeredBy=STREAMING', async () => {
    const { runtime, ingest } = makeDeps();
    let captured!: (msg: { id: string; body: unknown }) => Promise<void>;
    const fn = jest.fn().mockImplementation((_c: unknown, _cr: unknown, opts: { onMessage: typeof captured }) => {
      captured = opts.onMessage;
      return Promise.resolve(makeSession());
    });
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    await captured({ id: 'm-1', body: { x: 1 } });
    expect(ingest.ingest).toHaveBeenCalledWith({ triggerId: 'trg-1', organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vx-1' }, { id: 'm-1', body: { x: 1 } }, 'STREAMING');
  });

  it('a crashed session (done rejects) is restarted after backoff via reconcile', async () => {
    jest.useFakeTimers();
    const { runtime } = makeDeps();
    let rejectDone!: (e: Error) => void;
    const crashy: StreamSession = { stop: jest.fn(), done: new Promise<void>((_r, rej) => (rejectDone = rej)) };
    const healthy = makeSession();
    const fn = jest.fn().mockResolvedValueOnce(crashy).mockResolvedValueOnce(healthy);
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    rejectDone(new Error('broker gone'));
    await Promise.resolve(); // let the rejection handler run
    await jest.advanceTimersByTimeAsync(10_000); // > base backoff (5s + jitter)
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('a pending restart backoff blocks reconcile from restarting early', async () => {
    jest.useFakeTimers();
    const { runtime } = makeDeps();
    let rejectDone!: (e: Error) => void;
    const crashy: StreamSession = { stop: jest.fn(), done: new Promise<void>((_r, rej) => (rejectDone = rej)) };
    const fn = jest.fn().mockResolvedValueOnce(crashy).mockResolvedValue(makeSession());
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    rejectDone(new Error('x'));
    await Promise.resolve();
    await runtime.reconcile(); // during backoff window
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('clears the stranded restartAttempts entry when the trigger is deleted during its backoff window', async () => {
    jest.useFakeTimers();
    const { runtime, qb } = makeDeps();
    let rejectDone!: (e: Error) => void;
    const crashy: StreamSession = { stop: jest.fn(), done: new Promise<void>((_r, rej) => (rejectDone = rej)) };
    const fn = jest.fn().mockResolvedValueOnce(crashy);
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    rejectDone(new Error('broker gone'));
    await Promise.resolve(); // let the rejection handler run scheduleRestart()
    expect((runtime as unknown as { restartAttempts: Map<string, number> }).restartAttempts.has('trg-1')).toBe(true);

    // Trigger deleted/disabled while it sits in its backoff window.
    qb.getRawMany.mockResolvedValue([]);
    await jest.advanceTimersByTimeAsync(10_000); // > base backoff (5s + jitter); fires the restart timer

    expect(fn).toHaveBeenCalledTimes(1); // never restarted — it's gone from desired
    expect((runtime as unknown as { restartAttempts: Map<string, number> }).restartAttempts.has('trg-1')).toBe(false);
  });

  it('a session still starting when shutdown stops everything is stopped too, and no further one starts', async () => {
    const { runtime } = makeDeps([ROW, { ...ROW, trigger_triggerId: 'trg-2' }]);
    const session = makeSession();
    let started: (s: StreamSession) => void = () => undefined;
    const fn = jest.fn().mockImplementation(() => new Promise<StreamSession>((resolve) => (started = resolve)));
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    const reconciling = runtime.reconcile();
    while (fn.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));

    await runtime.stopAll();
    started(session);
    await reconciling;

    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('stops every session with the consumers — while the run queues a message needs are still open', async () => {
    const { runtime, coordinator } = makeDeps();
    const session = makeSession();
    const fn = jest.fn().mockResolvedValue(session);
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.onApplicationBootstrap();
    await coordinator.beforeApplicationShutdown();
    expect(session.stop).toHaveBeenCalledTimes(1);

    // Nothing restarts afterwards.
    await runtime.reconcile();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  // One customer's broker that accepts the connection and never answers used to
  // hold the reconcile for good, and with it every other trigger on the pod.
  describe('a vendor call that never settles', () => {
    const OTHER = { ...ROW, trigger_triggerId: 'trg-2', trigger_organizationId: 'org-2' };
    const idOf = (call: unknown[]) => (call[0] as { config: { triggerId: string } }).config.triggerId;

    it('on start holds up neither the other triggers nor the next reconcile, and is not started twice', async () => {
      jest.useFakeTimers();
      const { runtime } = makeDeps([ROW, OTHER]);
      const fn = jest
        .fn()
        .mockReturnValueOnce(new Promise(() => undefined))
        .mockResolvedValue(makeSession());
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
      const reconcile = runtime.reconcile();
      await jest.advanceTimersByTimeAsync(60_000);
      await reconcile;
      await runtime.reconcile();
      expect(fn.mock.calls.map(idOf)).toEqual(['trg-1', 'trg-2']);
    });

    it('on stop does not keep the changed trigger from starting', async () => {
      jest.useFakeTimers();
      const { runtime, qb } = makeDeps();
      const old = { ...makeSession(), stop: jest.fn().mockReturnValue(new Promise(() => undefined)) };
      const fn = jest.fn().mockResolvedValueOnce(old).mockResolvedValue(makeSession());
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
      await runtime.reconcile();
      qb.getRawMany.mockResolvedValue([{ ...ROW, trigger_config: { ...ROW.trigger_config, topic: 't2' } }]);
      const reconcile = runtime.reconcile();
      await jest.advanceTimersByTimeAsync(60_000);
      await reconcile;
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it('that fails late leaves the session that replaced it alone', async () => {
      jest.useFakeTimers();
      const { runtime, qb } = makeDeps();
      let failLate!: (err: Error) => void;
      const replacement = makeSession();
      const fn = jest
        .fn()
        .mockReturnValueOnce(new Promise((_resolve, reject) => (failLate = reject)))
        .mockResolvedValue(replacement);
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
      const first = runtime.reconcile();
      await jest.advanceTimersByTimeAsync(60_000);
      await first;
      qb.getRawMany.mockResolvedValue([{ ...ROW, trigger_config: { ...ROW.trigger_config, topic: 't2' } }]);
      await runtime.reconcile();
      failLate(new Error('connect timeout'));
      await jest.advanceTimersByTimeAsync(120_000);
      await runtime.reconcile();
      expect(fn).toHaveBeenCalledTimes(2);
      await runtime.stopAll();
      expect(replacement.stop).toHaveBeenCalledTimes(1);
    });
  });
});
