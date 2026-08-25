import { IsString, MaxLength } from 'class-validator';

/**
 * `GET /api/printer/paper/next-tray` — which cassette the print client should
 * pull the next chunk from.
 *
 * snake_case, matching the dialect the Go client already marshals for
 * `ReportProgressDto` and the device endpoints.
 *
 * `device_id` is a reported attribute and never a credential: the tenant comes
 * from the verified session, and this only narrows *within* the printer the
 * caller has already proven they are. See `DeviceIdentityService`'s THE ONE
 * RULE.
 */
export class NextPaperTrayDto {
  @IsString()
  @MaxLength(255)
  device_id!: string;
}
