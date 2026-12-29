import { RequestHandler } from 'express';
import { z } from 'zod';
import { WeeklyNotice } from '../models/WeeklyNotice';
import { buildSummary } from './summary.service';
import { parseEntryDate, formatEntryDate, todayIST } from '../utils/dates';
import { asyncHandler } from '../middleware/errorHandler';

export const updateNoticeSchema = z.object({
  enabled: z.boolean(),
  startDay: z.coerce.number().int().min(0).max(6),
  endDay: z.coerce.number().int().min(0).max(6),
  title: z.string().trim().max(80).optional(),
  message: z.string().trim().max(300).optional(),
});

const DAY_MS = 24 * 60 * 60 * 1000;
const shift = (ymd: string, days: number) =>
  formatEntryDate(new Date(parseEntryDate(ymd).getTime() + days * DAY_MS));

/** The single settings row, created with defaults on first access. */
async function settings() {
  return (await WeeklyNotice.findOne()) ?? (await WeeklyNotice.create({}));
}

/**
 * The window a notice shown on `today` covers.
 *
 * The popup is a payout summary, so it totals the week that has just *ended*,
 * not the one starting now. Running it forward from today was the bug behind
 * the all-zero popup: nothing has been recorded yet in a future window.
 *
 * `today` is the configured startDay (the caller has checked). The window
 * ends on the most recent endDay at or before today, and opens on the
 * startDay before that. A Thursday→Tuesday setting shown on Thursday
 * therefore covers the Thursday a week ago through this Tuesday.
 *
 * A same-weekday setting (Tue→Tue) shown on Tuesday covers the seven days
 * ending last Tuesday.
 *
 * When start and end are the same weekday the window is a full 7 days, not a
 * single one -- a one-day "week" is never what an admin means by it.
 */
export function noticeWindow(today: string, startDay: number, endDay: number) {
  // Days back from today to the most recent endDay strictly before today.
  // 0 would mean today itself, which is the startDay and has barely begun.
  const backToEnd = (startDay - endDay + 7) % 7 || 7;
  const to = shift(today, -backToEnd);
  // Both ends inclusive, so a 7-day window spans 6 days of travel back. The
  // `|| 6` makes start==end a full week rather than a single day.
  const span = (endDay - startDay + 7) % 7 || 6;
  return { from: shift(to, -span), to };
}

/**
 * Dairy-facing: the notice to show today, or null.
 *
 * Returns null unless the feature is on and today is the configured start
 * weekday, so the app can call this on every launch and simply render what
 * it gets back.
 */
export const getTodayNotice: RequestHandler = asyncHandler(async (req, res) => {
  const cfg = await settings();
  const today = todayIST();
  const todayDow = parseEntryDate(today).getUTCDay();

  if (!cfg.enabled || todayDow !== cfg.startDay) {
    res.json({ ok: true, data: { notice: null } });
    return;
  }

  const { from, to } = noticeWindow(today, cfg.startDay, cfg.endDay);
  const summary = await buildSummary(req.dairy!._id, from, to);

  res.json({
    ok: true,
    data: {
      notice: {
        // Lets the app remember "already shown" without a server round trip.
        id: `${from}-${to}-${cfg.startDay}-${cfg.endDay}`,
        title: cfg.title,
        message: cfg.message ?? '',
        from,
        to,
        overall: summary.overall,
        morning: summary.morning,
        evening: summary.evening,
        buffalo: summary.buffalo,
        cow: summary.cow,
      },
    },
  });
});

/** Admin: read the current configuration. */
export const getNoticeSettings: RequestHandler = asyncHandler(async (_req, res) => {
  const cfg = await settings();
  res.json({
    ok: true,
    data: {
      enabled: cfg.enabled,
      startDay: cfg.startDay,
      endDay: cfg.endDay,
      title: cfg.title,
      message: cfg.message ?? '',
      updatedAt: cfg.updatedAt,
    },
  });
});

/** Admin: change it. */
export const updateNoticeSettings: RequestHandler = asyncHandler(async (req, res) => {
  const body = req.body as z.infer<typeof updateNoticeSchema>;
  const cfg = await settings();

  cfg.enabled = body.enabled;
  cfg.startDay = body.startDay;
  cfg.endDay = body.endDay;
  if (body.title !== undefined) cfg.title = body.title;
  if (body.message !== undefined) cfg.message = body.message;
  cfg.updatedBy = req.adminId as never;
  await cfg.save();

  res.json({
    ok: true,
    data: {
      enabled: cfg.enabled,
      startDay: cfg.startDay,
      endDay: cfg.endDay,
      title: cfg.title,
      message: cfg.message ?? '',
      updatedAt: cfg.updatedAt,
    },
  });
});
