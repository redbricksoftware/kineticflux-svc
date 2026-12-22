import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Moves saved Assist configs off models that Assist no longer offers.
 *
 * Claude models move to the current model of the same class. OpenAI models move
 * to the replacement on OpenAI's deprecations page (read 2026-12-21); where that
 * names a GPT-5.6 model, which Assist does not offer, to the GPT-6 model of the
 * same tier. An id no rule recognizes moves to the provider's general model, as
 * Assist would refuse to run with it. Ollama rows name models on someone's own
 * server and stay as they are.
 */
const TABLES = ['assist_platform_configs', 'assist_org_configs', 'assist_user_configs'];

// First match wins, so the smaller tiers come before the families they belong to.
const MOVES: ReadonlyArray<[provider: string, pattern: string, model: string]> = [
  ['ANTHROPIC', 'opus', 'claude-opus-5-6'],
  ['ANTHROPIC', 'sonnet', 'claude-sonnet-5-6'],
  ['ANTHROPIC', 'haiku', 'claude-haiku-5-5'],
  ['ANTHROPIC', 'fable', 'claude-fable-5-2'],
  ['OPENAI', '^gpt-5.*(nano|luna)|^gpt-4(o|\\.1)', 'gpt-6-luna'],
  ['OPENAI', '^gpt-5.*(mini|terra)|^o4-mini', 'gpt-6.1-terra'],
  ['OPENAI', '^gpt-[345]|^o[13]', 'gpt-6.2-sol'],
  // Everything else.
  ['ANTHROPIC', '', 'claude-opus-5-6'],
  ['OPENAI', '', 'gpt-6.2-sol'],
];

const CURRENT = ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'];

export class MoveAssistConfigsToCurrentModels1781220000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const table of TABLES) {
      // A moved row holds a current id, so a later rule cannot move it again.
      for (const [provider, pattern, model] of MOVES) {
        await queryRunner.query(`UPDATE "${table}" SET "modelId" = $1 WHERE "provider" = $2 AND "modelId" ~* $3 AND "modelId" <> ALL($4)`, [model, provider, pattern, CURRENT]);
      }
    }
  }

  /** Nothing to undo: the old ids are not kept, and the new ones are valid without this migration. */
  public async down(): Promise<void> {}
}
