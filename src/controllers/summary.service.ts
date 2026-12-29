import { MilkEntry } from '../models/MilkEntry';
import { formatEntryDate, parseEntryDate } from '../utils/dates';
import { round2, Shift, MilkType } from '../utils/domain';

export interface Totals {
  litres: number;
  amount: number;
  entries: number;
}

const ZERO: Totals = { litres: 0, amount: 0, entries: 0 };

const totalsFrom = (r?: any): Totals =>
  r ? { litres: round2(r.litres), amount: round2(r.amount), entries: r.entries } : { ...ZERO };

/** One shift's totals within a day, plus its average fat. */
export interface ShiftDay extends Totals {
  /** Litre-weighted average fat, or null when the shift has no entries. */
  fat: number | null;
}

const ZERO_SHIFT: ShiftDay = { ...ZERO, fat: null };

/**
 * Collapse the per-(date, shift) aggregation into one row per day, so the
 * records table renders तारीख | सुबह | शाम | दिन की कुल in a single pass.
 */
function dailyRows(rows: any[]) {
  const byDate = new Map<string, { morning: ShiftDay; evening: ShiftDay }>();
  for (const r of rows) {
    const date = formatEntryDate(r._id.date);
    let day = byDate.get(date);
    if (!day) {
      day = { morning: { ...ZERO_SHIFT }, evening: { ...ZERO_SHIFT } };
      byDate.set(date, day);
    }
    day[r._id.shift as Shift] = {
      ...totalsFrom(r),
      fat: r.litres > 0 ? round2(r.fatLitres / r.litres) : null,
    };
  }

  // The aggregation sorted dates descending; Map preserves insertion order.
  return [...byDate].map(([date, d]) => ({
    date,
    morning: d.morning,
    evening: d.evening,
    litres: round2(d.morning.litres + d.evening.litres),
    amount: round2(d.morning.amount + d.evening.amount),
    entries: d.morning.entries + d.evening.entries,
  }));
}

export interface SummaryFilters {
  shift?: Shift;
  milkType?: MilkType;
}

/**
 * One aggregation producing overall / per-shift / per-type / per-day totals
 * for a dairy and date window. Used by both the dashboard and the reports.
 *
 * Optional shift/milkType narrow the window the same way the PDF does, so the
 * on-screen summary and the downloaded report always agree.
 */
export async function buildSummary(
  dairyId: unknown,
  from: string,
  to: string,
  filters: SummaryFilters = {},
) {
  const match: Record<string, unknown> = {
    dairyId,
    entryDate: { $gte: parseEntryDate(from), $lte: parseEntryDate(to) },
  };
  if (filters.shift) match.shift = filters.shift;
  if (filters.milkType) match.milkType = filters.milkType;

  const [agg] = await MilkEntry.aggregate([
    { $match: match },
    {
      $facet: {
        overall: [{ $group: { _id: null, litres: { $sum: '$quantityLitres' }, amount: { $sum: '$totalAmount' }, entries: { $sum: 1 } } }],
        byShift: [{ $group: { _id: '$shift', litres: { $sum: '$quantityLitres' }, amount: { $sum: '$totalAmount' }, entries: { $sum: 1 } } }],
        byType: [{ $group: { _id: '$milkType', litres: { $sum: '$quantityLitres' }, amount: { $sum: '$totalAmount' }, entries: { $sum: 1 } } }],
        byDay: [
          {
            $group: {
              _id: { date: '$entryDate', shift: '$shift' },
              litres: { $sum: '$quantityLitres' },
              amount: { $sum: '$totalAmount' },
              entries: { $sum: 1 },
              // Litre-weighted fat: a day's cans at different fats must average
              // by volume, not by entry count.
              fatLitres: { $sum: { $multiply: ['$fatPercentage', '$quantityLitres'] } },
            },
          },
          { $sort: { '_id.date': -1 } },
        ],
      },
    },
  ]);

  const pick = (rows: any[], key: string) => totalsFrom(rows.find(r => r._id === key));

  return {
    from,
    to,
    overall: totalsFrom(agg.overall[0]),
    morning: pick(agg.byShift, 'morning'),
    evening: pick(agg.byShift, 'evening'),
    buffalo: pick(agg.byType, 'buffalo'),
    cow: pick(agg.byType, 'cow'),
    daily: dailyRows(agg.byDay),
  };
}

export type Summary = Awaited<ReturnType<typeof buildSummary>>;
