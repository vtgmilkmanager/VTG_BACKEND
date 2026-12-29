import { RateChange } from '../models/RateChange';
import { MilkEntry } from '../models/MilkEntry';
import { calculateAmount } from './calculateAmount';
import { RateMode, MilkType } from './domain';
import { DairyDoc } from '../models/Dairy';

export interface ResolvedRate {
  rateMode: RateMode;
  rate: number;
}

/**
 * Pick the dated rate in force on `on` from a type's change list.
 *
 * `changes` must be ascending by effectiveFrom. Returns null when the date
 * predates every change, in which case the caller falls back to the dairy's
 * rateSettings -- entries recorded before dated rates existed keep working.
 */
export function rateOn(
  changes: Array<{ effectiveFrom: Date; rateMode: RateMode; rate: number }>,
  on: Date,
): ResolvedRate | null {
  let found: ResolvedRate | null = null;
  for (const c of changes) {
    if (c.effectiveFrom.getTime() > on.getTime()) break;
    found = { rateMode: c.rateMode, rate: c.rate };
  }
  return found;
}

/** The rate to price a single entry at: dated rate if any, else the dairy's current one. */
export async function resolveRate(
  dairy: DairyDoc,
  milkType: MilkType,
  entryDate: Date,
): Promise<ResolvedRate> {
  const changes = await RateChange.find({ dairyId: dairy._id, milkType, effectiveFrom: { $lte: entryDate } })
    .sort({ effectiveFrom: 1 })
    .lean();
  return rateOn(changes as any, entryDate) ?? dairy.rateSettings[milkType];
}

/**
 * Re-price every entry of one milk type on or after `from`.
 *
 * Called after a rate is saved with a back-dated effectiveFrom. Each entry is
 * re-resolved against the full change list, so a change slotted between two
 * others only affects the days it actually owns.
 *
 * Returns how many rows changed, for the confirmation the app shows.
 */
export async function recalcFrom(
  dairy: DairyDoc,
  milkType: MilkType,
  from: Date,
): Promise<{ updated: number; amountDelta: number }> {
  const [changes, entries] = await Promise.all([
    RateChange.find({ dairyId: dairy._id, milkType }).sort({ effectiveFrom: 1 }).lean(),
    MilkEntry.find({ dairyId: dairy._id, milkType, entryDate: { $gte: from } }),
  ]);

  let updated = 0;
  let amountDelta = 0;
  const ops: any[] = [];

  for (const e of entries) {
    const r = rateOn(changes as any, e.entryDate) ?? dairy.rateSettings[milkType];
    const totalAmount = calculateAmount({
      quantityLitres: e.quantityLitres,
      fatPercentage: e.fatPercentage,
      rateMode: r.rateMode,
      appliedRate: r.rate,
    });
    if (e.appliedRate === r.rate && e.rateMode === r.rateMode && e.totalAmount === totalAmount) continue;

    amountDelta += totalAmount - e.totalAmount;
    updated += 1;
    ops.push({
      updateOne: {
        filter: { _id: e._id },
        update: { $set: { rateMode: r.rateMode, appliedRate: r.rate, totalAmount } },
      },
    });
  }

  // ponytail: one bulkWrite, no batching. Fine for a single dairy's history;
  // chunk it if a dairy ever holds six figures of entries.
  if (ops.length) await MilkEntry.bulkWrite(ops);

  return { updated, amountDelta: Math.round(amountDelta * 100) / 100 };
}
