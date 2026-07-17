import { TRIGGER_KIND_BY_COMPONENT_ID, TRIGGER_COMPONENT_IDS, WEBHOOK_TRIGGER_COMPONENT_ID, isTriggerComponentId } from './trigger-catalog.js';

describe('trigger-catalog', () => {
  it('maps the supported trigger components to kinds', () => {
    expect(TRIGGER_KIND_BY_COMPONENT_ID[WEBHOOK_TRIGGER_COMPONENT_ID]).toBe('WEBHOOK');
    expect(TRIGGER_KIND_BY_COMPONENT_ID['generic.manual_trigger']).toBe('MANUAL');
    // Connector triggers are keyed by their DOTTED manifest id (vendor.componentName),
    // which is what node.data.componentId stores — NOT the bare componentName. The bare
    // slugs never matched a real graph node, so Assist filtered ADP/Slack out and fell
    // back to an extra generic webhook (and TriggerSyncService never provisioned them).
    expect(TRIGGER_KIND_BY_COMPONENT_ID['slack.slack_events_trigger']).toBe('WEBHOOK');
    expect(TRIGGER_KIND_BY_COMPONENT_ID['adp.adp_trigger']).toBe('WEBHOOK');
    expect(TRIGGER_KIND_BY_COMPONENT_ID['generic.schedule_trigger']).toBe('SCHEDULE');
    // Regression guard: the bare componentName must NOT be a key (it is not a real
    // manifest id and would silently never match a stored node).
    expect(TRIGGER_KIND_BY_COMPONENT_ID['adp_trigger']).toBeUndefined();
    expect(TRIGGER_KIND_BY_COMPONENT_ID['slack_events_trigger']).toBeUndefined();
  });
  it('every catalog key is a dotted manifest id (vendor.componentName)', () => {
    for (const id of TRIGGER_COMPONENT_IDS) {
      expect(id).toMatch(/^[a-z0-9_]+\.[a-z0-9_]+$/);
    }
  });
  it('TRIGGER_COMPONENT_IDS lists exactly the mapped keys', () => {
    expect([...TRIGGER_COMPONENT_IDS].sort()).toEqual(Object.keys(TRIGGER_KIND_BY_COMPONENT_ID).sort());
  });
  it('isTriggerComponentId accepts supported, rejects others (incl. unsupported declared kinds)', () => {
    expect(isTriggerComponentId(WEBHOOK_TRIGGER_COMPONENT_ID)).toBe(true);
    expect(isTriggerComponentId('kineticflux.http_request')).toBe(false);
    expect(isTriggerComponentId('generic.schedule_trigger')).toBe(true);
    expect(isTriggerComponentId('generic.queue_trigger')).toBe(false); // QUEUE still deferred
  });
  it('includes generic.flow_input_trigger as a MANUAL-kind callable trigger', () => {
    expect(TRIGGER_KIND_BY_COMPONENT_ID['generic.flow_input_trigger']).toBe('MANUAL');
    expect(isTriggerComponentId('generic.flow_input_trigger')).toBe(true);
    expect(TRIGGER_COMPONENT_IDS).toContain('generic.flow_input_trigger');
  });
});
