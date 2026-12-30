import { NotificationTypeENUM } from '@kineticflux/shared-dto/enums/notificationType.enum';
import { WebhookEventTypeENUM, type CreditAlertWebhookEventDTO, type MeterAlertWebhookEventDTO, type TokenSvcWebhookEventDTO } from '@redbricksoftware/token-svc-sdk/types';

/** `notifications.title`. The slug, dimension and value of a meter can be longer together. */
const TITLE_MAX = 255;
const fitting = (title: string): string => (title.length <= TITLE_MAX ? title : `${title.slice(0, TITLE_MAX - 1).replace(/[\uD800-\uDBFF]$/, '')}…`);

/** What the organization is told about one alert of token-svc. */
export interface TokenAlertText {
  /** token-svc refuses further usage; otherwise it only warns. */
  stopped: boolean;
  title: string;
  body: string;
  notification: NotificationTypeENUM;
}

const CREDIT_WINDOWS = {
  DAY: { name: 'daily', resets: ' until 00:00 UTC' },
  WEEK: { name: 'weekly', resets: ' until Monday 00:00 UTC' },
} as const;

function creditAlert(event: CreditAlertWebhookEventDTO): TokenAlertText {
  const { eventType, percent, periodKey, spentCredits, allotmentCredits } = event;
  const window = event.window && event.window !== 'PERIOD' ? CREDIT_WINDOWS[event.window] : undefined;
  const say = (title: string, notification: NotificationTypeENUM, stopped = false): TokenAlertText => ({ stopped, title, body: `Period ${periodKey}: ${spentCredits} of ${allotmentCredits} credits used.`, notification });
  switch (eventType) {
    case WebhookEventTypeENUM.CREDIT_THRESHOLD_REACHED:
      return say(percent === undefined ? 'A credit threshold of this period is reached' : `${percent}% of the credits of this period are used`, NotificationTypeENUM.CREDIT_THRESHOLD);
    case WebhookEventTypeENUM.CREDIT_SOFT_CAP_REACHED:
      return say(window ? `The ${window.name} credit warning level is reached` : 'A credit warning level is reached', NotificationTypeENUM.CREDIT_THRESHOLD);
    case WebhookEventTypeENUM.CREDIT_HARD_CAP_REACHED:
      return say('The credit limit of this period is reached, AI usage is stopped', NotificationTypeENUM.CREDIT_CUTOFF, true);
    case WebhookEventTypeENUM.CREDIT_VELOCITY_CUTOFF_REACHED:
      return say(window ? `The ${window.name} credit limit is reached, AI usage is stopped${window.resets}` : 'A credit limit is reached, AI usage is stopped', NotificationTypeENUM.CREDIT_CUTOFF, true);
    case WebhookEventTypeENUM.CREDIT_OVERAGE_STARTED:
      return say('All credits of this period are used, usage continues as overage', NotificationTypeENUM.CREDIT_OVERAGE);
    case WebhookEventTypeENUM.CREDIT_OVERAGE_CAP_REACHED:
      return say('The overage limit of this period is reached, AI usage is stopped', NotificationTypeENUM.CREDIT_CUTOFF, true);
    case WebhookEventTypeENUM.CREDIT_OVERAGE_CLOSED:
      return say('The overage of a period is closed', NotificationTypeENUM.CREDIT_OVERAGE);
  }
}

function meterAlert(event: MeterAlertWebhookEventDTO): TokenAlertText {
  const { eventType, meterSlug, percent, windowKey, usedDecimal, limitDecimal, dimensionKey, dimensionValue } = event;
  const only = dimensionKey ? ` (${dimensionKey}: ${dimensionValue ?? ''})` : '';
  const say = (title: string, notification: NotificationTypeENUM, stopped = false): TokenAlertText => ({ stopped, title: fitting(title), body: `${windowKey}: ${usedDecimal} of ${limitDecimal} used.`, notification });
  switch (eventType) {
    case WebhookEventTypeENUM.METER_THRESHOLD_REACHED:
      return say(`${percent === undefined ? 'A part' : `${percent}%`} of the limit for ${meterSlug}${only} is used`, NotificationTypeENUM.CREDIT_THRESHOLD);
    case WebhookEventTypeENUM.METER_SOFT_CAP_REACHED:
      return say(`The warning level for ${meterSlug}${only} is reached`, NotificationTypeENUM.CREDIT_THRESHOLD);
    case WebhookEventTypeENUM.METER_HARD_CAP_REACHED:
      return say(`The limit for ${meterSlug}${only} is reached`, NotificationTypeENUM.CREDIT_CUTOFF, true);
  }
}

/** Null for a test, which nobody has to be told about. A kind that svc does not know yet becomes a warning. */
export function tokenAlertText(event: TokenSvcWebhookEventDTO): TokenAlertText | null {
  switch (event.eventType) {
    case WebhookEventTypeENUM.WEBHOOK_TEST:
      return null;
    case WebhookEventTypeENUM.METER_THRESHOLD_REACHED:
    case WebhookEventTypeENUM.METER_SOFT_CAP_REACHED:
    case WebhookEventTypeENUM.METER_HARD_CAP_REACHED:
      return meterAlert(event);
    case WebhookEventTypeENUM.CREDIT_THRESHOLD_REACHED:
    case WebhookEventTypeENUM.CREDIT_SOFT_CAP_REACHED:
    case WebhookEventTypeENUM.CREDIT_HARD_CAP_REACHED:
    case WebhookEventTypeENUM.CREDIT_VELOCITY_CUTOFF_REACHED:
    case WebhookEventTypeENUM.CREDIT_OVERAGE_STARTED:
    case WebhookEventTypeENUM.CREDIT_OVERAGE_CAP_REACHED:
    case WebhookEventTypeENUM.CREDIT_OVERAGE_CLOSED:
      return creditAlert(event);
    default: {
      const eventType = String((event as { eventType?: unknown }).eventType).slice(0, 100);
      return { stopped: false, title: `The token service reports ${eventType}`, body: 'See the token service for what it means.', notification: NotificationTypeENUM.CREDIT_THRESHOLD };
    }
  }
}
