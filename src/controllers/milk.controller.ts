import { RequestHandler } from 'express';
import { z } from 'zod';
import { MilkEntry } from '../models/MilkEntry';
import { MILK_TYPES, SHIFTS, FAT_MIN, FAT_MAX, QTY_MAX, round2 } from '../utils/domain';
import { calculateAmount } from '../utils/calculateAmount';
import { parseEntryDate, formatEntryDate, todayIST } from '../utils/dates';
import { asyncHandler } from '../middleware/errorHandler';
import { badRequest, notFound } from '../middleware/errors';
import { resolveRate } from '../utils/rateFor';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (YYYY-MM-DD)');

export const createMilkSchema = z.object({
  entryDate: ymd.optional(),
  shift: z.enum(SHIFTS),
  milkType: z.enum(MILK_TYPES),
  quantityLitres: z.coerce.number().positive('मात्रा 0 से अधिक होनी चाहिए').max(QTY_MAX),
  fatPercentage: z.coerce.number().min(FAT_MIN).max(FAT_MAX),
});

/** Edit: every field optional, but at least one must change. */
export const updateMilkSchema = z
  .object({
    entryDate: ymd.optional(),
    shift: z.enum(SHIFTS).optional(),
    milkType: z.enum(MILK_TYPES).optional(),
    quantityLitres: z.coerce.number().positive('मात्रा 0 से अधिक होनी चाहिए').max(QTY_MAX).optional(),
    fatPercentage: z.coerce.number().min(FAT_MIN).max(FAT_MAX).optional(),
  })
  .refine(v => Object.keys(v).length > 0, { message: 'बदलने के लिए कुछ नहीं भेजा' });

export const entryIdSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{24}$/i, 'गलत एंट्री'),
});

export const listMilkSchema = z.object({
  from: ymd.optional(),
  to: ymd.optional(),
  shift: z.enum(SHIFTS).optional(),
  milkType: z.enum(MILK_TYPES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const serializeEntry = (e: any) => ({
  id: String(e._id),
  entryDate: formatEntryDate(e.entryDate),
  shift: e.shift,
  milkType: e.milkType,
  quantityLitres: e.quantityLitres,
  fatPercentage: e.fatPercentage,
  rateMode: e.rateMode,
  appliedRate: e.appliedRate,
  totalAmount: e.totalAmount,
  createdAt: e.createdAt,
});

/**
 * Create an entry. The rate comes from the dated rate in force on the entry's
 * date (falling back to the dairy's current setting), and the amount is always
 * recomputed here -- a client-sent amount is never trusted.
 */
export const createMilkEntry: RequestHandler = asyncHandler(async (req, res) => {
  const dairy = req.dairy!;
  const body = req.body as z.infer<typeof createMilkSchema>;

  const entryDate = parseEntryDate(body.entryDate ?? todayIST());
  if (entryDate.getTime() > parseEntryDate(todayIST()).getTime()) {
    throw badRequest('भविष्य की तारीख नहीं चुन सकते', 'future_date');
  }

  // The rate in force on the entry's own date, not merely the current one, so
  // a back-dated entry is priced by the rate that actually applied that day.
  const { rateMode, rate } = await resolveRate(dairy, body.milkType, entryDate);
  if (!rate || rate <= 0) {
    throw badRequest('पहले रेट सेटिंग में रेट सेव करें', 'rate_not_set');
  }

  const quantityLitres = round2(body.quantityLitres);
  const fatPercentage = round2(body.fatPercentage);
  const totalAmount = calculateAmount({
    quantityLitres,
    fatPercentage,
    rateMode,
    appliedRate: rate,
  });

  const entry = await MilkEntry.create({
    dairyId: dairy._id,
    entryDate,
    shift: body.shift,
    milkType: body.milkType,
    quantityLitres,
    fatPercentage,
    rateMode,
    appliedRate: rate,
    totalAmount,
  });

  res.status(201).json({ ok: true, data: serializeEntry(entry) });
});

/** Build a dairy-scoped filter. dairyId is always forced from the session. */
export function entryFilter(dairyId: unknown, q: z.infer<typeof listMilkSchema>) {
  const filter: Record<string, any> = { dairyId };
  if (q.from || q.to) {
    filter.entryDate = {};
    if (q.from) filter.entryDate.$gte = parseEntryDate(q.from);
    if (q.to) filter.entryDate.$lte = parseEntryDate(q.to);
  }
  if (q.shift) filter.shift = q.shift;
  if (q.milkType) filter.milkType = q.milkType;
  return filter;
}

export const listMilkEntries: RequestHandler = asyncHandler(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof listMilkSchema>;
  const filter = entryFilter(req.dairy!._id, q);

  const [items, total] = await Promise.all([
    MilkEntry.find(filter)
      .sort({ entryDate: -1, createdAt: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .lean(),
    MilkEntry.countDocuments(filter),
  ]);

  res.json({
    ok: true,
    data: {
      items: items.map(serializeEntry),
      page: q.page,
      limit: q.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / q.limit)),
    },
  });
});

/**
 * Edit an entry. Quantity/fat/date/shift/type may all change; the rate is
 * always re-resolved for the resulting date and the amount recomputed, so a
 * corrected entry can never keep a stale price.
 */
export const updateMilkEntry: RequestHandler = asyncHandler(async (req, res) => {
  const dairy = req.dairy!;
  const body = req.body as z.infer<typeof updateMilkSchema>;

  // dairyId in the filter, not a post-fetch check: another dairy's id must
  // read as "not found", never as someone else's row.
  const entry = await MilkEntry.findOne({ _id: req.params.id, dairyId: dairy._id });
  if (!entry) throw notFound('एंट्री नहीं मिली');

  if (body.entryDate) {
    const d = parseEntryDate(body.entryDate);
    if (d.getTime() > parseEntryDate(todayIST()).getTime()) {
      throw badRequest('भविष्य की तारीख नहीं चुन सकते', 'future_date');
    }
    entry.entryDate = d;
  }
  if (body.shift) entry.shift = body.shift;
  if (body.milkType) entry.milkType = body.milkType;
  if (body.quantityLitres !== undefined) entry.quantityLitres = round2(body.quantityLitres);
  if (body.fatPercentage !== undefined) entry.fatPercentage = round2(body.fatPercentage);

  const { rateMode, rate } = await resolveRate(dairy, entry.milkType, entry.entryDate);
  if (!rate || rate <= 0) {
    throw badRequest('पहले रेट सेटिंग में रेट सेव करें', 'rate_not_set');
  }
  entry.rateMode = rateMode;
  entry.appliedRate = rate;
  entry.totalAmount = calculateAmount({
    quantityLitres: entry.quantityLitres,
    fatPercentage: entry.fatPercentage,
    rateMode,
    appliedRate: rate,
  });
  await entry.save();

  res.json({ ok: true, data: serializeEntry(entry) });
});

/** Delete an entry. The app confirms first; the server just needs ownership. */
export const deleteMilkEntry: RequestHandler = asyncHandler(async (req, res) => {
  const entry = await MilkEntry.findOneAndDelete({
    _id: req.params.id,
    dairyId: req.dairy!._id,
  });
  if (!entry) throw notFound('एंट्री नहीं मिली');

  res.json({ ok: true, data: { id: String(entry._id) } });
});
