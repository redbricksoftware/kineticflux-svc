import { TRIGGER_KIND_BY_COMPONENT_ID, TRIGGER_COMPONENT_IDS, WEBHOOK_TRIGGER_COMPONENT_ID, isTriggerComponentId } from './trigger-catalog.js';

describe('trigger-catalog', () => {
  it('maps the supported trigger components to kinds', () => {
    expect(TRIGGER_KIND_BY_COMPONENT_ID[WEBHOOK_TRIGGER_COMPONENT_ID]).toBe('WEBHOOK');
    expect(TRIGGER_KIND_BY_COMPONENT_ID['generic.manual_trigger']).toBe('MANUAL');
    expect(TRIGGER_KIND_BY_COMPONENT_ID['slack_events_trigger']).toBe('WEBHOOK');
    expect(TRIGGER_KIND_BY_COMPONENT_ID['adp_trigger']).toBe('WEBHOOK');
    expect(TRIGGER_KIND_BY_COMPONENT_ID['generic.schedule_trigger']).toBe('SCHEDULE');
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
});
