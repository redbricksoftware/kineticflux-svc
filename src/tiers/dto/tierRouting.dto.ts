import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsDefined, IsEnum, IsInt, IsNotIn, IsString, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import { CapabilityFloorDTO, ModelCapabilityDTO, SlaProfileDTO, TierCandidateDTO } from '@kineticflux/shared-dto/tiers/index';

/** Only what is left out is left out: `null` is refused, for no column of a draft can be empty. */
const given = (_body: object, value: unknown): boolean => value !== undefined;

/** The body for a new draft of a tier-version. */
export class CreateTierRoutingDTO {
  @ApiProperty({ enum: TierKeyENUM, enumName: 'TierKeyENUM' })
  @IsEnum(TierKeyENUM)
  tierKey!: TierKeyENUM;

  /** A step that pins `latest` takes the latest one, so no version can have that name. */
  @ApiProperty({ type: String, minLength: 1, maxLength: 16, example: '1.0' })
  @IsString()
  @MinLength(1)
  @MaxLength(16)
  @IsNotIn(['latest'])
  version!: string;

  /** In the order in which they are tried. */
  @ApiProperty({ type: [TierCandidateDTO], minItems: 1, maxItems: 20 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => TierCandidateDTO)
  candidates!: TierCandidateDTO[];

  @ApiProperty({ type: CapabilityFloorDTO })
  @IsDefined()
  @ValidateNested()
  @Type(() => CapabilityFloorDTO)
  capabilityFloor!: CapabilityFloorDTO;

  @ApiProperty({ type: SlaProfileDTO })
  @IsDefined()
  @ValidateNested()
  @Type(() => SlaProfileDTO)
  slaProfile!: SlaProfileDTO;
}

const EXPECTED_REVISION = 'The `revision` of the draft as it was read. If it was changed since, nothing is done: 409 TIER_DRAFT_CHANGED, with the draft as it is now in `current`.';

/** A field that is given replaces the whole field. The tier and the version name the draft: for another one, delete it and create that. */
export class UpdateTierRoutingDTO extends PartialType(OmitType(CreateTierRoutingDTO, ['tierKey', 'version'] as const), { skipNullProperties: false }) {
  @ApiPropertyOptional({ type: 'integer', minimum: 1, description: EXPECTED_REVISION })
  @ValidateIf(given)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  expectedRevision?: number;
}

export class PublishTierRoutingDTO {
  @ApiPropertyOptional({ type: 'integer', minimum: 1, description: `${EXPECTED_REVISION} Without it the draft is published as it is.` })
  @ValidateIf(given)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  expectedRevision?: number;
}

/** Why a tier-version cannot be published or, when it is, why a candidate is not used. */
export type TierProblemCode = 'TIER_PROVIDER_NOT_SUPPORTED' | 'TIER_KEY_MISSING' | 'TIER_MODEL_UNKNOWN' | 'TIER_MODEL_RETIRED' | 'TIER_MODEL_BELOW_FLOOR';

export class TierProblemDTO {
  @ApiProperty({ type: String, example: 'TIER_KEY_MISSING' }) code!: TierProblemCode;
  @ApiProperty() provider!: string;
  @ApiProperty() modelSlug!: string;
  @ApiProperty() message!: string;
}

export class TierWarningDTO {
  @ApiProperty({ type: String, example: 'TIER_NO_FALLBACK' }) code!: 'TIER_NO_FALLBACK';
  @ApiProperty() message!: string;
}

export class TierCheckDTO {
  @ApiProperty({ type: [TierProblemDTO], description: 'What keeps it from being published. Of a published one: what does not hold any more.' }) problems!: TierProblemDTO[];
  @ApiProperty({ type: [TierWarningDTO] }) warnings!: TierWarningDTO[];
}

/** A candidate as it is stored: a published one has the capabilities that were checked. */
export class RoutedCandidateDTO extends TierCandidateDTO {
  @ApiPropertyOptional({ type: ModelCapabilityDTO }) capabilities?: ModelCapabilityDTO;
}

/** A tier-version as platform staff see it. */
export class TierRoutingDTO {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ enum: TierKeyENUM, enumName: 'TierKeyENUM' }) tierKey!: TierKeyENUM;
  @ApiProperty() version!: string;
  @ApiProperty({ enum: ['DRAFT', 'PUBLISHED'] }) status!: 'DRAFT' | 'PUBLISHED';
  @ApiProperty({ type: [RoutedCandidateDTO] }) candidates!: RoutedCandidateDTO[];
  @ApiProperty({ type: CapabilityFloorDTO }) capabilityFloor!: CapabilityFloorDTO;
  @ApiProperty({ type: SlaProfileDTO }) slaProfile!: SlaProfileDTO;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) publishedAt!: Date | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) publishedByUserId!: string | null;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: Date;
  @ApiProperty({ type: 'integer' }) revision!: number;
}

export class PublishedTierRoutingDTO extends TierRoutingDTO {
  @ApiProperty({ type: [TierWarningDTO] }) warnings!: TierWarningDTO[];
}

export class TierRoutingListDTO {
  @ApiProperty({ type: [TierRoutingDTO] }) items!: TierRoutingDTO[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
