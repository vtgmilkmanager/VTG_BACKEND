import { Schema, model, InferSchemaType, HydratedDocument } from 'mongoose';
import { MILK_TYPES, RATE_MODES, RATE_MAX } from '../utils/domain';

/**
 * A dated rate for one milk type. The dairy's current rateSettings is the
 * latest of these; everything on or after `effectiveFrom` is priced by it
 * until a later change supersedes it.
 *
 * Back-dating is the point of the collection: the dairy often learns of a
 * rate rise days after it took effect, so saving one here recalculates the
 * entries already recorded in that window.
 */
const rateChangeSchema = new Schema(
  {
    dairyId: { type: Schema.Types.ObjectId, ref: 'Dairy', required: true, index: true },
    milkType: { type: String, enum: MILK_TYPES, required: true },
    // UTC midnight, like MilkEntry.entryDate.
    effectiveFrom: { type: Date, required: true },
    rateMode: { type: String, enum: RATE_MODES, required: true },
    rate: { type: Number, required: true, min: 0, max: RATE_MAX },
  },
  { timestamps: true },
);

// One rate per type per day: re-saving the same date overwrites rather than
// stacking two rates whose order would then be ambiguous.
rateChangeSchema.index({ dairyId: 1, milkType: 1, effectiveFrom: 1 }, { unique: true });

export type RateChangeDoc = HydratedDocument<InferSchemaType<typeof rateChangeSchema>>;
export const RateChange = model('RateChange', rateChangeSchema);
