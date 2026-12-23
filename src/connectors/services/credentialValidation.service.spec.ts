/**
 * Behavioral spec for CredentialValidationService's NON-SCHEMA (VALIDATION_TABLE) path.
 *
 * Every shipping non-generic_http vendor is schema-registered, so `validateCredsShape`
 * and `splitCredsJson` normally take their schema branches. This spec drives a vendor
 * with NO registered schema down the strict (VALIDATION_TABLE) arm — the only place the
 * two methods could disagree — and pins that they now AGREE:
 *   - a payload validateCredsShape ACCEPTS can always be split (roulette credentialva-1-2:
 *     splitCredsJson previously threw a divergent 'unsupported authType' for exactly such a
 *     payload);
 *   - an authType validateCredsShape REJECTS is rejected by splitCredsJson with the SAME
 *     CREDS_JSON_NOT_YET_SUPPORTED contract.
 */
import { BadRequestException } from '@nestjs/common';
import { Connector, ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorRegistryService } from './connectorRegistry.service.js';
import type { GoogleOauthService } from './googleOauth.service.js';
import { CredentialValidationService, VALIDATION_TABLE } from './credentialValidation.service.js';

const AT = ConnectorAuthTypeENUM;

// A vendor with NO registered runner schema — forces both methods onto their non-schema arms.
const makeService = (): CredentialValidationService => {
  const connectorRegistry = { tryGetSchema: () => null } as unknown as ConnectorRegistryService;
  const googleOauth = {} as unknown as GoogleOauthService;
  return new CredentialValidationService(connectorRegistry, googleOauth);
};

const schemalessConnector = { vendor: 'made-up-vendor-with-no-schema' } as Connector;

describe('CredentialValidationService — schemaless path: validateCredsShape and splitCredsJson agree', () => {
  // Sanity: the two chosen authTypes really are on opposite sides of the strict table,
  // so the assertions below exercise both the accept and the reject branch.
  it('test fixtures straddle the VALIDATION_TABLE boundary', () => {
    expect(VALIDATION_TABLE.has(AT.API_KEY)).toBe(true);
    expect(VALIDATION_TABLE.has(AT.BEARER)).toBe(false);
  });

  it('authType WITH a strict entry: validateCredsShape accepts AND splitCredsJson splits (all-to-vault)', async () => {
    const service = makeService();
    const credsJson = { apiKey: 'test-api-key-value' }; // valid ApiKeyCredentialsDTO shape

    // validateCredsShape accepts the shape via the strict API_KEY arm.
    await expect(service.validateCredsShape(schemalessConnector, AT.API_KEY, credsJson)).resolves.toBeUndefined();

    // splitCredsJson must therefore also succeed. With no schema to classify by, every
    // non-empty field is routed to Vault (conservative — never surface a credential field
    // in the non-secret metadata column) and metadata is empty.
    expect(service.splitCredsJson(schemalessConnector, AT.API_KEY, credsJson)).toEqual({
      vaultJson: { apiKey: 'test-api-key-value' },
      metadata: {},
    });
  });

  it('empty (removal-sentinel) values are stored ABSENT in the all-to-vault split', () => {
    const service = makeService();
    expect(service.splitCredsJson(schemalessConnector, AT.API_KEY, { apiKey: 'keep', stale: '' })).toEqual({
      vaultJson: { apiKey: 'keep' },
      metadata: {},
    });
  });

  it('authType with NO strict entry: BOTH reject with the same CREDS_JSON_NOT_YET_SUPPORTED code', async () => {
    const service = makeService();

    // validateCredsShape rejects (no strict arm for BEARER on a non-generic_http vendor)...
    const validateErr = await service.validateCredsShape(schemalessConnector, AT.BEARER, { token: 'x' }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(validateErr).toBeInstanceOf(BadRequestException);
    expect((validateErr as BadRequestException).getResponse()).toMatchObject({ code: 'CREDS_JSON_NOT_YET_SUPPORTED' });

    // ...and splitCredsJson rejects with the SAME code (previously a divergent
    // 'splitCredsJson: unsupported authType' string, which is what credentialva-1-2 flagged).
    let splitErr: unknown;
    try {
      service.splitCredsJson(schemalessConnector, AT.BEARER, { token: 'x' });
      throw new Error('splitCredsJson did not throw');
    } catch (e) {
      splitErr = e;
    }
    expect(splitErr).toBeInstanceOf(BadRequestException);
    expect((splitErr as BadRequestException).getResponse()).toMatchObject({ code: 'CREDS_JSON_NOT_YET_SUPPORTED' });
  });
});

describe('CredentialValidationService: the token of a bot has the form of its vendor (runner-132-02)', () => {
  const service = new CredentialValidationService(
    { tryGetSchema: (vendor: string) => ({ vendor, fields: [{ key: 'botToken', displayName: 'Bot token', type: 'password', required: true }] }) } as unknown as ConnectorRegistryService,
    {} as unknown as GoogleOauthService,
  );
  const check = (vendor: string, botToken: string) => service.validateCredsShape({ vendor } as Connector, AT.BOT_TOKEN, { botToken });
  const ofTelegram = '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11'; // the example of core.telegram.org/bots/api
  const ofSlack = 'xoxb-123456789012-abcdefghijkl';

  it.each([
    ['telegram', ofTelegram],
    ['slack', ofSlack],
  ])('%s takes its own', async (vendor, token) => {
    await expect(check(vendor, token)).resolves.toBeUndefined();
  });

  it.each([
    ['telegram', ofSlack],
    ['telegram', '123456'],
    ['slack', ofTelegram],
  ])('%s does not take %s', async (vendor, token) => {
    await expect(check(vendor, token)).rejects.toBeInstanceOf(BadRequestException);
  });
});
