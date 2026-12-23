import { z } from 'zod';
import { NotFoundException } from '@nestjs/common';
import type { ConnectorInstanceService } from '../../../connectors/services/connectorInstance.service.js';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { CredentialFieldOptionDTO, CredentialFieldRequiredWhenDTO, CredentialFieldType } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

const Input = z
  .object({
    vendor: z.string(),
  })
  .strict();

// Keep in sync with @kineticflux/shared-dto CredentialFieldOptionDTO
const FieldOption = z.object({
  value: z.string(),
  label: z.string(),
});

// Keep in sync with @kineticflux/shared-dto CredentialFieldRequiredWhenDTO
const FieldRequiredWhen = z.object({
  fieldKey: z.string(),
  equals: z.union([z.string(), z.array(z.string())]),
});

// Keep in sync with @kineticflux/shared-dto CredentialFieldDTO
const Field = z.object({
  key: z.string(),
  displayName: z.string(),
  info: z.string().optional(),
  type: z.enum(['text', 'password', 'url', 'pem', 'file', 'select', 'number']),
  required: z.boolean(),
  accept: z.array(z.string()).optional(),
  options: z.array(FieldOption).optional(),
  requiredWhen: FieldRequiredWhen.optional(),
});

const Schema = z.object({
  vendor: z.string(),
  testable: z.boolean(),
  helpUrl: z.string().optional(),
  /** Only for a vendor with more than one way to sign in. */
  authTypes: z.array(z.string()).optional(),
  fields: z.array(Field),
});

const Output = z.union([
  Schema,
  z.object({
    error: z.literal(true),
    code: z.string(),
    message: z.string(),
  }),
]);

interface ConnectorRegistryServiceLike {
  getSchema(vendor: string): {
    vendor: string;
    testable: boolean;
    helpUrl?: string;
    fields: Array<{
      key: string;
      displayName: string;
      info?: string;
      type: CredentialFieldType;
      required: boolean;
      accept?: string[];
      options?: CredentialFieldOptionDTO[];
      requiredWhen?: CredentialFieldRequiredWhenDTO;
    }>;
  };
}

export const getCredentialSchemaTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.GET_CREDENTIAL_SCHEMA,
  description:
    'Return the credential field schema (which keys, which types, which are required) the named vendor expects. Call this BEFORE asking the user for credentials via request_user_input so you know exactly which fields to collect, then pass the collected values to test_credentials and finally to create_connector_instance. The response may include a helpUrl — a setup guide the user can open; see the credential→connection flow rules. When the response has `authTypes`, the vendor has more than one way to sign in: pass the one that the collected fields belong to as `authType` to create_connector_instance.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.ORGANIZATION_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx) => {
    const registry = ctx.services.connectorRegistry as ConnectorRegistryServiceLike;
    try {
      const schema = registry.getSchema(args.vendor);
      const authTypes = await (ctx.services.connectorInstances as Pick<ConnectorInstanceService, 'authTypeChoicesByVendor'>).authTypeChoicesByVendor(args.vendor);
      return {
        vendor: schema.vendor,
        testable: schema.testable,
        helpUrl: schema.helpUrl,
        ...(authTypes.length > 0 ? { authTypes } : {}),
        fields: schema.fields.map((f) => ({
          key: f.key,
          displayName: f.displayName,
          info: f.info,
          type: f.type,
          required: f.required,
          accept: f.accept,
          options: f.options,
          requiredWhen: f.requiredWhen,
        })),
      };
    } catch (err) {
      if (err instanceof NotFoundException) {
        return {
          error: true as const,
          code: 'UNKNOWN_VENDOR',
          message: `Vendor "${args.vendor}" has no credential schema registered.`,
        };
      }
      throw err;
    }
  },
};
