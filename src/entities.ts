/**
 * Canonical entity list for this NestJS service.
 *
 * This is the single source of truth consumed by BOTH:
 *   - app.module.ts   (TypeOrmModule.forRoot entities:)
 *   - data-source.ts  (AppDataSource entities: — used by the TypeORM CLI)
 *
 * Keeping them in sync here prevents migration:generate producing spurious
 * CREATE TABLE diffs for entities that exist in the running app but were
 * missing from the CLI DataSource (audit ref: 2026-05-29-svc-infra-migrations.md HIGH-1).
 *
 * RULE: no NestJS, no BullMQ, no module imports here — entities only.
 */
import {
  Agent,
  AgentSecretDelivery,
  Alert,
  AssistOrgConfig,
  AssistPlatformConfig,
  Category,
  ComponentIntegrationMinutes,
  Connector,
  ConnectorInstance,
  ConnectorInstanceUsage,
  ConnectorOauthApp,
  ConsentAcknowledgement,
  ConsentNotice,
  Flow,
  FlowDiagnosis,
  FlowRun,
  FlowRunVertexResult,
  FlowSecretBinding,
  FlowTodoItem,
  FlowVersion,
  ImpersonationElevation,
  ImpersonationSession,
  Organization,
  OrganizationVault,
  OrgProServiceConfig,
  OrgVaultRecoveryShare,
  Permission,
  PlatformAuditLog,
  PlatformEventLog,
  ProServiceQuote,
  ProServiceQuoteSettings,
  RefreshTokenSession,
  Role,
  RoleMembership,
  RolePermission,
  SecretAccessLog,
  SecretRef,
  Template,
  TemplateInstall,
  TemplateRating,
  TemplateReport,
  PlatformSetting,
  TierOrgConfig,
  Trigger,
  TriggerPollCursor,
  User,
  WebhookDelivery,
} from '@kineticflux/shared-dto';
import { ConnectorRateLimit } from '@kineticflux/shared-dto/rateLimits/ConnectorRateLimit.entity';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { Runner } from '@kineticflux/shared-dto/runners/runner.entity';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import { FlowDependencyEdge } from '@kineticflux/shared-dto/dependency-graph/flowDependencyEdge.entity';
import { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import { ConversationMessage } from '@kineticflux/shared-dto/conversations/conversationMessage.entity';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { McpServerToolName } from '@kineticflux/shared-dto/mcp-server/mcpServerToolName.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthPendingAuthorization } from '@kineticflux/shared-dto/oauth/oauthPendingAuthorization.entity';
import { OAuthAuthorizationCode } from '@kineticflux/shared-dto/oauth/oauthAuthorizationCode.entity';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { OAuthConsentGrant } from '@kineticflux/shared-dto/oauth/oauthConsentGrant.entity';
import { ComponentAIMetadata } from './component-ai-metadata/entities/component-ai-metadata.entity.js';
import { DroppedLlmUsageRecord } from './flowRunVertexResults/entities/droppedLlmUsageRecord.entity.js';
import { AssistConversation } from './assist/entities/assist-conversation.entity.js';
import { AssistMessage } from './assist/entities/assist-message.entity.js';
import { AssistTurnLease } from './assist/entities/assist-turn-lease.entity.js';
import { AssistUndoSnapshot } from './assist/entities/assist-undo-snapshot.entity.js';
import { AssistUserConfig } from './assist-config/entities/assist-user-config.entity.js';
import { OrganizationInvitation } from './organization/entities/organizationInvitation.entity.js';
import { RefusedFlowCompute } from './runs/entities/refusedFlowCompute.entity.js';
import { CreditLimitState } from './token-svc/entities/creditLimitState.entity.js';
import { UnsentUsage } from './token-svc/entities/unsent-usage.entity.js';
import { TokenUseCounted, TokenUseDay } from './token-use/entities/tokenUse.entity.js';
import { TierRouting } from './tiers/entities/tier-routing.entity.js';
import { TokenWebhookConfig } from './token-svc/entities/token-webhook-config.entity.js';
import { BillingEventDelivery } from './notifications-center/entities/billingEventDelivery.entity.js';

export const ENTITIES = [
  Agent,
  AgentSecretDelivery,
  Alert,
  BillingEventDelivery,
  AssistConversation,
  AssistMessage,
  AssistTurnLease,
  AssistUndoSnapshot,
  AssistUserConfig,
  AssistOrgConfig,
  AssistPlatformConfig,
  Category,
  ComponentAIMetadata,
  ComponentIntegrationMinutes,
  Connector,
  ConnectorInstance,
  ConnectorInstanceUsage,
  ConnectorOauthApp,
  ConnectorRateLimit,
  ConsentAcknowledgement,
  ConsentNotice,
  Conversation,
  ConversationMessage,
  CreditLimitState,
  DroppedLlmUsageRecord,
  Flow,
  FlowDependencyEdge,
  FlowDiagnosis,
  FlowRun,
  FlowRunVertexResult,
  FlowSecretBinding,
  FlowTodoItem,
  FlowVersion,
  ImpersonationElevation,
  ImpersonationSession,
  McpServer,
  McpServerFlow,
  McpServerToolName,
  Notification,
  OAuthAuthorizationCode,
  OAuthClient,
  OAuthConsentGrant,
  OAuthPendingAuthorization,
  OAuthRefreshToken,
  Organization,
  OrganizationInvitation,
  OrganizationVault,
  OrgProServiceConfig,
  OrgVaultRecoveryShare,
  Permission,
  PlatformAuditLog,
  PlatformEventLog,
  ProServiceQuote,
  ProServiceQuoteSettings,
  RefreshTokenSession,
  RefusedFlowCompute,
  Role,
  RoleMembership,
  RolePermission,
  SecretAccessLog,
  SecretRef,
  Template,
  TemplateInstall,
  TemplateRating,
  TemplateReport,
  TierOrgConfig,
  TierRouting,
  TokenUseCounted,
  TokenUseDay,
  TokenWebhookConfig,
  Trigger,
  TriggerPollCursor,
  UnsentUsage,
  User,
  WebhookDelivery,
  RunArtifact,
  Runner,
  PlatformHealthTransition,
  PlatformSetting,
];
