import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  ChangePasswordDTO,
  LoginDTO,
  LoginResponseDTO,
  PasswordResetConfirmDTO,
  PasswordResetRequestDTO,
  ProfileResponseDTO,
  RefreshTokenRequestDTO,
  UpdateProfileDTO,
  UserAccessResponseDTO,
  UserSummaryDTO,
} from '@integrationbuilder/shared-dto';
import { CurrentUser } from '../decorators/user.decorator';
import type { RequestUser } from '../decorators/user.decorator';
import { AccessTokenGuard } from '../guards/accessToken.guard';
import { RefreshTokenGuard } from '../guards/refreshToken.guard';
import { AuthService } from '../services/auth.service';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() dto: LoginDTO): Promise<LoginResponseDTO> {
    return this.auth.login(dto);
  }

  @Post('refresh_token')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RefreshTokenGuard)
  refresh(
    @Body() _dto: RefreshTokenRequestDTO,
    @CurrentUser()
    user:
      | { sub: string; jti: string }
      | { payload: { sub: string; jti: string } },
  ): Promise<LoginResponseDTO> {
    // RefreshTokenStrategy.validate returns { payload, rawToken } — pull the payload out either way.
    const payload = (user as any).payload ?? user;
    return this.auth.refresh({ sub: payload.sub, jti: payload.jti });
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(RefreshTokenGuard)
  async logout(
    @Body() _dto: RefreshTokenRequestDTO,
    @CurrentUser() user: any,
  ): Promise<void> {
    const payload = user.payload ?? user;
    await this.auth.logout({ sub: payload.sub, jti: payload.jti });
  }

  @Post('change-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(AccessTokenGuard)
  async changePassword(
    @CurrentUser() user: RequestUser,
    @Body() dto: ChangePasswordDTO,
  ): Promise<void> {
    await this.auth.changePassword(user.sub, dto);
  }

  @Post('password-reset/request')
  @HttpCode(HttpStatus.NO_CONTENT)
  async requestPasswordReset(
    @Body() dto: PasswordResetRequestDTO,
  ): Promise<void> {
    await this.auth.requestPasswordReset(dto);
  }

  @Post('password-reset/confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  async confirmPasswordReset(
    @Body() dto: PasswordResetConfirmDTO,
  ): Promise<void> {
    await this.auth.confirmPasswordReset(dto);
  }

  @Patch('update-profile')
  @UseGuards(AccessTokenGuard)
  updateProfile(
    @CurrentUser() user: RequestUser,
    @Body() dto: UpdateProfileDTO,
  ): Promise<UserSummaryDTO> {
    return this.auth.updateProfile(user.sub, dto);
  }

  @Get('profile')
  @UseGuards(AccessTokenGuard)
  profile(@CurrentUser() user: RequestUser): Promise<ProfileResponseDTO> {
    return this.auth.getProfile(user.sub);
  }

  @Get('useraccess')
  @UseGuards(AccessTokenGuard)
  useraccess(@CurrentUser() user: RequestUser): Promise<UserAccessResponseDTO> {
    return this.auth.getUserAccess(user.sub);
  }
}
