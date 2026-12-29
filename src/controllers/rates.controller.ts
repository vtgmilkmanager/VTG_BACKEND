import { RequestHandler } from 'express';
import { z } from 'zod';
import { RateChange } from '../models/RateChange';
import { recalcFrom } from '../utils/rateFor';
import { RATE_MODES, RATE_MAX, MILK_TYPES } from '../utils/domain';
import { parseEntryDate, formatEntryDate, todayIST } from '../utils/dates';
import { asyncHandler } from '../middleware/errorHandler';
import { badRequest, notFound } from '../middleware/errors';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (YYYY-MM-DD)');

const rate = z.object({
  rateMode: z.enum(RATE_MODES),
  rate: z.coerce.number().min(0, 'रेट ऋणात्मक नहीं हो सकता').max(RATE_MAX),
});

/**
 * Either or both milk types may be updated in one call.
 *
 * `effectiveFrom` is what makes a rate dated. Omitting it means "from today",
 * which is what the plain rate screen sends.
 */
export const updateRatesSchema = z
  .object({
    buffalo: rate.optional(),
    cow: rate.optional(),
    effectiveFrom: ymd.optional(),
  })
  .refine(v => v.buffalo || v.cow, { message: 'कम से कम एक रेट भेजें' });

export const rateHistorySchema = z.object({
  milkType: z.enum(MILK_TYPES).optional(),
});

export const rateChangeIdSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{24}$/i, 'गलत रेट'),
});

const serializeChange = (c: any) => ({
  id: String(c._id),
  milkType: c.milkType,
  effectiveFrom: formatEntryDate(c.effectiveFrom),
  rateMode: c.rateMode,
  rate: c.rate,
  createdAt: c.createdAt,
});

export const getRates: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ ok: true, data: req.dairy!.rateSettings });
});

/**
 * Save a rate from a given date.
 *
 * The date may be in the past: the dairy often learns of a rise days after it
 * took effect. Every entry of that milk type on or after the date is then
 * re-priced, so the old records show the new rate's amounts -- which is the
 * whole point of dating a rate rather than just overwriting the current one.
 *
 * `rateSettings` keeps mirroring the latest-dated rate, so everything still
 * reading it (dashboard, entry form preview) needs no change.
 */
export const updateRates: RequestHandler = asyncHandler(async (req, res) => {
  const dairy = req.dairy!;
  const body = req.body as z.infer<typeof updateRatesSchema>;

  const today = todayIST();
  const effectiveFrom = parseEntryDate(body.effectiveFrom ?? today);
  if (effectiveFrom.getTime() > parseEntryDate(today).getTime()) {
    throw badRequest('भविष्य की तारीख से रेट लागू नहीं कर सकते', 'future_date');
  }

  const recalculated: Record<string, { updated: number; amountDelta: number }> = {};

  for (const type of MILK_TYPES) {
    const next = body[type];
    if (!next) continue;

    // Upsert: re-saving the same date corrects that day's rate rather than
    // stacking two rates whose order would be ambiguous.
    await RateChange.updateOne(
      { dairyId: dairy._id, milkType: type, effectiveFrom },
      { $set: { rateMode: next.rateMode, rate: next.rate } },
      { upsert: true },
    );

    // The current setting is whichever dated rate is latest -- not
    // necessarily the one just saved, when an older date was back-filled.
    const latest = await RateChange.findOne({ dairyId: dairy._id, milkType: type })
      .sort({ effectiveFrom: -1 })
      .lean();
    if (latest) dairy.rateSettings[type] = { rateMode: latest.rateMode, rate: latest.rate };

    recalculated[type] = await recalcFrom(dairy, type, effectiveFrom);
  }
  await dairy.save();

  res.json({
    ok: true,
    data: {
      buffalo: dairy.rateSettings.buffalo,
      cow: dairy.rateSettings.cow,
      effectiveFrom: formatEntryDate(effectiveFrom),
      recalculated,
    },
  });
});

/** Every dated rate, newest first, for the history list on the rate screen. */
export const getRateHistory: RequestHandler = asyncHandler(async (req, res) => {
  const q = req.query as z.infer<typeof rateHistorySchema>;
  const filter: Record<string, unknown> = { dairyId: req.dairy!._id };
  if (q.milkType) filter.milkType = q.milkType;

  const items = await RateChange.find(filter).sort({ effectiveFrom: -1 }).lean();
  res.json({ ok: true, data: { items: items.map(serializeChange) } });
});

/**
 * Remove a dated rate entered by mistake, and re-price from its date so the
 * entries it had claimed fall back to whichever rate actually governs them.
 */
export const deleteRateChange: RequestHandler = asyncHandler(async (req, res) => {
  const dairy = req.dairy!;
  const gone = await RateChange.findOneAndDelete({
    _id: req.params.id,
    dairyId: dairy._id,
  });
  if (!gone) throw notFound('रेट नहीं मिला');

  const latest = await RateChange.findOne({ dairyId: dairy._id, milkType: gone.milkType })
    .sort({ effectiveFrom: -1 })
    .lean();
  if (latest) dairy.rateSettings[gone.milkType] = { rateMode: latest.rateMode, rate: latest.rate };
  await dairy.save();

  const recalculated = await recalcFrom(dairy, gone.milkType, gone.effectiveFrom);

  res.json({ ok: true, data: { id: String(gone._id), recalculated } });
});
