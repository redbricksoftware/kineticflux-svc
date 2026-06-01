import { AssistStreamService, SseSink, createSseSink } from './assist-stream.service.js';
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
});
