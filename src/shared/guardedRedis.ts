import { createHash } from 'node:crypto';
import { Redis, type Command, type RedisOptions } from 'ioredis';

/**
 * The connection was lost before the answer came: the command may have run, or not.
 *
 * It carries ioredis's own message for a closed connection, by which BullMQ tells a lost
 * connection from a failure, and tries again by itself where that is right.
 */
export class UnclearOutcomeError extends Error {
  constructor(readonly command: string) {
    super('Connection is closed.');
    this.name = 'UnclearOutcomeError';
  }
}

/**
 * Commands that may run twice, because twice leaves the same state as once. Everything
 * else is not sent again after a lost connection (runner-185-01): a second INCR counts
 * twice, a second XADD is a second entry, and a second SET NX answers "somebody else has
 * it" about our own first one. A command that is not listed counts as unsafe.
 *
 * PUBLISH: a cancel or a cache eviction that arrives twice does no harm, one that never
 * arrives does.
 */
const REPEATABLE_COMMANDS: ReadonlySet<string> = new Set([
  // reads
  'get',
  'mget',
  'exists',
  'ttl',
  'pttl',
  'type',
  'strlen',
  'getrange',
  'hget',
  'hmget',
  'hgetall',
  'hlen',
  'hkeys',
  'hexists',
  'llen',
  'lrange',
  'scard',
  'smembers',
  'sismember',
  'zcard',
  'zcount',
  'zrange',
  'zrangebyscore',
  'zrevrange',
  'zscore',
  'zrank',
  'scan',
  'hscan',
  'sscan',
  'zscan',
  'xlen',
  'xrange',
  'xrevrange',
  'xread',
  'xpending',
  'xinfo',
  'time',
  'info',
  'ping',
  'echo',
  'dbsize',
  // the same value again
  'del',
  'unlink',
  'expire',
  'getex',
  'pexpire',
  'pexpireat',
  'expireat',
  'persist',
  'hset',
  'hmset',
  'hdel',
  'sadd',
  'srem',
  'zrem',
  'zremrangebyscore',
  'xack',
  'xdel',
  'xtrim',
  'xgroup',
  'publish',
  // the connection itself
  'auth',
  'hello',
  'select',
  'client',
  'readonly',
  'quit',
  'script',
  'subscribe',
  'unsubscribe',
  'psubscribe',
  'punsubscribe',
  'ssubscribe',
  'sunsubscribe',
]);

/**
 * BullMQ's scripts that may run twice. Not here, on purpose, are those that hand out a
 * job (`moveToActive`, and `moveToFinished` and `moveToDelayed` with the next one): run
 * again, they would hand out another, and the first would be nobody's. It comes back
 * when its lock runs out, see bullWorkerOptions.ts.
 *
 * The add scripts are here because a second job does no harm in any of our queues: a run
 * is claimed in Postgres by one job only, a usage report has an idempotency key, and the
 * others have a job id of their own.
 */
const REPEATABLE_SCRIPTS: ReadonlySet<string> = new Set([
  'addStandardJob',
  'addDelayedJob',
  'addPrioritizedJob',
  'addRepeatableJob',
  'addJobScheduler',
  'updateJobScheduler',
  'updateRepeatableJobMillis',
  'extendLock',
  'extendLocks',
  'releaseLock',
  'moveStalledJobsToWait',
  'pause',
  'updateData',
  'updateProgress',
  'removeJob',
  'removeRepeatable',
  'removeJobScheduler',
  'getCounts',
  'getCountsPerPriority',
  'getDependencyCounts',
  'getJobScheduler',
  'getJobs',
  'getMetrics',
  'getRanges',
  'getRateLimitTtl',
  'getState',
  'getStateV2',
  'isFinished',
  'isJobInList',
  'isMaxed',
  'paginate',
]);

type CommandText = Pick<Command, 'name' | 'args'>;

function mayRepeat(command: Command, scripts: ReadonlyMap<string, string>): boolean {
  // Half of a transaction or pipeline is not what was asked for.
  if (command.inTransaction || command.pipelineIndex !== undefined) return false;
  return isRepeatable(command, scripts);
}

function isRepeatable(command: CommandText, scripts: ReadonlyMap<string, string>): boolean {
  const name = command.name.toLowerCase();
  const args = command.args.map((a) => (Buffer.isBuffer(a) ? '' : String(a)));
  switch (name) {
    case 'eval':
    case 'evalsha': {
      const sha = name === 'eval' ? sha1(args[0] ?? '') : (args[0] ?? '');
      return REPEATABLE_SCRIPTS.has(scripts.get(sha) ?? '');
    }
    case 'set':
      return !args.slice(2).some((a) => /^(nx|get)$/i.test(a));
    case 'zadd':
      return !args.some((a) => /^incr$/i.test(a));
    case 'xadd':
      // Whoever reads the entry can tell by this id that it is there twice.
      return args.at(-2) === 'id';
    default:
      return REPEATABLE_COMMANDS.has(name);
  }
}

const HANDSHAKE: ReadonlySet<string> = new Set(['auth', 'hello', 'select', 'client', 'info', 'readonly']);

/** What changes the channels of a connection. */
const CHANNEL_COMMANDS: ReadonlySet<string> = new Set(['subscribe', 'unsubscribe', 'psubscribe', 'punsubscribe', 'ssubscribe', 'sunsubscribe']);

const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');

/** Until the address leads to the new primary, a client looks for it at most this often. */
export const LEAVE_REPLICA_EVERY_MS = 1_000;

/**
 * An ioredis client that notices a dead connection, and repeats after it only what may
 * be repeated. The runner has the same class (`src/worker/guardedRedis.ts`): keep them alike.
 *
 * ioredis has an option for each half, and neither can be used. `socketTimeout` is one
 * timer, so it also fires when our own process was busy and could not read the answer
 * that was there. And with `autoResendUnfulfilledCommands: false` ioredis 5.11.1 drops
 * the unanswered commands without telling their callers, who then wait for good.
 *
 * `socketTimeout` here means: so long without a byte while an answer is due, counting
 * only time in which we could listen. It has to be longer than the longest blocking read.
 *
 * It also leaves a server that has become a replica (svc-918-01): after a failover the old
 * primary may stay reachable, and every write to it would fail for as long as the
 * connection lives. The address is looked up anew for the next one.
 */
export class GuardedRedis extends Redis {
  readonly silenceLimitMs: number | undefined;
  /** Commands that were written to a socket once. */
  private readonly sent = new WeakSet<Command>();
  /** Commands whose callers have been told that they failed; `noted`: those we watch for it. */
  private readonly rejected = new WeakSet<Command>();
  private readonly noted = new WeakSet<Command>();
  /** SHA1 of a script → the name it was defined with, without BullMQ's version. */
  private readonly scriptNames = new Map<string, string>();

  constructor(url: string | undefined, { socketTimeout, ...given }: RedisOptions) {
    // Without the ready check, ioredis 5.11.1 calls a client ready when its own CLIENT
    // SETINFO is settled, on whatever connection that was sent. With a `commandTimeout`
    // that also happens while it waits for the next connection, and as it is "ready", it
    // then makes none any more (svc-913-01).
    // `this` is not there before super().
    const refused: { answer?: (err: Error) => boolean | 1 | 2 } = {};
    const options: RedisOptions = { ...given, enableReadyCheck: true, reconnectOnError: (err) => refused.answer?.(err) ?? false };
    if (url === undefined) super(options);
    else super(url, options);
    this.silenceLimitMs = socketTimeout;
    refused.answer = this.leaveReplica();
    this.keepEarlyCommands();
    if (socketTimeout !== undefined) this.watchSilence(socketTimeout);
  }

  override duplicate(override?: Partial<RedisOptions>): Redis {
    return new GuardedRedis(undefined, {
      ...this.options,
      ...(this.silenceLimitMs === undefined ? {} : { socketTimeout: this.silenceLimitMs }),
      ...override,
    });
  }

  override defineCommand(name: string, definition: { lua: string; numberOfKeys?: number; readOnly?: boolean }): void {
    this.scriptNames.set(sha1(definition.lua), name.split(':')[0] ?? name);
    super.defineCommand(name, definition);
  }

  /**
   * ioredis calls this again, with the same command, for each one left unanswered, and
   * for each one that had to wait for a connection.
   */
  override sendCommand(...[command, stream]: Parameters<Redis['sendCommand']>): unknown {
    const again = this.sent.has(command);
    // One that timed out while it waited: its caller has been told that it failed.
    if ((again || this.rejected.has(command)) && !mayRepeat(command, this.scriptNames)) {
      command.reject(new UnclearOutcomeError(command.name));
      return command.promise;
    }
    if (!again) this.noteRejection(command);
    if (this.status === 'connect' && CHANNEL_COMMANDS.has(command.name.toLowerCase())) return this.queueUntilReady(command, stream);
    const result = super.sendCommand(command, stream);
    if (this.commandQueue.peekBack()?.command === command) this.sent.add(command);
    return result;
  }

  /**
   * ioredis sends SUBSCRIBE as soon as the connection stands, before its own INFO. The
   * connection is in subscriber mode then, where ioredis refuses that INFO, so it connects
   * anew, and it only takes along the channels of a connection that was ready: the new one
   * was confirmed and is gone (runner-213-01, svc-932-01). An early UNSUBSCRIBE is undone
   * when ioredis restores the channels of the lost connection.
   *
   * So all of them wait, in their order, where every other command waits: in ioredis's
   * offline queue. It is emptied after those channels are restored, it outlives further
   * losses, and `maxRetriesPerRequest` and `commandTimeout` count as for the others.
   */
  private queueUntilReady(command: Command, stream: Parameters<Redis['sendCommand']>[1]): unknown {
    if (!this.options.enableOfflineQueue) {
      command.reject(new Error("Stream isn't writeable and enableOfflineQueue options is false"));
      return command.promise;
    }
    if (typeof this.options.commandTimeout === 'number') command.setTimeout(this.options.commandTimeout);
    const { offlineQueue } = this as unknown as { offlineQueue: Redis['commandQueue'] };
    offlineQueue.push({ command, stream, select: this.condition?.select ?? 0 } as Parameters<typeof offlineQueue.push>[0]);
    return command.promise;
  }

  /** 1: connect anew, and tell the caller of the refusal. 2: connect anew, and send the command again. */
  private leaveReplica(): (err: Error) => boolean | 1 | 2 {
    let leaving = false;
    let leftAt = 0;
    this.on('ready', () => (leaving = false));
    return (err) => {
      // Inside a script it is `-READONLY …` after other words, before Redis 7.
      if (!/(^|\s-)READONLY\b/.test(err.message)) return false;
      if (!leaving && Date.now() - leftAt < LEAVE_REPLICA_EVERY_MS) return false;
      if (!leaving) leftAt = Date.now();
      leaving = true;
      const { command } = err as Error & { command?: CommandText };
      return command && isRepeatable(command, this.scriptNames) ? 2 : 1;
    };
  }

  private noteRejection(command: Command): void {
    if (this.noted.has(command)) return;
    this.noted.add(command);
    const reject = command.reject;
    command.reject = (error) => {
      this.rejected.add(command);
      // ioredis adds the command with all it was given, and whoever logs the error shows it:
      // of AUTH that is the password, of a write the data (svc-975-01).
      const about = (error as Error & { command?: { name: string; args?: unknown } }).command;
      if (about) delete about.args;
      reject(error);
    };
  }

  /**
   * ioredis sends some commands (PUBLISH, MULTI) before it calls the
   * connection ready. When that one is lost first, it forgets them, and their callers
   * would wait for good.
   */
  private keepEarlyCommands(): void {
    let ready = false;
    this.on('ready', () => (ready = true));
    this.on('close', () => {
      const wasReady = ready;
      ready = false;
      if (wasReady) return;
      for (let item = this.commandQueue.shift(); item; item = this.commandQueue.shift()) {
        const command = item.command as Command;
        // What ioredis itself says on a new connection is of no use on the next.
        if (!HANDSHAKE.has(command.name)) this.sendCommand(command);
      }
    });
  }

  private watchSilence(limitMs: number): void {
    const tickMs = Math.min(1_000, limitMs / 5);
    let last = Date.now();
    let silentMs = 0;
    let seen: { socket: unknown; bytes: number } | null = null;
    const timer = setInterval(() => {
      if (this.status === 'end') return clearInterval(timer);
      const now = Date.now();
      // A late tick means that we were busy. Whatever came meanwhile is read after it.
      const listenedMs = Math.min(now - last, 2 * tickMs);
      last = now;
      const socket = this.stream as typeof this.stream | undefined;
      if (!socket || socket.destroyed || socket.connecting) {
        seen = null;
        return;
      }
      if (seen?.socket !== socket || seen.bytes !== socket.bytesRead || this.commandQueue.length === 0) {
        seen = { socket, bytes: socket.bytesRead };
        silentMs = 0;
        return;
      }
      silentMs += listenedMs;
      if (silentMs >= limitMs) socket.destroy(new Error(`Socket timeout. An answer was due, but nothing came in ${limitMs}ms.`));
    }, tickMs);
    timer.unref();
  }
}
