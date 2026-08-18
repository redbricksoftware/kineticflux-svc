import { AssistStreamService, SSE_HEARTBEAT_MS, SseSink, createSseSink } from './assist-stream.service.js';
import { AssistStreamEvent, AssistToolNameENUM } from '@kineticflux/shared-dto';

class FakeSink implements SseSink {
  events: string[] = [];
  closed = false;
  emit(event: { type: string; [k: string]: unknown }): void {
    this.events.push(`${event.type}:${JSON.stringify(event)}`);
  }
  close(): void {
    this.closed = true;
  }
}

describe('AssistStreamService', () => {
  const svc = new AssistStreamService();

  it('emits text-delta events as they accumulate', () => {
    const sink = new FakeSink();
    svc.emitTextDelta(sink, 'msg-1', 'Hello ');
    svc.emitTextDelta(sink, 'msg-1', 'world');
    expect(sink.events).toHaveLength(2);
    expect(sink.events[0]).toContain('text-delta');
  });

  it('emits tool-call and tool-result with matching callIds', () => {
    const sink = new FakeSink();
    svc.emitToolCall(sink, 'msg-1', 'cid-1', AssistToolNameENUM.SEARCH_COMPONENTS, { query: 'slack' });
    svc.emitToolResult(sink, 'msg-1', 'cid-1', { results: [] });
    expect(sink.events[0]).toContain('cid-1');
    expect(sink.events[1]).toContain('cid-1');
  });

  it('closes the sink on done', () => {
    const sink = new FakeSink();
    svc.emitDone(sink, 'msg-1');
    expect(sink.events.at(-1)).toContain('done');
    expect(sink.closed).toBe(true);
  });

  it('emitWarning emits a warning event', () => {
    const events: AssistStreamEvent[] = [];
    const sink = { emit: (e: AssistStreamEvent) => events.push(e), close: () => {} };
    new AssistStreamService().emitWarning(sink, 'm1', 'BUDGET_WARNING', 'Approaching cap');
    expect(events[0]).toEqual({ type: 'warning', messageId: 'm1', code: 'BUDGET_WARNING', message: 'Approaching cap' });
  });
});

describe('createSseSink', () => {
  function fakeRes() {
    const written: string[] = [];
    let endCalled = 0;
    return {
      write: (s: string) => {
        written.push(s);
      },
      end: () => {
        endCalled++;
      },
      get written() {
        return written;
      },
      get endCalled() {
        return endCalled;
      },
    };
  }

  it('after close(), subsequent emit() does NOT call res.write', () => {
    const res = fakeRes();
    const sink = createSseSink(res);
    sink.close();
    sink.emit({ type: 'text-delta', messageId: 'msg-1', delta: 'hi' });
    expect(res.written).toHaveLength(0);
  });

  it('close() is idempotent — calling twice only calls res.end() once', () => {
    const res = fakeRes();
    const sink = createSseSink(res);
    sink.close();
    sink.close();
    expect(res.endCalled).toBe(1);
  });

  it('emit() works before close()', () => {
    const res = fakeRes();
    const sink = createSseSink(res);
    sink.emit({ type: 'done', messageId: 'msg-1' });
    expect(res.written.length).toBeGreaterThan(0);
    expect(res.written.join('')).toContain('done');
  });

  // ── Keep-alive heartbeat (RW-SVC) ──────────────────────────────────────────
  //
  // An Assist turn is legitimately quiet for minutes at a time while a tool
  // runs, and any intermediary with a 60s idle window cuts a stream that has
  // sent no bytes. Fake timers throughout — the real interval is 25s.

  describe('keep-alive heartbeat', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('writes a comment frame after an idle gap, and keeps writing them', () => {
      const res = fakeRes();
      createSseSink(res);

      jest.advanceTimersByTime(SSE_HEARTBEAT_MS + 1);
      expect(res.written.join('')).toBe(': ping\n\n');

      jest.advanceTimersByTime(SSE_HEARTBEAT_MS + 1);
      expect(res.written.filter((w) => w.startsWith(':'))).toHaveLength(2);
    });

    it('writes a COMMENT, never an event — EventSource must not dispatch it', () => {
      const res = fakeRes();
      createSseSink(res);
      jest.advanceTimersByTime(SSE_HEARTBEAT_MS + 1);

      const frame = res.written.join('');
      expect(frame.startsWith(':')).toBe(true);
      expect(frame).not.toContain('event:');
      expect(frame).not.toContain('data:');
    });

    it('does not beat while real events are flowing — each emit re-arms the timer', () => {
      const res = fakeRes();
      const sink = createSseSink(res);

      // Emit just before every beat would have fired, three times over.
      for (let i = 0; i < 3; i++) {
        jest.advanceTimersByTime(SSE_HEARTBEAT_MS - 1);
        sink.emit({ type: 'text-delta', messageId: 'msg-1', delta: 'x' });
      }

      expect(res.written.filter((w) => w.startsWith(':'))).toHaveLength(0);
    });

    it('stops beating once the sink is closed', () => {
      const res = fakeRes();
      const sink = createSseSink(res);
      sink.close();

      jest.advanceTimersByTime(SSE_HEARTBEAT_MS * 5);

      expect(res.written.filter((w) => w.startsWith(':'))).toHaveLength(0);
    });

    it('a failed heartbeat write closes the sink instead of throwing out of the timer', () => {
      // A throw inside a timer callback has no caller: it reaches
      // process-guards' uncaughtException handler and exits the pod. A dead
      // socket is precisely when this write fails.
      let calls = 0;
      const res = {
        write: (_s: string) => {
          calls++;
          throw new Error('write after end');
        },
        end: () => {
          /* no-op */
        },
      };
      const sink = createSseSink(res);

      expect(() => jest.advanceTimersByTime(SSE_HEARTBEAT_MS + 1)).not.toThrow();
      // Marked closed: no further beats, and emits become no-ops.
      jest.advanceTimersByTime(SSE_HEARTBEAT_MS * 5);
      sink.emit({ type: 'done', messageId: 'msg-1' });
      expect(calls).toBe(1);
    });
  });
});
