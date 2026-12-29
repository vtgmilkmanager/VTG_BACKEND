/**
 * Runnable self-check for the money + date logic.
 *   npx ts-node --transpile-only src/utils/selfcheck.ts
 */
import assert from 'node:assert/strict';
import { calculateAmount } from './calculateAmount';
import { round2, milestoneProgress, randomReferralCode, REFERRAL_CODE_RE } from './domain';
import { parseEntryDate, formatEntryDate, todayIST } from './dates';
import { rateOn } from './rateFor';
import { noticeWindow } from '../controllers/notice.controller';

// Spec examples.
assert.equal(
  calculateAmount({ quantityLitres: 10, fatPercentage: 5, rateMode: 'perLitre', appliedRate: 60 }),
  600,
  'perLitre: 10L x Rs60 = 600 (fat must be ignored)',
);
assert.equal(
  calculateAmount({ quantityLitres: 10, fatPercentage: 5, rateMode: 'perFatPoint', appliedRate: 9 }),
  450,
  'perFatPoint: 10L x 5 fat x Rs9 = 450',
);

// The two modes must not be interchangeable.
assert.notEqual(
  calculateAmount({ quantityLitres: 10, fatPercentage: 5, rateMode: 'perLitre', appliedRate: 9 }),
  calculateAmount({ quantityLitres: 10, fatPercentage: 5, rateMode: 'perFatPoint', appliedRate: 9 }),
  'Rs/litre must never equal Rs/fat-point for the same rate',
);

// Fractional values round to paise, not float noise.
assert.equal(
  calculateAmount({ quantityLitres: 8.5, fatPercentage: 5.5, rateMode: 'perFatPoint', appliedRate: 9.25 }),
  432.44,
  '8.5 x 5.5 x 9.25 = 432.4375 -> 432.44',
);
assert.equal(round2(1.005), 1.01, 'round2 must not drift below on .005');
assert.equal(
  calculateAmount({ quantityLitres: 0.5, fatPercentage: 3, rateMode: 'perLitre', appliedRate: 61 }),
  30.5,
  'fractional litres',
);

// Dates: round-trip and reject garbage.
assert.equal(formatEntryDate(parseEntryDate('2026-10-14')), '2026-10-14');
assert.equal(parseEntryDate('2026-10-14').getUTCHours(), 0, 'entry dates are UTC midnight');
assert.throws(() => parseEntryDate('2026-02-31'), 'rejects non-existent day');
assert.throws(() => parseEntryDate('14-10-2026'), 'rejects wrong format');

// 23:00 UTC is already the next calendar day in India.
assert.equal(todayIST(new Date('2026-10-14T23:00:00Z')), '2026-10-15', 'IST day rolls over before UTC');
assert.equal(todayIST(new Date('2026-10-14T10:00:00Z')), '2026-10-14');

// --- Referrals ----------------------------------------------------------

// Generated codes must always satisfy the regex the API validates against,
// otherwise a dairy gets a code it can never share successfully.
for (let i = 0; i < 500; i += 1) {
  const code = randomReferralCode();
  assert.match(code, REFERRAL_CODE_RE, `generated code ${code} must pass validation`);
}
assert.ok(!/[01OI]/.test(randomReferralCode().repeat(1)), 'alphabet excludes lookalike characters');

const MS = [
  { id: 'gold', referrals: 10, reward: '₹500' },
  { id: 'bronze', referrals: 3, reward: '₹100', rewardAmount: 100 },
  { id: 'silver', referrals: 5, reward: '₹250' },
];

// Ascending by referrals regardless of the order the admin saved them in.
assert.deepEqual(
  milestoneProgress(MS, 0, []).map(m => m.id),
  ['bronze', 'silver', 'gold'],
  'milestones sort ascending by referral count',
);

const at5 = milestoneProgress(MS, 5, ['bronze']);
assert.equal(at5[0].reached, true, '5 referrals clears the 3-referral tier');
assert.equal(at5[0].claimed, true, 'bronze already paid out');
assert.equal(at5[1].reached, true, 'boundary: count == referrals counts as reached');
assert.equal(at5[1].claimed, false, 'silver earned but not yet paid');
assert.equal(at5[2].reached, false, '5 referrals does not clear the 10-referral tier');
assert.equal(at5[2].remaining, 5, '5 more needed for gold');
assert.equal(at5[1].remaining, 0, 'remaining floors at 0, never negative');

// A reached-but-unclaimed tier is the payout queue; it must not collapse into
// "claimed" just because the count is high.
assert.equal(
  milestoneProgress(MS, 99, []).every(m => m.reached && !m.claimed),
  true,
  'high count reaches every tier but claims none',
);
assert.deepEqual(milestoneProgress([], 7, []), [], 'no milestones configured is not an error');
assert.equal(milestoneProgress(MS, 4, [])[0].rewardAmount, 100, 'rewardAmount passes through');
assert.equal(milestoneProgress(MS, 4, [])[1].rewardAmount, 0, 'rewardAmount defaults to 0');

// --- Dated rates --------------------------------------------------------

const CHANGES = [
  { effectiveFrom: parseEntryDate('2026-01-01'), rateMode: 'perFatPoint' as const, rate: 9.0 },
  { effectiveFrom: parseEntryDate('2026-11-10'), rateMode: 'perFatPoint' as const, rate: 9.4 },
  { effectiveFrom: parseEntryDate('2026-12-01'), rateMode: 'perFatPoint' as const, rate: 9.6 },
];

assert.equal(rateOn(CHANGES, parseEntryDate('2025-12-31')), null, 'before every change -> null, caller falls back');
assert.equal(rateOn(CHANGES, parseEntryDate('2026-01-01'))!.rate, 9.0, 'effectiveFrom day itself uses the new rate');
assert.equal(rateOn(CHANGES, parseEntryDate('2026-11-09'))!.rate, 9.0, 'day before a rise keeps the old rate');
assert.equal(rateOn(CHANGES, parseEntryDate('2026-11-10'))!.rate, 9.4, 'the spec example: Nov 10 is Rs9.40');
assert.equal(rateOn(CHANGES, parseEntryDate('2026-11-15'))!.rate, 9.4, 'Nov 15, found late, is still Rs9.40');
assert.equal(rateOn(CHANGES, parseEntryDate('2026-11-30'))!.rate, 9.4, 'a later change does not reach back');
assert.equal(rateOn(CHANGES, parseEntryDate('2026-12-02'))!.rate, 9.6, 'latest change wins for dates after it');

// A rate slotted between two existing ones must own only its own window.
const WITH_MID = [...CHANGES, { effectiveFrom: parseEntryDate('2026-11-20'), rateMode: 'perFatPoint' as const, rate: 9.5 }]
  .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());
assert.equal(rateOn(WITH_MID, parseEntryDate('2026-11-19'))!.rate, 9.4, 'before the inserted rate');
assert.equal(rateOn(WITH_MID, parseEntryDate('2026-11-25'))!.rate, 9.5, 'inside the inserted rate');
assert.equal(rateOn(WITH_MID, parseEntryDate('2026-12-05'))!.rate, 9.6, 'after it, the later rate still governs');
assert.deepEqual(rateOn(CHANGES, parseEntryDate('2026-11-10')), { rateMode: 'perFatPoint', rate: 9.4 }, 'mode travels with the rate');

// The spec's own scenario, priced end to end: entries recorded Nov 10-12 at
// Rs9.20 must re-price to Rs9.40 once the back-dated rate is saved on Nov 15,
// while a Nov 9 entry must not move. recalcFrom does exactly this per row.
const SPEC_RATES = [
  { effectiveFrom: parseEntryDate('2026-01-01'), rateMode: 'perFatPoint' as const, rate: 9.2 },
  { effectiveFrom: parseEntryDate('2026-11-10'), rateMode: 'perFatPoint' as const, rate: 9.4 },
];
const priceOn = (date: string, litres: number, fat: number) => {
  const r = rateOn(SPEC_RATES, parseEntryDate(date))!;
  return calculateAmount({ quantityLitres: litres, fatPercentage: fat, ...r, appliedRate: r.rate });
};
assert.equal(priceOn('2026-11-09', 10, 6), 552, 'Nov 9 stays at Rs9.20: 10 x 6 x 9.20');
assert.equal(priceOn('2026-11-10', 10, 6), 564, 'Nov 10 re-prices to Rs9.40: 10 x 6 x 9.40');
assert.equal(priceOn('2026-11-12', 10, 6), 564, 'and so does every day after it');
assert.ok(priceOn('2026-11-10', 10, 6) > priceOn('2026-11-09', 10, 6), 'a rise must raise the amount');

// --- Weekly notice window ----------------------------------------------
// The popup summarises the week that has ENDED. Running it forward was the
// bug behind the all-zero popup, so these must all look backwards.

// Thu(4) -> Tue(2), shown on Thursday 2026-11-19.
const thuTue = noticeWindow('2026-11-19', 4, 2);
assert.equal(thuTue.to, '2026-11-17', 'ends on the most recent Tuesday, which is in the past');
assert.equal(thuTue.from, '2026-11-12', 'opens on the Thursday before that end');
assert.ok(thuTue.from < thuTue.to, 'window runs forwards in time');
assert.ok(thuTue.to < '2026-11-19', 'the whole window is already recorded');
assert.equal(parseEntryDate(thuTue.from).getUTCDay(), 4, 'from lands on the configured startDay');
assert.equal(parseEntryDate(thuTue.to).getUTCDay(), 2, 'to lands on the configured endDay');

// Same weekday both ends = a full 7-day week, never a single day.
const tueTue = noticeWindow('2026-11-24', 2, 2);
assert.equal(tueTue.to, '2026-11-17', 'Tue->Tue ends on the previous Tuesday, not today');
assert.equal(tueTue.from, '2026-11-11', 'and opens six days before that end');
assert.equal(parseEntryDate(tueTue.to).getUTCDay(), 2, 'to is still a Tuesday');
assert.ok(tueTue.to < '2026-11-24', 'never includes today, whose entries are incomplete');
assert.notEqual(tueTue.from, tueTue.to, 'start==end is a week, not one day');

console.log('selfcheck: all assertions passed');
