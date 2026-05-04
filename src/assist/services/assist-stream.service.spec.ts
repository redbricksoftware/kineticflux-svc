import { AssistStreamService, SseSink } from './assist-stream.service';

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
    svc.emitToolCall(sink, 'msg-1', 'cid-1', 'search_components' as never, { query: 'slack' });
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
});
