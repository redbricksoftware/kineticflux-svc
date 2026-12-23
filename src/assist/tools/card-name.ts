import { redactSecretsFromText } from './mutation/secret-pattern-detector.js';

const MAX_NAME = 80;

/**
 * A name that a person or the model has chosen, for a card that asks for a yes. In quotes that it cannot
 * end, without what moves or turns the text around it, and without a credential (svc-016-05).
 */
export function cardName(text: string, max = MAX_NAME): string {
  const name = redactSecretsFromText(text.replace(/[\p{Cc}\p{Cf}\p{Z}]+/gu, ' ').trim());
  const letters = [...name];
  return JSON.stringify(letters.length > max ? `${letters.slice(0, max).join('')}…` : name);
}
