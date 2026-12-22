import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { Injectable, Logger, type BeforeApplicationShutdown, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { ShutdownCoordinator } from './shutdownCoordinator.js';

/**
 * How long requests still being served get to finish once the server stops
 * accepting new ones. With `SHUTDOWN_BUDGET_MS` before it and
 * `PRODUCER_PHASE_MIN_MS` after it, a shutdown stays inside a 30s grace period.
 */
export const HTTP_DRAIN_MS = 10_000;

const SWEEP_INTERVAL_MS = 250;

/**
 * SHUTDOWN-DRAIN-HANG: bounds the HTTP half of `app.close()`.
 *
 * Between the two shutdown phases Nest calls `httpServer.close()` and waits for
 * every open response, with no limit. One browser tab holding a live event
 * stream is enough to keep a pod in Terminating until it is killed — and the
 * producer phase behind it then never runs.
 *
 *  - Live streams (`GET` + `text/event-stream`) never finish by themselves, so
 *    they are dropped at once. To the handler that is an ordinary client
 *    disconnect, and `EventSource` reconnects to another pod.
 *  - Everything else, including `POST`ed assist turns that stream their answer,
 *    is finite work and gets `HTTP_DRAIN_MS`.
 */
@Injectable()
export class HttpDrainGuard implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly logger = new Logger(HttpDrainGuard.name);
  private readonly open = new Map<ServerResponse, IncomingMessage>();
  private sweepTimer: NodeJS.Timeout | undefined;
  private deadlineTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly coordinator: ShutdownCoordinator,
  ) {}

  onApplicationBootstrap(): void {
    // Prepended so the response is tracked before the router can answer it.
    this.server()?.prependListener('request', (req: IncomingMessage, res: ServerResponse) => {
      this.open.set(res, req);
      res.once('close', () => this.open.delete(res));
    });
  }

  async beforeApplicationShutdown(): Promise<void> {
    const server = this.server();
    if (!server) return;
    // Streams stay up until the consumers feeding them have drained.
    await this.coordinator.closePhase('consumer');
    this.dropLiveStreams();
    // Repeated: a dropped client can reconnect here before the server stops listening.
    this.sweepTimer = setInterval(() => {
      this.dropLiveStreams();
      if (!server.listening) server.closeIdleConnections();
    }, SWEEP_INTERVAL_MS).unref();
    this.deadlineTimer = setTimeout(() => {
      this.logger.warn(`kf_shutdown_http_drain_timed_out: dropping ${this.open.size} request(s) still open after ${HTTP_DRAIN_MS}ms`);
      server.closeAllConnections();
    }, HTTP_DRAIN_MS).unref();
  }

  /** Nest reaches this only once the server has closed. */
  onApplicationShutdown(): void {
    clearInterval(this.sweepTimer);
    clearTimeout(this.deadlineTimer);
  }

  private dropLiveStreams(): void {
    for (const [res, req] of this.open) {
      const contentType = res.getHeader('content-type');
      if (req.method === 'GET' && typeof contentType === 'string' && contentType.startsWith('text/event-stream')) res.destroy();
    }
  }

  private server(): Server | undefined {
    return this.adapterHost.httpAdapter?.getHttpServer() as Server | undefined;
  }
}
