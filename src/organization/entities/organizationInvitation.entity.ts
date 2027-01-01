import { Organization, PrimaryUuidV7Column, Role, User } from '@kineticflux/shared-dto';
import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, UpdateDateColumn } from 'typeorm';

/**
 * Pending, expired, accepted, or withdrawn invitation to join an organization.
 * Only the SHA-256 hex digest of the emailed token is stored — the plaintext
 * token never leaves the outbound email link fragment.
 */
@Entity('organization_invitations')
export class OrganizationInvitation {
  @PrimaryUuidV7Column()
  invitationId!: string;

  @Column({ type: 'uuid' })
  organizationId!: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'organizationId' })
  organization?: Organization;

  @Column({ type: 'text' })
  email!: string;

  @Column({ type: 'uuid' })
  roleId!: string;

  @ManyToOne(() => Role)
  @JoinColumn({ name: 'roleId' })
  role?: Role;

  @Column({ type: 'uuid' })
  invitedByUserId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'invitedByUserId' })
  invitedBy?: User;

  @Column({ type: 'text' })
  tokenHash!: string;

  @Column({ type: 'timestamptz' })
  expiresAt!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  acceptedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  acceptedByUserId!: string | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'acceptedByUserId' })
  acceptedBy?: User | null;

  @Column({ type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  revokedByUserId!: string | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'revokedByUserId' })
  revokedBy?: User | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdDate!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedDate!: Date;
}
