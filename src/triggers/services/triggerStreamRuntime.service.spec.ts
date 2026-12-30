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
  const alerts = { create: jest.fn().mockResolvedValue({}) };
  const coordinator = new ShutdownCoordinator();
  const runtime = new TriggerStreamRuntime(triggersRead as never, connectorInternal as never, ingest as never, coordinator, { subscribe: jest.fn(() => ({ unsubscribe: jest.fn() })) } as never, alerts as never);
  return { alerts, coordinator, qb, triggersRead, connectorInternal, ingest, runtime };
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
  it('folds triggerId and organizationId into the stream-function config, alongside — not replacing — the authored config', async () => {
    const { runtime } = makeDeps();
    const fn = jest.fn().mockResolvedValue(makeSession());
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    const [cfg] = fn.mock.calls[0] as [{ vendor: string; componentName: string; config: Record<string, unknown> }];
    // organizationId: the runner gives each organization its own share of the reply memory.
    expect(cfg.config).toEqual({ ...ROW.trigger_config, triggerId: ROW.trigger_triggerId, organizationId: ROW.trigger_organizationId });
  });

  it('names the owner of the trigger, whatever the authored config says', async () => {
    const { runtime } = makeDeps([{ ...ROW, trigger_config: { ...ROW.trigger_config, organizationId: 'org-of-somebody-else' } }] as never);
    const fn = jest.fn().mockResolvedValue(makeSession());
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    expect((fn.mock.calls[0] as [{ config: Record<string, unknown> }])[0].config['organizationId']).toBe('org-1');
  });

  it('stores the position of a refused message before the stream goes on, and fails if it cannot', async () => {
    const { runtime, alerts, ingest } = makeDeps();
    const fn = jest.fn().mockResolvedValue(makeSession());
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    await runtime.reconcile();
    const { onRefused } = (fn.mock.calls[0] as [unknown, unknown, { onRefused: (m: object, reason: string) => Promise<void> }])[2];
    const message = { id: 't-3-42', body: undefined, metadata: { topic: 't', partition: '3', offset: '42' } };

    let stored!: () => void;
    alerts.create.mockReturnValueOnce(new Promise<void>((resolve) => (stored = resolve)));
    let isDone = false;
    const refused = onRefused(message, 'It is too large.').then(() => (isDone = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(isDone).toBe(false);
    stored();
    await refused;
    expect(alerts.create).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-1', sourceId: 'trg-1', entry: 'Topic t, partition 3, offset 42: It is too large.' }));
    expect(ingest.ingest).not.toHaveBeenCalled();

    alerts.create.mockRejectedValueOnce(new Error('no database'));
    await expect(onRefused(message, 'It is too large.')).rejects.toThrow('no database');

    // The next session gets the message again, and reports it.
    await runtime.stopAll();
    alerts.create.mockClear();
    await expect(onRefused(message, 'It is too large.')).rejects.toThrow('The stream session was stopped');
    expect(alerts.create).not.toHaveBeenCalled();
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
    const { runtime } = makeDeps(['trg-1', 'trg-2', 'trg-3'].map((id) => ({ ...ROW, trigger_triggerId: id })));
    const sessions = [makeSession(), makeSession()];
    const started: Array<(s: StreamSession) => void> = [];
    const fn = jest.fn().mockImplementation(() => new Promise<StreamSession>((resolve) => started.push(resolve)));
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    const reconciling = runtime.reconcile();
    while (fn.mock.calls.length < 2) await new Promise((resolve) => setImmediate(resolve));

    await runtime.stopAll();
    started.forEach((resolve, i) => resolve(sessions[i]));
    await reconciling;

    for (const session of sessions) expect(session.stop).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledTimes(2); // the third had to wait for a place
  });

  it('starts nothing when the shutdown comes while the triggers are being loaded', async () => {
    const { runtime, qb } = makeDeps();
    let loaded!: (rows: unknown[]) => void;
    qb.getRawMany.mockReturnValue(new Promise((resolve) => (loaded = resolve)));
    const fn = jest.fn().mockResolvedValue(makeSession());
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    const reconciling = runtime.reconcile();
    await runtime.stopAll();
    loaded([ROW]);
    await reconciling;
    expect(fn).not.toHaveBeenCalled();
  });

  it('stops every session with the consumers — while the run queues a message needs are still open', async () => {
    const { runtime, coordinator } = makeDeps();
    const session = makeSession();
    const fn = jest.fn().mockResolvedValue(session);
    runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
    runtime.onApplicationBootstrap();
    while (fn.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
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
      void runtime.reconcile();
      await jest.advanceTimersByTimeAsync(20_000); // first the old one gets its time to leave
      failLate(new Error('connect timeout'));
      await jest.advanceTimersByTimeAsync(120_000);
      await runtime.reconcile();
      expect(fn).toHaveBeenCalledTimes(2);
      await runtime.stopAll();
      expect(replacement.stop).toHaveBeenCalledTimes(1);
    });
  });

  // Runner-180 follow-up: starts ran one after another, so 100 dead brokers delayed
  // every organization, and the start of the replica, by 25 minutes.
  describe('many brokers, some of them dead', () => {
    type Call = { config: { triggerId: string } };
    const row = (trigger: string, org: string) => ({ ...ROW, trigger_triggerId: trigger, trigger_organizationId: org });
    const idOf = (call: unknown[]) => (call[0] as Call).config.triggerId;
    const never = () => new Promise<StreamSession>(() => undefined);
    const settle = () => jest.advanceTimersByTimeAsync(0);
    beforeEach(() => jest.useFakeTimers());

    it('one organization with a hundred dead ones does not delay the others at all', async () => {
      const { runtime } = makeDeps([...Array.from({ length: 100 }, (_, i) => row(`dead-${i}`, 'org-dead')), row('ok', 'org-ok')]);
      const fn = jest.fn((c: Call) => (c.config.triggerId === 'ok' ? Promise.resolve(makeSession()) : never()));
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn as never);
      void runtime.reconcile();
      await settle();
      expect(fn.mock.calls.map(idOf)).toEqual(['dead-0', 'dead-1', 'ok']);
    });

    it('starts ten at a time, and none waits for a dead one for more than 15 s', async () => {
      const { runtime } = makeDeps(Array.from({ length: 25 }, (_, i) => row(`t-${i}`, `org-${i}`)));
      const fn = jest.fn(never);
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
      void runtime.reconcile();
      await settle();
      expect(fn).toHaveBeenCalledTimes(10);
      await jest.advanceTimersByTimeAsync(15_000);
      expect(fn).toHaveBeenCalledTimes(20);
      await jest.advanceTimersByTimeAsync(15_000);
      expect(fn).toHaveBeenCalledTimes(25);
    });

    it('does not hold up the start of the replica', async () => {
      const { runtime } = makeDeps();
      runtime.registerStreamFunction('kafka', 'kafka-consume', jest.fn(never));
      // Nest would await a returned promise before the replica listens.
      expect(runtime.onApplicationBootstrap()).toBeUndefined();
      await runtime.stopAll();
    });

    it('lets one that was not tried yet pass a failed one that waited longer', async () => {
      const { runtime, qb } = makeDeps([row('failed', 'org-1')]);
      const fn = jest.fn((c: Call) => (c.config.triggerId === 'failed' ? Promise.reject(new Error('refused')) : never()));
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn as never);
      await runtime.reconcile();
      const rows = [row('failed', 'org-1'), row('slow-1', 'org-1'), row('slow-2', 'org-1')];
      qb.getRawMany.mockResolvedValue(rows);
      void runtime.reconcile(); // takes both places of the organization for 15 s
      await settle();
      qb.getRawMany.mockResolvedValue([...rows, row('new', 'org-1')]);
      await jest.advanceTimersByTimeAsync(14_000); // the backoff is over: 'failed' waits for a place, then 'new'
      expect(fn.mock.calls.map(idOf)).toEqual(['failed', 'slow-1', 'slow-2']);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(fn.mock.calls.map(idOf)).toEqual(['failed', 'slow-1', 'slow-2', 'new', 'failed']);
      await runtime.stopAll();
    });

    it('retries a start that never returned, behind those that were not tried yet', async () => {
      const { runtime, qb } = makeDeps([row('dead', 'org-1')]);
      const fn = jest.fn((_c: Call, _cr: unknown, _o: { signal: AbortSignal }) => never());
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn as never);
      void runtime.reconcile();
      await jest.advanceTimersByTimeAsync(59_000);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn.mock.calls[0][2].signal.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(fn.mock.calls[0][2].signal.aborted).toBe(true);
      qb.getRawMany.mockResolvedValue([row('dead', 'org-1'), row('new-1', 'org-1'), row('new-2', 'org-1')]);
      await jest.advanceTimersByTimeAsync(10_000); // the first backoff; until 75 s the old start may still leave
      expect(fn.mock.calls.map(idOf)).toEqual(['dead', 'new-1', 'new-2']);
      await jest.advanceTimersByTimeAsync(15_000);
      expect(fn.mock.calls.map(idOf)).toEqual(['dead', 'new-1', 'new-2', 'dead']);
      await runtime.stopAll();
    });
  });

  describe('a start whose trigger is stopped, disabled or suspended meanwhile', () => {
    type Opts = { signal: AbortSignal; onMessage: (m: { id: string; body: unknown }) => Promise<void> };
    beforeEach(() => jest.useFakeTimers());

    it('does not come alive: its session is stopped when it arrives, and its messages are refused', async () => {
      const { runtime, qb, ingest } = makeDeps();
      let arrive!: (s: StreamSession) => void;
      const fn = jest.fn((_c: unknown, _cr: unknown, _o: Opts) => new Promise<StreamSession>((resolve) => (arrive = resolve)));
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
      void runtime.reconcile();
      await jest.advanceTimersByTimeAsync(1_000);
      qb.getRawMany.mockResolvedValue([]); // what a disabled trigger and a suspended organization look like
      void runtime.reconcile();
      await jest.advanceTimersByTimeAsync(0);
      const opts = fn.mock.calls[0][2];
      expect(opts.signal.aborted).toBe(true);
      const late = makeSession();
      arrive(late);
      await jest.advanceTimersByTimeAsync(0);
      expect(late.stop).toHaveBeenCalledTimes(1);
      await expect(opts.onMessage({ id: 'm', body: {} })).rejects.toThrow('stopped');
      expect(ingest.ingest).not.toHaveBeenCalled();
    });

    it('is not started at all while it still waits for its credentials or for a place', async () => {
      const { runtime, qb, connectorInternal } = makeDeps(['a', 'b', 'c'].map((id) => ({ ...ROW, trigger_triggerId: id })));
      let resolved!: (c: unknown) => void;
      connectorInternal.resolveCredentialsEnvelope.mockReturnValue(new Promise((resolve) => (resolved = resolve)));
      const fn = jest.fn().mockResolvedValue(makeSession());
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
      void runtime.reconcile();
      await jest.advanceTimersByTimeAsync(0);
      qb.getRawMany.mockResolvedValue([]);
      void runtime.reconcile();
      await jest.advanceTimersByTimeAsync(0);
      resolved({});
      await jest.advanceTimersByTimeAsync(60_000);
      expect(fn).not.toHaveBeenCalled();
    });

    it('never runs twice: the new configuration starts when the old session has left', async () => {
      const { runtime, qb } = makeDeps();
      let left!: () => void;
      const old = { ...makeSession(), stop: jest.fn(() => new Promise<void>((resolve) => (left = resolve))) };
      const fn = jest.fn().mockResolvedValueOnce(old).mockResolvedValue(makeSession());
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
      await runtime.reconcile();
      // Disabled and enabled again, changed, and swept in between.
      qb.getRawMany.mockResolvedValueOnce([]);
      void runtime.reconcile();
      await jest.advanceTimersByTimeAsync(1_000);
      qb.getRawMany.mockResolvedValue([{ ...ROW, trigger_config: { ...ROW.trigger_config, topic: 't2' } }]);
      void runtime.reconcile();
      await jest.advanceTimersByTimeAsync(1_000);
      void runtime.reconcile();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(old.stop).toHaveBeenCalledTimes(1);
      expect(fn).toHaveBeenCalledTimes(1);
      left();
      await jest.advanceTimersByTimeAsync(0);
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it('refuses what a given-up start still delivers after the retry took over', async () => {
      const { runtime, ingest } = makeDeps();
      const arrive: Array<(s: StreamSession) => void> = [];
      const fn = jest.fn((_c: unknown, _cr: unknown, _o: Opts) => new Promise<StreamSession>((resolve) => arrive.push(resolve)));
      runtime.registerStreamFunction('kafka', 'kafka-consume', fn);
      void runtime.reconcile();
      await jest.advanceTimersByTimeAsync(90_000);
      expect(fn).toHaveBeenCalledTimes(2);
      const [first, second] = [makeSession(), makeSession()];
      arrive[1](second);
      arrive[0](first);
      await jest.advanceTimersByTimeAsync(0);
      expect(first.stop).toHaveBeenCalledTimes(1);
      expect(second.stop).not.toHaveBeenCalled();
      await expect(fn.mock.calls[0][2].onMessage({ id: 'm', body: {} })).rejects.toThrow('stopped');
      await fn.mock.calls[1][2].onMessage({ id: 'm', body: {} });
      expect(ingest.ingest).toHaveBeenCalledTimes(1);
      await runtime.stopAll();
    });
  });
});
