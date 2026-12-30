import type { NotificationTypeENUM } from '@kineticflux/shared-dto/enums/notificationType.enum';

/** Something about credits that people of an organization are told, in the app and by mail. */
export interface BillingEvent {
  organizationId: string;
  /** Of the event itself, the same when it is reported again: everybody is told once. */
  eventId?: string;
  type: NotificationTypeENUM;
  /** At most 255 characters. */
  title: string;
  body: string;
  /** Kept with each notification and shown: numbers and ids, no secrets. */
  data?: Record<string, unknown>;
  /** Without them, everybody who may manage the budget. */
  recipientUserIds?: string[];
  emailRecipients?: string[];
}
