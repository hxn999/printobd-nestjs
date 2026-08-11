import { OmitType, PartialType } from '@nestjs/mapped-types';
import { CreateRateCardDto } from './create-rate-card.dto';

/**
 * Edits a draft. `cloneFromId` is dropped: cloning is a creation-time choice,
 * and honouring it here would silently overwrite edits already made to this
 * draft.
 *
 * `rates` is a *partial* grid, upserted by (printColor, sides, tier) — so
 * retuning one tier of one combination is a three-field request, not a
 * resubmission of all twelve prices. Entries not named are left alone; there is
 * no way to delete one, because a card missing an entry cannot be activated
 * anyway.
 */
export class UpdateRateCardDto extends PartialType(
  OmitType(CreateRateCardDto, ['cloneFromId'] as const),
) {}
