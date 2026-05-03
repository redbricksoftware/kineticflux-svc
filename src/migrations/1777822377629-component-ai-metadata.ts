import { MigrationInterface, QueryRunner } from "typeorm";

export class ComponentAiMetadata1777822377629 implements MigrationInterface {
    name = 'ComponentAiMetadata1777822377629'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "component_ai_metadata" ("componentId" text NOT NULL, "aiSummary" text, "aiSystemPromptNotes" text, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_9af692889c5bc215bc9b3114b4d" PRIMARY KEY ("componentId"))`);
        await queryRunner.query(`ALTER TABLE "Flows" ALTER COLUMN "data" SET DEFAULT '{"nodes":[],"edges":[],"viewport":{"x":0,"y":0,"zoom":1}}'`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "Flows" ALTER COLUMN "data" SET DEFAULT '{"edges": [], "nodes": [], "viewport": {"x": 0, "y": 0, "zoom": 1}}'`);
        await queryRunner.query(`DROP TABLE "component_ai_metadata"`);
    }

}
