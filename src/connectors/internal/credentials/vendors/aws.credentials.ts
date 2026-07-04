import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * AWS SNS credentials. accessKeyId + region live on instance.metadata;
 * secretAccessKey lives in Vault. Distinct from ResolvedS3Credentials
 * because SNS endpoints are region-scoped but not bucket-scoped — adding
 * an optional `bucket` field here would muddle both shapes. Phase 3.
 */
export interface ResolvedAwsSnsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
}

/**
 * AWS_ACCESS_KEY credentials. The 3-field base shape (accessKeyId,
 * secretAccessKey, region) is shared by all AWS vendors that use this authType:
 * aws-dynamodb, aws-kinesis, aws-lambda, aws-comprehend, aws-redshift,
 * aws-bedrock, and SQS (vendor='sqs').
 *
 * queueUrl is OPTIONAL here so the type correctly describes all callers.
 * At resolve time, the SQS arm (vendor === 'sqs') REQUIRES queueUrl and always
 * returns it; all other AWS vendors receive a 3-field envelope without it.
 *
 * Runner-side note: the SQS connector's _shared.ts interface (SqsAwsCreds)
 * must guard `queueUrl` with a runtime assertion or keep it as a required
 * field on its OWN local type — only the shared resolved type is relaxed here.
 * See cross-repo follow-up in Wave 1 gate.
 */
export interface ResolvedAwsAccessKeyCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly queueUrl?: string;
}

function materialiseAwsSns(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedAwsSnsCredentials {
  // accessKeyId + region live on metadata; secretAccessKey in Vault.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.accessKeyId !== 'string' || !merged.accessKeyId) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.accessKeyId is missing or not a string`);
  }
  if (typeof merged.secretAccessKey !== 'string' || !merged.secretAccessKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing secretAccessKey`);
  }
  if (typeof merged.region !== 'string' || !merged.region) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.region is missing or not a string`);
  }
  return { accessKeyId: merged.accessKeyId, secretAccessKey: merged.secretAccessKey, region: merged.region };
}

function materialiseAwsAccessKey(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, vendor: string | undefined): ResolvedAwsAccessKeyCredentials {
  // accessKeyId + region are type=text (instance.metadata);
  // secretAccessKey is type=password (Vault). Merge defensively; Vault wins
  // on any collision so a regression that double-stores the secret can't leak
  // the metadata copy.
  //
  // queueUrl is ONLY meaningful for the SQS vendor (vendor === 'sqs'): it is
  // required and returned for SQS, and absent for all other AWS vendors that
  // share this authType (aws-dynamodb, aws-kinesis, aws-lambda, aws-comprehend,
  // aws-redshift, aws-bedrock). Using the vendor discriminator here mirrors the
  // existing generic_http / mcp / jobvite pattern in this method and is
  // future-proof for any new AWS vendor added with a 3-field schema.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.accessKeyId !== 'string' || !merged.accessKeyId) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.accessKeyId is missing or not a string`);
  }
  if (typeof merged.secretAccessKey !== 'string' || !merged.secretAccessKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing secretAccessKey`);
  }
  if (typeof merged.region !== 'string' || !merged.region) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.region is missing or not a string`);
  }
  if (vendor === 'sqs') {
    // SQS is queue-scoped: queueUrl is a required part of the credential envelope.
    if (typeof merged.queueUrl !== 'string' || !merged.queueUrl) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.queueUrl is missing or not a string`);
    }
    return { accessKeyId: merged.accessKeyId, secretAccessKey: merged.secretAccessKey, region: merged.region, queueUrl: merged.queueUrl };
  }
  // All other AWS vendors (dynamodb, kinesis, lambda, comprehend, redshift, bedrock, etc.)
  // use a 3-field envelope — they are not queue-scoped and have no queueUrl in their schema.
  return { accessKeyId: merged.accessKeyId, secretAccessKey: merged.secretAccessKey, region: merged.region };
}

export const awsEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.AWS_SNS,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.AWS_SNS, creds: materialiseAwsSns(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY,
    materialise: (ctx) => ({
      authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY,
      creds: materialiseAwsAccessKey(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.vendor),
    }),
  },
];
