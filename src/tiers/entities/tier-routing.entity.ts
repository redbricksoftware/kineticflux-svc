import { Check, Column, CreateDateColumn, Entity, Index, Unique, VersionColumn } from 'typeorm';
import { PrimaryUuidV7Column } from '@kineticflux/shared-dto';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import type { CapabilityFloorDTO, ModelCapabilityDTO, SlaProfileDTO, TierCandidateDTO } from '@kineticflux/shared-dto/tiers/index';

/** A published candidate has the capabilities that were checked. A run and the editor go by these, and ask nobody. */
export type RoutedCandidate = TierCandidateDTO & { capabilities?: ModelCapabilityDTO };

/**
 * One version of a capability tier: the models behind it, in the order in which they are tried.
 * A draft can be changed; what was published is fixed, for runs are routed by it and flows can pin
 * it. It belongs to the installation, not to an organization.
 */
@Entity('tier_routings')
@Unique('uq_tier_routings_tier_version', ['tierKey', 'version'])
@Check('chk_tier_routings_status', `("status" = 'DRAFT' AND "publishedAt" IS NULL) OR ("status" = 'PUBLISHED' AND "publishedAt" IS NOT NULL)`)
@Check('chk_tier_routings_candidates', `jsonb_typeof("candidates") = 'array' AND jsonb_array_length("candidates") > 0`)
@Index('idx_tier_routings_tier_status', ['tierKey', 'status'])
export class TierRouting {
  @PrimaryUuidV7Column() id!: string;
  @Column({ type: 'enum', enum: TierKeyENUM, enumName: 'tier_routings_tier_key_enum' }) tierKey!: TierKeyENUM;
  @Column({ type: 'varchar', length: 16 }) version!: string;
  @Column({ type: 'varchar', length: 16, default: 'DRAFT' }) status!: 'DRAFT' | 'PUBLISHED';
  @Column({ type: 'jsonb' }) candidates!: RoutedCandidate[];
  @Column({ type: 'jsonb' }) capabilityFloor!: CapabilityFloorDTO;
  @Column({ type: 'jsonb' }) slaProfile!: SlaProfileDTO;
  /** The latest one is what a step without a pinned version runs on. */
  @Column({ type: 'timestamp with time zone', nullable: true }) publishedAt!: Date | null;
  /** Without a foreign key, as in the audit log: it stays when the user is gone. */
  @Column({ type: 'uuid', nullable: true }) publishedByUserId!: string | null;
  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt!: Date;
  /** One more with every change. An edit or a publish names the one that its author has seen. */
  @VersionColumn({ type: 'integer', default: 1 }) revision!: number;
}
