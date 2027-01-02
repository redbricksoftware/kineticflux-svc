import { ApiProperty } from '@nestjs/swagger';
import { IsISO8601, Matches } from 'class-validator';

const DAY = /^2\d{3}-\d{2}-\d{2}$/;
const message = '$property must be a day such as 2027-01-31';

export class TokenUseQueryDTO {
  @ApiProperty({ description: 'First day, in UTC.', example: '2027-01-01' })
  @Matches(DAY, { message })
  @IsISO8601({ strict: true }, { message })
  from!: string;

  @ApiProperty({ description: 'Last day, in UTC. It is included. At most 366 days in all.', example: '2027-01-31' })
  @Matches(DAY, { message })
  @IsISO8601({ strict: true }, { message })
  to!: string;
}

const count = (description: string) => ApiProperty({ description: `${description} A whole number as text.`, type: String, example: '1200' });

export class TokenUseTotalsDTO {
  @count('Input tokens, without those read from the cache or written to it.') inputTokens!: string;
  @count('Output tokens, with those of reasoning.') outputTokens!: string;
  @count('Input tokens that the vendor read from its cache.') cacheReadTokens!: string;
  @count('Input tokens that the vendor wrote to its cache.') cacheWriteTokens!: string;
  @count('Reported calls. An agent step and an answer of the assistant count as one.') calls!: string;
}

export class TokenUseRowDTO extends TokenUseTotalsDTO {
  @ApiProperty({ description: 'Day in UTC.', example: '2027-01-31' }) day!: string;
  @ApiProperty({ description: '"kf-tier" when a tier chose the model, "unknown" when nobody reported it.', example: 'anthropic' }) vendor!: string;
  @ApiProperty({ description: 'The model, or the key of the tier.', example: 'claude-sonnet-5-6' }) model!: string;
  @ApiProperty({ description: 'Estimate at the prices of today, in millionths of a US dollar. Null when the price is not known.', type: String, nullable: true, example: '7000' }) estimatedCostMicros!: string | null;
}

export class TokenUseDTO {
  @ApiProperty({ example: '2027-01-01' }) from!: string;
  @ApiProperty({ example: '2027-01-31' }) to!: string;
  @ApiProperty({ type: TokenUseTotalsDTO }) totals!: TokenUseTotalsDTO;
  @ApiProperty({ description: 'One for each day and model with use.', type: [TokenUseRowDTO] }) rows!: TokenUseRowDTO[];
  @ApiProperty({ description: 'Whether this installation has token-svc, and so the pages with credits, flows and single calls.', type: Boolean }) hasTokenSvc!: boolean;
}
