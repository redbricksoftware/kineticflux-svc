import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity('component_ai_metadata')
export class ComponentAIMetadata {
  @PrimaryColumn({ type: 'text' })
  componentId!: string;

  @Column({ type: 'text', nullable: true })
  aiSummary!: string | null;

  @Column({ type: 'text', nullable: true })
  aiSystemPromptNotes!: string | null;

  @CreateDateColumn({ type: 'timestamp with time zone' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamp with time zone' })
  updatedAt!: Date;
}
