import { buildSchedule, type Credit } from './credit';
import { addDays, addMonths, compareIsoDates, daysBetween, isIsoDate, withDay } from './dates';
import { isValidCents } from './money';
import {
  addMonthsToYearMonth,
  compareYearMonths,
  isYearMonth,
  monthRange,
  monthsBetween,
  toYearMonth,
  type YearMonth,
} from './months';
import {
  CURRENCIES,
  type Cents,
  type Currency,
  type DistributiveOmit,
  type IsoDate,
} from './types';

/**
 * Fixed list; `credit` also holds the payments of registered credits and `investment` the
 * contributions to the user's accounts taken from the budget.
 */
export const EXPENSE_CATEGORIES = [
  'housing',
  'services',
  'food',
  'transport',
  'subscriptions',
  'health',
  'leisure',
  'small',
  'credit',
  'investment',
  'other',
] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export const BUDGET_NAME_MAX_LENGTH = 60;
/** Highest charge day; shorter months move it to their last day. */
export const MAX_DUE_DAY = 31;

/** How often an item comes back: never, every 7 days, every month or every year. */
export const REPEATS = ['none', 'weekly', 'monthly', 'yearly'] as const;
export type Repeat = (typeof REPEATS)[number];

interface BudgetItemBase {
  id: string;
  name: string;
  /** Always positive; the direction comes from `kind`. */
  amount: Cents;
  currency: Currency;
  /** The month of a one-off item, or the first month of a repeating one. */
  month: YearMonth;
  repeat: Repeat;
  /** Weekly items only: date of the first charge (inside `month`); it repeats every 7 days. */
  firstDate?: IsoDate;
  /** Last month (included) of a repeating item; absent while it keeps repeating. */
  endMonth?: YearMonth;
  /**
   * Monthly or yearly expenses only: day of the month the charge comes (1–31; past the month's
   * end it falls on its last day). Optional: without it the charge counts from the 1st.
   */
  dueDay?: number;
  /**
   * Monthly or weekly expenses only: months the user decided not to pay (e.g. a subscription
   * paused for a month). They count 0 that month and come back the next.
   */
  skippedMonths?: YearMonth[];
  /**
   * Monthly expenses, and yearly ones with a charge day: months the user marked as paid. Without
   * a day, "already paid" (paid on a different day each month, so the app cannot tell on its
   * own); with one, "paid in advance" (before its day). They still count that month; they only
   * stop being pending. Never a month that is also in `skippedMonths`.
   */
  paidMonths?: YearMonth[];
  /**
   * Set when the item mirrors a contribution (expense) or withdrawal (income) of an investment
   * account: the id of that movement. Such items are one-offs kept in sync with the movement.
   */
  sourceEventId?: string;
}

export interface IncomeItem extends BudgetItemBase {
  kind: 'income';
}

export interface ExpenseItem extends BudgetItemBase {
  kind: 'expense';
  category: ExpenseCategory;
}

export type BudgetItem = IncomeItem | ExpenseItem;
export type BudgetItemDraft = DistributiveOmit<BudgetItem, 'id'>;

type Schedule = Pick<BudgetItem, 'month' | 'repeat' | 'firstDate' | 'endMonth'>;
type Skippable = Schedule & Pick<BudgetItem, 'kind' | 'skippedMonths'>;
type Payable = Pick<BudgetItem, 'kind' | 'repeat' | 'dueDay' | 'paidMonths'>;
type MarkedMonths = Pick<BudgetItem, 'skippedMonths' | 'paidMonths'>;

function lastDayOf(month: YearMonth): IsoDate {
  return addDays(addMonths(`${month}-01`, 1), -1);
}

/** First date on or after `from` that falls on the 7-day cadence started at `first`. */
function nextWeekly(first: IsoDate, from: IsoDate): IsoDate {
  const gap = daysBetween(first, from);
  return gap <= 0 ? first : addDays(first, Math.ceil(gap / 7) * 7);
}

/** Dates of `month` on the 7-day cadence started at `first` (none without a first date). */
function weeklyDatesIn(first: IsoDate | undefined, month: YearMonth): IsoDate[] {
  if (first === undefined) return [];
  const last = lastDayOf(month);
  const dates: IsoDate[] = [];
  for (let date = nextWeekly(first, `${month}-01`); compareIsoDates(date, last) <= 0;) {
    dates.push(date);
    date = addDays(date, 7);
  }
  return dates;
}

/**
 * How many times the item is due in `month` by its schedule: once for one-offs in their month,
 * monthly items every month, yearly items in their month every 12 months, and weekly items the
 * real number of times their 7-day cadence lands in the month (4 or 5).
 */
export function scheduledIn(item: Schedule, month: YearMonth): number {
  if (compareYearMonths(month, item.month) < 0) return 0;
  if (item.repeat === 'none') return month === item.month ? 1 : 0;
  if (item.endMonth !== undefined && compareYearMonths(month, item.endMonth) > 0) return 0;
  switch (item.repeat) {
    case 'monthly':
      return 1;
    case 'yearly':
      return monthsBetween(item.month, month) % 12 === 0 ? 1 : 0;
    case 'weekly':
      return weeklyDatesIn(item.firstDate, month).length;
  }
}

/** Only monthly and yearly expenses have a charge day (weekly ones have their dates). */
export function canHaveDueDay(item: Pick<BudgetItem, 'kind' | 'repeat'>): boolean {
  return item.kind === 'expense' && (item.repeat === 'monthly' || item.repeat === 'yearly');
}

/** Only monthly and weekly expenses can skip a month. */
export function canSkip(item: Pick<BudgetItem, 'kind' | 'repeat'>): boolean {
  return item.kind === 'expense' && (item.repeat === 'monthly' || item.repeat === 'weekly');
}

/** The user decided not to pay this item in `month`. */
export function isSkippedIn(item: Skippable, month: YearMonth): boolean {
  return canSkip(item) && (item.skippedMonths?.includes(month) ?? false);
}

/** How many times the item really counts in `month`: its schedule, or 0 in a skipped month. */
export function occurrencesIn(item: Skippable, month: YearMonth): number {
  return isSkippedIn(item, month) ? 0 : scheduledIn(item, month);
}

/** Whether the item is due in `month` (skipped or not): it is listed there. */
export function isActiveIn(item: Schedule, month: YearMonth): boolean {
  return scheduledIn(item, month) > 0;
}

/**
 * Monthly expenses can be marked as paid in a month: "already paid" without a charge day, "paid
 * in advance" with one. Yearly expenses only with a charge day. Weekly ones have their dates and
 * cannot.
 */
export function canMarkPaid(item: Pick<BudgetItem, 'kind' | 'repeat' | 'dueDay'>): boolean {
  if (item.kind !== 'expense') return false;
  return item.repeat === 'monthly' || (item.repeat === 'yearly' && item.dueDay !== undefined);
}

/** The user marked this item as paid in `month`. */
export function isPaidIn(item: Payable, month: YearMonth): boolean {
  return canMarkPaid(item) && (item.paidMonths?.includes(month) ?? false);
}

/**
 * Whether to offer marking `item` as paid in `month` (where it is due) as of `today`: without a
 * charge day ("already paid"), always; with one ("paid in advance"), only until its day passes,
 * or while it is marked so it can be cleared.
 */
export function offersPaidMark(item: Payable, month: YearMonth, today: IsoDate): boolean {
  if (!canMarkPaid(item)) return false;
  if (item.dueDay === undefined || isPaidIn(item, month)) return true;
  return compareIsoDates(withDay(`${month}-01`, item.dueDay), today) >= 0;
}

/** `months` with `month` added (`include`) or removed, sorted; `undefined` when none remain. */
export function withMonth(
  months: readonly YearMonth[] | undefined,
  month: YearMonth,
  include: boolean,
): YearMonth[] | undefined {
  const next = [
    ...new Set([...(months ?? []).filter((m) => m !== month), ...(include ? [month] : [])]),
  ].sort(compareYearMonths);
  return next.length > 0 ? next : undefined;
}

/** `item` keeping only the skipped and paid months that pass `keep`. */
function filterMarkedMonths<T extends MarkedMonths>(
  item: T,
  keep: (month: YearMonth) => boolean,
): T {
  const { skippedMonths, paidMonths, ...rest } = item;
  const skipped = skippedMonths?.filter(keep) ?? [];
  const paid = paidMonths?.filter(keep) ?? [];
  return {
    ...rest,
    ...(skipped.length > 0 ? { skippedMonths: skipped } : {}),
    ...(paid.length > 0 ? { paidMonths: paid } : {}),
  } as T;
}

/**
 * A repeating item can be changed "from this month on" (keeping its past) only when it started
 * before `month` and counts in it.
 */
export function canSplitAt(item: Schedule, month: YearMonth): boolean {
  return (
    item.repeat !== 'none' && compareYearMonths(item.month, month) < 0 && isActiveIn(item, month)
  );
}

/** The item as it was before `month`: it stops repeating the month before. */
export function endBefore<T extends BudgetItem>(item: T, month: YearMonth): T {
  const ended = filterMarkedMonths(item, (m) => compareYearMonths(m, month) < 0);
  return { ...ended, endMonth: addMonthsToYearMonth(month, -1) };
}

/**
 * `draft` starting in `month` (the changed version of a split item). A weekly item keeps its
 * weekday: its first date moves to the first charge of its cadence inside `month`.
 */
export function startingIn<T extends BudgetItemDraft>(draft: T, month: YearMonth): T {
  const later = filterMarkedMonths(draft, (m) => compareYearMonths(m, month) >= 0);
  if (later.repeat !== 'weekly' || later.firstDate === undefined) return { ...later, month };
  return { ...later, month, firstDate: nextWeekly(later.firstDate, `${month}-01`) };
}

// --- Credit payments in the budget ---

/** The payments of one credit that fall in one month (a quincenal credit pays twice). */
export interface CreditMonthPayment {
  creditId: string;
  name: string;
  currency: Currency;
  month: YearMonth;
  /** What is paid that month, IVA included. */
  amount: Cents;
  /** Payment numbers, e.g. [5, 6] = payments 5 and 6. */
  numbers: number[];
  /** Date and amount (IVA included) of each of those payments, in the same order. */
  charges: { date: IsoDate; amount: Cents }[];
  totalPayments: number;
}

/** Every credit's payments, grouped by month. Credits are validated on write. */
export function creditMonthPayments(
  credits: readonly Pick<
    Credit,
    'id' | 'name' | 'currency' | 'annualRateBps' | 'ivaOnInterest' | 'frequency' | 'plans'
  >[],
): CreditMonthPayment[] {
  const result: CreditMonthPayment[] = [];
  for (const credit of credits) {
    const { payments } = buildSchedule(credit);
    const byMonth = new Map<YearMonth, CreditMonthPayment>();
    for (const payment of payments) {
      const month = toYearMonth(payment.date);
      let entry = byMonth.get(month);
      if (!entry) {
        entry = {
          creditId: credit.id,
          name: credit.name,
          currency: credit.currency,
          month,
          amount: 0,
          numbers: [],
          charges: [],
          totalPayments: payments.length,
        };
        byMonth.set(month, entry);
        result.push(entry);
      }
      entry.amount += payment.total;
      entry.numbers.push(payment.number);
      entry.charges.push({ date: payment.date, amount: payment.total });
    }
  }
  return result;
}

// --- Month summary ---

export interface BudgetData {
  items: readonly BudgetItem[];
  creditPayments: readonly CreditMonthPayment[];
}

export interface CategoryTotal {
  category: ExpenseCategory;
  amount: Cents;
}

/** An item as it counts in one month: weekly items can be charged 4 or 5 times. */
export interface MonthEntry<T extends BudgetItem = BudgetItem> {
  item: T;
  times: number;
  /** `item.amount × times`. */
  amount: Cents;
}

export interface MonthSummary {
  month: YearMonth;
  currency: Currency;
  income: Cents;
  /** Expense items plus credit payments. */
  expenses: Cents;
  /** `income − expenses`: what is left (negative when spending more than what came in). */
  left: Cents;
  /** `expenses / income`; `null` without income. */
  spentRatio: number | null;
  creditPayments: Cents;
  /**
   * What the account must have available for the month's automatic charges: every expense that
   * repeats (weekly, monthly, or yearly in its month) plus the credit payments. One-offs aside.
   */
  fixedCharges: Cents;
  /** The repeating expenses inside `fixedCharges`. */
  repeatingExpenses: Cents;
  /** Non-zero categories, largest first. */
  byCategory: CategoryTotal[];
  incomeItems: MonthEntry<IncomeItem>[];
  expenseItems: MonthEntry<ExpenseItem>[];
  /** Expenses due this month that the user skipped; `amount` is what they would have cost. */
  skippedItems: MonthEntry<ExpenseItem>[];
  credits: CreditMonthPayment[];
}

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
const byAmountDesc = (a: { amount: Cents }, b: { amount: Cents }) => b.amount - a.amount;

function summarize(data: BudgetData, month: YearMonth, currency: Currency): MonthSummary {
  const due = data.items
    .filter((item) => item.currency === currency)
    .map((item) => {
      const times = scheduledIn(item, month);
      return { item, times, amount: item.amount * times };
    })
    .filter((entry) => entry.times > 0)
    .sort(byAmountDesc);
  const skippedItems = due.filter((e): e is MonthEntry<ExpenseItem> => isSkippedIn(e.item, month));
  const entries = due.filter((e) => !isSkippedIn(e.item, month));
  const incomeItems = entries.filter((e): e is MonthEntry<IncomeItem> => e.item.kind === 'income');
  const expenseItems = entries.filter(
    (e): e is MonthEntry<ExpenseItem> => e.item.kind === 'expense',
  );
  const credits = data.creditPayments
    .filter((p) => p.currency === currency && p.month === month)
    .sort(byAmountDesc);

  const income = sum(incomeItems.map((i) => i.amount));
  const creditPayments = sum(credits.map((c) => c.amount));
  const expenses = sum(expenseItems.map((i) => i.amount)) + creditPayments;
  const repeatingExpenses = sum(
    expenseItems.filter((e) => e.item.repeat !== 'none').map((e) => e.amount),
  );

  const totals = new Map<ExpenseCategory, Cents>();
  for (const { item, amount } of expenseItems) {
    totals.set(item.category, (totals.get(item.category) ?? 0) + amount);
  }
  if (creditPayments > 0) totals.set('credit', (totals.get('credit') ?? 0) + creditPayments);
  const byCategory = [...totals]
    .map(([category, amount]) => ({ category, amount }))
    .filter((c) => c.amount > 0)
    .sort(byAmountDesc);

  return {
    month,
    currency,
    income,
    expenses,
    left: income - expenses,
    spentRatio: income > 0 ? expenses / income : null,
    creditPayments,
    fixedCharges: repeatingExpenses + creditPayments,
    repeatingExpenses,
    byCategory,
    incomeItems,
    expenseItems,
    skippedItems,
    credits,
  };
}

/** One summary per currency with something in `month`. Currencies are never mixed. */
export function summarizeMonth(data: BudgetData, month: YearMonth): MonthSummary[] {
  return CURRENCIES.map((currency) => summarize(data, month, currency)).filter(
    (s) =>
      s.incomeItems.length + s.expenseItems.length + s.skippedItems.length + s.credits.length > 0,
  );
}

// --- Fixed charges by day ---

/** One automatic charge: a repeating expense or a credit payment. */
export interface FixedCharge {
  name: string;
  amount: Cents;
  /** What it comes from, to link to it. */
  source: { kind: 'item' | 'credit'; id: string };
}

/** The fixed charges of one day of the month. */
export interface ChargeDay {
  /** `null`: repeating expenses without a charge day, counted from the 1st. */
  date: IsoDate | null;
  /**
   * Charges the user marked as paid this month, no longer pending: without a day ("already
   * paid"), or before their day ("paid in advance"). Each goes in its own row, before the
   * charges of the same day (or without a day) that are not marked. Credit payments never are.
   */
  paid: boolean;
  /** Largest first. */
  charges: FixedCharge[];
  /** What is charged that day. */
  amount: Cents;
  /** Everything charged from the 1st through this day: what the account needs before it. */
  cumulative: Cents;
}

/** When `item` is charged in `month` (it counts there); `null` for a day not given. */
function chargeDatesIn(item: BudgetItem, month: YearMonth): (IsoDate | null)[] {
  if (item.repeat === 'weekly') return weeklyDatesIn(item.firstDate, month);
  return [item.dueDay === undefined ? null : withDay(`${month}-01`, item.dueDay)];
}

/** Charges without a day first, then by date; within the same day, the paid ones first. */
function compareChargeGroups(
  a: Pick<ChargeDay, 'date' | 'paid'>,
  b: Pick<ChargeDay, 'date' | 'paid'>,
): number {
  if (a.date === b.date) return Number(b.paid) - Number(a.paid);
  if (a.date === null) return -1;
  if (b.date === null) return 1;
  return compareIsoDates(a.date, b.date);
}

/**
 * The month's fixed charges day by day, with the running total the account needs before each
 * day: charges without a day first (counted from the 1st), then by date. Charges marked as paid
 * keep their place, in their own row before the rest of that day. The last running total is the
 * month's `fixedCharges`.
 */
export function fixedChargeDays(
  summary: Pick<MonthSummary, 'month' | 'expenseItems' | 'credits'>,
): ChargeDay[] {
  const groups = new Map<string, Pick<ChargeDay, 'date' | 'paid' | 'charges'>>();
  const add = (date: IsoDate | null, paid: boolean, charge: FixedCharge) => {
    const key = `${date ?? 'undated'}|${paid ? 'paid' : 'due'}`;
    const group = groups.get(key);
    if (group) group.charges.push(charge);
    else groups.set(key, { date, paid, charges: [charge] });
  };
  for (const { item } of summary.expenseItems) {
    if (item.repeat === 'none') continue;
    const paid = isPaidIn(item, summary.month);
    for (const date of chargeDatesIn(item, summary.month)) {
      add(date, paid, {
        name: item.name,
        amount: item.amount,
        source: { kind: 'item', id: item.id },
      });
    }
  }
  for (const credit of summary.credits) {
    for (const { date, amount } of credit.charges) {
      const source = { kind: 'credit', id: credit.creditId } as const;
      add(date, false, { name: credit.name, amount, source });
    }
  }

  let cumulative = 0;
  return [...groups.values()].sort(compareChargeGroups).map(({ date, paid, charges }) => {
    const amount = sum(charges.map((c) => c.amount));
    cumulative += amount;
    return { date, paid, charges: charges.sort(byAmountDesc), amount, cumulative };
  });
}

/** A dated charge day before `today` already passed; charges without a day never count as passed. */
export function chargeDayPassed(day: Pick<ChargeDay, 'date'>, today: IsoDate): boolean {
  return day.date !== null && compareIsoDates(day.date, today) < 0;
}

/**
 * What is still to be charged from `today` on: neither passed nor marked as paid (charges without
 * a day count until they are marked: they may still come).
 */
export function pendingCharges(days: readonly ChargeDay[], today: IsoDate): Cents {
  return sum(
    days.filter((day) => !day.paid && !chargeDayPassed(day, today)).map((day) => day.amount),
  );
}

export interface MonthTotals {
  month: YearMonth;
  income: Cents;
  expenses: Cents;
  left: Cents;
}

/** Income, expenses and what was left in each of `months`, in one currency. */
export function monthlyTotals(
  data: BudgetData,
  currency: Currency,
  months: readonly YearMonth[],
): MonthTotals[] {
  return months.map((month) => {
    const { income, expenses, left } = summarize(data, month, currency);
    return { month, income, expenses, left };
  });
}

interface Totals {
  income: Cents;
  expenses: Cents;
  left: Cents;
  months: number;
}

export interface YearSummary extends Totals {
  year: number;
  currency: Currency;
  /** January up to the current month (the whole year once it is over). */
  toDate: Totals;
  /** The months still ahead: only what repeats and scheduled credit payments. */
  projected: Totals;
}

function addUp(totals: readonly MonthTotals[]): Totals {
  const income = sum(totals.map((t) => t.income));
  const expenses = sum(totals.map((t) => t.expenses));
  return { income, expenses, left: income - expenses, months: totals.length };
}

/** January to December of `year`: what came in, what went out and what is left at year end. */
export function summarizeYear(
  data: BudgetData,
  currency: Currency,
  year: number,
  currentMonth: YearMonth,
): YearSummary {
  const yearText = String(year).padStart(4, '0');
  const totals = monthlyTotals(data, currency, monthRange(`${yearText}-01`, `${yearText}-12`));
  const past = totals.filter((t) => compareYearMonths(t.month, currentMonth) <= 0);
  const ahead = totals.filter((t) => compareYearMonths(t.month, currentMonth) > 0);
  return {
    year,
    currency,
    ...addUp(totals),
    toDate: addUp(past),
    projected: addUp(ahead),
  };
}

/** Earliest month with any income, expense or credit payment. */
export function firstBudgetMonth(data: BudgetData): YearMonth | null {
  const months = [...data.items.map((i) => i.month), ...data.creditPayments.map((p) => p.month)];
  return months.length === 0
    ? null
    : months.reduce((a, b) => (compareYearMonths(a, b) <= 0 ? a : b));
}

// --- Validation ---

export type BudgetIssueCode =
  | 'INVALID_NAME'
  | 'INVALID_AMOUNT'
  | 'INVALID_CURRENCY'
  | 'INVALID_MONTH'
  | 'INVALID_CATEGORY'
  | 'INVALID_REPEAT'
  | 'INVALID_FIRST_DATE'
  | 'INVALID_SKIP'
  | 'INVALID_PAID'
  | 'INVALID_DUE_DAY'
  | 'END_BEFORE_START'
  | 'END_WITHOUT_RECURRING'
  | 'INVALID_LINK';

/** At least one month, each valid, listed once and in order. */
function isMonthList(months: readonly YearMonth[]): boolean {
  return (
    months.length > 0 &&
    months.every((m, i) => isYearMonth(m) && (i === 0 || compareYearMonths(months[i - 1]!, m) < 0))
  );
}

/** Checks an item before it is stored. The UI maps each code to a text in `src/i18n`. */
export function validateBudgetItem(item: BudgetItemDraft): BudgetIssueCode[] {
  const issues: BudgetIssueCode[] = [];
  const nameLength = item.name.trim().length;
  if (nameLength === 0 || nameLength > BUDGET_NAME_MAX_LENGTH) issues.push('INVALID_NAME');
  if (!isValidCents(item.amount) || item.amount <= 0) issues.push('INVALID_AMOUNT');
  if (!CURRENCIES.includes(item.currency)) issues.push('INVALID_CURRENCY');
  if (item.kind === 'expense' && !EXPENSE_CATEGORIES.includes(item.category)) {
    issues.push('INVALID_CATEGORY');
  }
  if (!isYearMonth(item.month)) issues.push('INVALID_MONTH');
  if (!REPEATS.includes(item.repeat)) issues.push('INVALID_REPEAT');
  // Weekly items need their first charge, inside their first month; the rest have none.
  if (item.repeat === 'weekly') {
    if (
      item.firstDate === undefined ||
      !isIsoDate(item.firstDate) ||
      toYearMonth(item.firstDate) !== item.month
    ) {
      issues.push('INVALID_FIRST_DATE');
    }
  } else if (item.firstDate !== undefined) {
    issues.push('INVALID_FIRST_DATE');
  }
  if (item.skippedMonths !== undefined) {
    if (!canSkip(item) || !isMonthList(item.skippedMonths)) issues.push('INVALID_SKIP');
  }
  if (item.paidMonths !== undefined) {
    const { paidMonths, skippedMonths = [] } = item;
    // Paid and "not paid this month" contradict each other in the same month.
    const alsoSkipped = paidMonths.some((m) => skippedMonths.includes(m));
    if (!canMarkPaid(item) || !isMonthList(paidMonths) || alsoSkipped) {
      issues.push('INVALID_PAID');
    }
  }
  if (item.dueDay !== undefined) {
    const { dueDay } = item;
    const inRange = Number.isInteger(dueDay) && dueDay >= 1 && dueDay <= MAX_DUE_DAY;
    if (!canHaveDueDay(item) || !inRange) issues.push('INVALID_DUE_DAY');
  }
  if (item.endMonth !== undefined) {
    if (item.repeat === 'none') issues.push('END_WITHOUT_RECURRING');
    else if (!isYearMonth(item.endMonth)) issues.push('INVALID_MONTH');
    else if (isYearMonth(item.month) && compareYearMonths(item.endMonth, item.month) < 0) {
      issues.push('END_BEFORE_START');
    }
  }
  if (item.sourceEventId !== undefined) {
    // A mirrored movement happens once, and contributions count as investment.
    const category = item.kind === 'income' || item.category === 'investment';
    if (item.sourceEventId.length === 0 || item.repeat !== 'none' || !category) {
      issues.push('INVALID_LINK');
    }
  }
  return issues;
}
