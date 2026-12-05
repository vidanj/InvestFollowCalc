// @vitest-environment node
import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it } from 'vitest';
import type { BudgetItemDraft } from '../../domain/budget';
import type { CreditDraft } from '../../domain/credit';
import { Repository, RepositoryError } from '../repository';
import { createDb, SCHEMA_VERSION } from '../schema';

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 9, 25, 12, 0, tick++)).toISOString() };

let repo: Repository;

beforeEach(() => {
  repo = new Repository(createDb(`budget-test-${crypto.randomUUID()}`), clock);
});

async function expectRepositoryError(promise: Promise<unknown>, code: string) {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RepositoryError);
  expect((error as RepositoryError).code).toBe(code);
}

const rent: BudgetItemDraft = {
  kind: 'expense',
  name: '  Renta  ',
  amount: 800_000,
  currency: 'MXN',
  category: 'housing',
  month: '2026-01',
  repeat: 'monthly',
};

const loan: CreditDraft = {
  name: ' Préstamo ',
  currency: 'MXN',
  annualRateBps: 0,
  ivaOnInterest: false,
  frequency: 'monthly',
  upfrontFees: 0,
  plans: [{ firstPaymentDate: '2026-01-10', balance: 1_200_000, payment: 100_000 }],
};

describe('budget items', () => {
  it('adds, lists and reads items, with trimmed names', async () => {
    const item = await repo.addBudgetItem(rent);
    expect(item).toMatchObject({ name: 'Renta', amount: 800_000, createdAt: item.updatedAt });
    expect(await repo.listBudgetItems()).toEqual([item]);
    expect(await repo.getBudgetItem(item.id)).toEqual(item);
    expect(await repo.getMeta('lastDataChangeAt')).toBe(item.createdAt);
  });

  it('rejects invalid items', async () => {
    await expectRepositoryError(repo.addBudgetItem({ ...rent, amount: 0 }), 'INVALID_BUDGET_ITEM');
    await expectRepositoryError(repo.addBudgetItem({ ...rent, name: ' ' }), 'INVALID_BUDGET_ITEM');
    expect(await repo.listBudgetItems()).toEqual([]);
  });

  it('edits an item in every month', async () => {
    const item = await repo.addBudgetItem(rent);
    const updated = await repo.updateBudgetItem(item.id, { ...rent, amount: 900_000 });
    expect(updated).toMatchObject({ id: item.id, amount: 900_000, createdAt: item.createdAt });
    expect(await repo.listBudgetItems()).toHaveLength(1);
  });

  it('edits a recurring item from a month on, keeping its past', async () => {
    const item = await repo.addBudgetItem(rent);
    const next = await repo.updateBudgetItem(item.id, { ...rent, amount: 900_000 }, '2026-10');

    expect(next).toMatchObject({ month: '2026-10', amount: 900_000, repeat: 'monthly' });
    expect(next.id).not.toBe(item.id);
    expect(await repo.getBudgetItem(item.id)).toMatchObject({
      amount: 800_000,
      endMonth: '2026-09',
    });
  });

  it('stores the charge day, and changes it from a month on keeping the past', async () => {
    const item = await repo.addBudgetItem({ ...rent, dueDay: 5 });
    expect(await repo.getBudgetItem(item.id)).toMatchObject({ dueDay: 5 });

    const next = await repo.updateBudgetItem(item.id, { ...rent, dueDay: 10 }, '2026-10');
    expect(next).toMatchObject({ month: '2026-10', dueDay: 10 });
    expect(await repo.getBudgetItem(item.id)).toMatchObject({ endMonth: '2026-09', dueDay: 5 });
    // Skipping a month keeps it.
    expect(await repo.setSkipped(next.id, '2026-11', true)).toMatchObject({ dueDay: 10 });
    await expectRepositoryError(
      repo.addBudgetItem({ ...rent, repeat: 'none', dueDay: 5 }),
      'INVALID_BUDGET_ITEM',
    );
  });

  it('edits in place when the item starts in that month', async () => {
    const item = await repo.addBudgetItem({ ...rent, month: '2026-10' });
    const updated = await repo.updateBudgetItem(item.id, { ...rent, amount: 1 }, '2026-10');
    expect(updated.id).toBe(item.id);
    expect(await repo.listBudgetItems()).toHaveLength(1);
  });

  it('stops a recurring item from a month on, or deletes it everywhere', async () => {
    const item = await repo.addBudgetItem(rent);
    await repo.deleteBudgetItem(item.id, '2026-10');
    expect(await repo.getBudgetItem(item.id)).toMatchObject({ endMonth: '2026-09' });

    await repo.deleteBudgetItem(item.id);
    expect(await repo.listBudgetItems()).toEqual([]);
  });

  it('fails cleanly on missing items or invalid edits', async () => {
    await expectRepositoryError(repo.updateBudgetItem('nope', rent), 'BUDGET_ITEM_NOT_FOUND');
    await expectRepositoryError(repo.deleteBudgetItem('nope'), 'BUDGET_ITEM_NOT_FOUND');
    const item = await repo.addBudgetItem(rent);
    await expectRepositoryError(
      repo.updateBudgetItem(item.id, { ...rent, amount: -1 }, '2026-10'),
      'INVALID_BUDGET_ITEM',
    );
    // Nothing changed: the split happens only after validating.
    expect(await repo.listBudgetItems()).toEqual([item]);
  });
});

describe('skipping a month', () => {
  it('marks a monthly expense as not paid that month, and paid again', async () => {
    const item = await repo.addBudgetItem(rent);
    expect((await repo.setSkipped(item.id, '2026-11', true)).skippedMonths).toEqual(['2026-11']);
    expect((await repo.setSkipped(item.id, '2026-10', true)).skippedMonths).toEqual([
      '2026-10',
      '2026-11',
    ]);
    await repo.setSkipped(item.id, '2026-10', false);
    const back = await repo.setSkipped(item.id, '2026-11', false);
    expect(back).not.toHaveProperty('skippedMonths');
    expect(await repo.getMeta('lastDataChangeAt')).toBe(back.updatedAt);
  });

  it('only for monthly and weekly expenses', async () => {
    const yearly = await repo.addBudgetItem({ ...rent, repeat: 'yearly' });
    const salary = await repo.addBudgetItem({
      kind: 'income',
      name: 'Sueldo',
      amount: 1,
      currency: 'MXN',
      month: '2026-01',
      repeat: 'monthly',
    });
    await expectRepositoryError(repo.setSkipped(yearly.id, '2026-10', true), 'INVALID_BUDGET_ITEM');
    await expectRepositoryError(repo.setSkipped(salary.id, '2026-10', true), 'INVALID_BUDGET_ITEM');
    await expectRepositoryError(repo.setSkipped('nope', '2026-10', true), 'BUDGET_ITEM_NOT_FOUND');
  });

  it('a change from a month on splits the skipped months between both versions', async () => {
    const item = await repo.addBudgetItem({ ...rent, skippedMonths: ['2026-05', '2026-12'] });
    const next = await repo.updateBudgetItem(
      item.id,
      { ...rent, amount: 900_000, skippedMonths: ['2026-05', '2026-12'] },
      '2026-10',
    );
    expect(next.skippedMonths).toEqual(['2026-12']);
    expect((await repo.getBudgetItem(item.id))?.skippedMonths).toEqual(['2026-05']);
  });
});

describe('marking a month as paid', () => {
  it('marks a monthly expense without a day as paid that month, and pending again', async () => {
    const item = await repo.addBudgetItem(rent);
    expect((await repo.setPaid(item.id, '2026-11', true)).paidMonths).toEqual(['2026-11']);
    expect((await repo.setPaid(item.id, '2026-10', true)).paidMonths).toEqual([
      '2026-10',
      '2026-11',
    ]);
    await repo.setPaid(item.id, '2026-10', false);
    const back = await repo.setPaid(item.id, '2026-11', false);
    expect(back).not.toHaveProperty('paidMonths');
    expect(await repo.getMeta('lastDataChangeAt')).toBe(back.updatedAt);
  });

  it('clears "not paid this month" in that month, and the other way around', async () => {
    const item = await repo.addBudgetItem({ ...rent, skippedMonths: ['2026-10', '2026-11'] });
    const paid = await repo.setPaid(item.id, '2026-11', true);
    expect(paid).toMatchObject({ skippedMonths: ['2026-10'], paidMonths: ['2026-11'] });
    const skipped = await repo.setSkipped(item.id, '2026-11', true);
    expect(skipped.skippedMonths).toEqual(['2026-10', '2026-11']);
    expect(skipped).not.toHaveProperty('paidMonths');
    // Unchecking either one leaves the other month marks alone.
    await repo.setPaid(item.id, '2026-12', true);
    const unskipped = await repo.setSkipped(item.id, '2026-11', false);
    expect(unskipped).toMatchObject({ skippedMonths: ['2026-10'], paidMonths: ['2026-12'] });
  });

  it('marks a monthly or yearly expense with a charge day as paid in advance', async () => {
    const withDay = await repo.addBudgetItem({ ...rent, dueDay: 5 });
    expect((await repo.setPaid(withDay.id, '2026-11', true)).paidMonths).toEqual(['2026-11']);
    const yearly = await repo.addBudgetItem({ ...rent, repeat: 'yearly', dueDay: 20 });
    expect((await repo.setPaid(yearly.id, '2027-01', true)).paidMonths).toEqual(['2027-01']);
    expect(await repo.setPaid(yearly.id, '2027-01', false)).not.toHaveProperty('paidMonths');
  });

  it('not for weekly expenses, yearly ones without a day or income', async () => {
    const weekly = await repo.addBudgetItem({
      ...rent,
      repeat: 'weekly',
      month: '2026-10',
      firstDate: '2026-10-02',
    });
    const yearly = await repo.addBudgetItem({ ...rent, repeat: 'yearly' });
    const salary = await repo.addBudgetItem({
      kind: 'income',
      name: 'Sueldo',
      amount: 1,
      currency: 'MXN',
      month: '2026-01',
      repeat: 'monthly',
    });
    for (const { id } of [weekly, yearly, salary]) {
      await expectRepositoryError(repo.setPaid(id, '2026-10', true), 'INVALID_BUDGET_ITEM');
    }
    await expectRepositoryError(repo.setPaid('nope', '2026-10', true), 'BUDGET_ITEM_NOT_FOUND');
  });

  it('a change from a month on splits the paid months; a charge day keeps them', async () => {
    const item = await repo.addBudgetItem({ ...rent, paidMonths: ['2026-05', '2026-12'] });
    const next = await repo.updateBudgetItem(
      item.id,
      { ...rent, amount: 900_000, paidMonths: ['2026-05', '2026-12'] },
      '2026-10',
    );
    expect(next.paidMonths).toEqual(['2026-12']);
    expect((await repo.getBudgetItem(item.id))?.paidMonths).toEqual(['2026-05']);
    const withDay = await repo.updateBudgetItem(next.id, {
      ...rent,
      month: '2026-10',
      dueDay: 5,
      paidMonths: ['2026-12'],
    });
    expect(withDay).toMatchObject({ dueDay: 5, paidMonths: ['2026-12'] });
    await expectRepositoryError(
      repo.updateBudgetItem(next.id, { ...rent, repeat: 'yearly', paidMonths: ['2026-12'] }),
      'INVALID_BUDGET_ITEM',
    );
  });
});

describe('weekly items', () => {
  it('keep their weekday when changed from a later month on', async () => {
    const gas = await repo.addBudgetItem({
      ...rent,
      name: 'Gasolina',
      category: 'transport',
      repeat: 'weekly',
      month: '2026-10',
      firstDate: '2026-10-02',
    });
    const next = await repo.updateBudgetItem(
      gas.id,
      {
        ...rent,
        name: 'Gasolina',
        repeat: 'weekly',
        month: '2026-10',
        firstDate: '2026-10-02',
        amount: 60_000,
      },
      '2026-12',
    );
    expect(next).toMatchObject({ month: '2026-12', firstDate: '2026-12-04', amount: 60_000 });
    expect(await repo.getBudgetItem(gas.id)).toMatchObject({ endMonth: '2026-11' });
  });
});

describe('investment plan', () => {
  it('starts with the defaults and stores changes', async () => {
    expect(await repo.getInvestPlan()).toEqual({ percent: 20, sources: {} });
    const plan = { percent: 15, sources: { MXN: { kind: 'manual' as const, rateBps: 1_000 } } };
    await repo.setInvestPlan(plan);
    expect(await repo.getInvestPlan()).toEqual(plan);
    expect(await repo.getMeta('lastDataChangeAt')).toBeDefined();
  });

  it('rejects invalid plans', async () => {
    await expectRepositoryError(
      repo.setInvestPlan({ percent: 150, sources: {} }),
      'INVALID_INVEST_PLAN',
    );
    expect(await repo.getInvestPlan()).toEqual({ percent: 20, sources: {} });
  });

  it('ignores a corrupted stored plan', async () => {
    await repo.db.meta.put({ key: 'investPlan', value: '{not json' });
    expect(await repo.getInvestPlan()).toEqual({ percent: 20, sources: {} });
  });
});

describe('credits', () => {
  it('adds, lists, edits and deletes credits', async () => {
    const credit = await repo.addCredit(loan);
    expect(credit.name).toBe('Préstamo');
    expect(await repo.listCredits()).toEqual([credit]);

    const updated = await repo.updateCredit(credit.id, { ...loan, annualRateBps: 1200 });
    expect(updated).toMatchObject({ id: credit.id, annualRateBps: 1200 });

    await repo.deleteCredit(credit.id);
    expect(await repo.getCredit(credit.id)).toBeUndefined();
  });

  it('rejects credits that could never be paid off', async () => {
    await expectRepositoryError(
      repo.addCredit({ ...loan, annualRateBps: 9_000, plans: [{ ...loan.plans[0]!, payment: 1 }] }),
      'INVALID_CREDIT',
    );
  });

  it('records balance updates as new plans, in date order', async () => {
    const credit = await repo.addCredit(loan);
    const later = { firstPaymentDate: '2026-06-10', balance: 300_000, payment: 100_000 };
    const earlier = { firstPaymentDate: '2026-04-10', balance: 700_000, payment: 100_000 };

    await repo.setCreditPlan(credit.id, later);
    const updated = await repo.setCreditPlan(credit.id, earlier);
    expect(updated.plans.map((p) => p.firstPaymentDate)).toEqual([
      '2026-01-10',
      '2026-04-10',
      '2026-06-10',
    ]);

    // Same date: replaces that update.
    const replaced = await repo.setCreditPlan(credit.id, { ...later, balance: 200_000 });
    expect(replaced.plans).toHaveLength(3);
    expect(replaced.plans[2]?.balance).toBe(200_000);

    const removed = await repo.deleteCreditPlan(credit.id, 1);
    expect(removed.plans.map((p) => p.firstPaymentDate)).toEqual(['2026-01-10', '2026-06-10']);
  });

  it('protects the credit as first registered', async () => {
    const credit = await repo.addCredit(loan);
    await expectRepositoryError(
      repo.setCreditPlan(credit.id, { firstPaymentDate: '2025-12-10', balance: 1, payment: 1 }),
      'INVALID_CREDIT',
    );
    await expectRepositoryError(repo.deleteCreditPlan(credit.id, 0), 'CANNOT_DELETE_FIRST_PLAN');
    await expectRepositoryError(repo.deleteCreditPlan(credit.id, 5), 'INVALID_CREDIT');
  });

  it('fails cleanly on missing credits', async () => {
    await expectRepositoryError(repo.updateCredit('nope', loan), 'CREDIT_NOT_FOUND');
    await expectRepositoryError(repo.setCreditPlan('nope', loan.plans[0]!), 'CREDIT_NOT_FOUND');
    await expectRepositoryError(repo.deleteCreditPlan('nope', 1), 'CREDIT_NOT_FOUND');
    await expectRepositoryError(repo.deleteCredit('nope'), 'CREDIT_NOT_FOUND');
  });
});

describe('whole dataset with budget and credits', () => {
  it('exports, replaces and clears budget items and credits too', async () => {
    expect(await repo.hasData()).toBe(false);
    await repo.addBudgetItem(rent);
    await repo.addCredit(loan);
    expect(await repo.hasData()).toBe(true);

    await repo.setInvestPlan({ percent: 10, sources: {} });
    const exported = await repo.exportData();
    expect(exported.budgetItems).toHaveLength(1);
    expect(exported.credits).toHaveLength(1);
    expect(exported.settings).toEqual({ investPlan: { percent: 10, sources: {} } });

    await repo.addCredit({ ...loan, name: 'Otro' });
    await repo.replaceAll(exported);
    expect(await repo.exportData()).toEqual(exported);

    // A backup without a plan brings back the defaults.
    await repo.replaceAll({ ...exported, settings: {} });
    expect(await repo.getInvestPlan()).toEqual({ percent: 20, sources: {} });

    await repo.clearAll();
    expect(await repo.hasData()).toBe(false);
  });
});

describe('schema migration', () => {
  it('upgrades version 2 budget items to say how often they repeat', async () => {
    const name = `migration-v2-${crypto.randomUUID()}`;
    const v2 = new Dexie(name);
    v2.version(1).stores({ accounts: 'id', events: 'id, accountId', meta: 'key' });
    v2.version(2).stores({ budgetItems: 'id', credits: 'id' });
    await v2.table('budgetItems').bulkAdd([
      { id: 'a', name: 'Renta', recurring: true },
      { id: 'b', name: 'Café', recurring: false },
    ]);
    v2.close();

    const db = createDb(name);
    await db.open();
    expect(await db.budgetItems.toArray()).toEqual([
      { id: 'a', name: 'Renta', repeat: 'monthly' },
      { id: 'b', name: 'Café', repeat: 'none' },
    ]);
    db.close();
  });

  it('opens a version 1 database keeping its data, with empty budget and credit tables', async () => {
    const name = `migration-${crypto.randomUUID()}`;
    const v1 = new Dexie(name);
    v1.version(1).stores({ accounts: 'id', events: 'id, accountId', meta: 'key' });
    await v1.table('accounts').add({ id: 'a1', name: 'Ahorro' });
    await v1.table('meta').put({ key: 'lastBackupAt', value: '2026-10-01T00:00:00.000Z' });
    v1.close();

    const db = createDb(name);
    await db.open();
    expect(db.verno).toBe(SCHEMA_VERSION);
    expect(await db.accounts.toArray()).toEqual([{ id: 'a1', name: 'Ahorro' }]);
    expect(await db.meta.get('lastBackupAt')).toBeDefined();
    expect(await db.budgetItems.count()).toBe(0);
    expect(await db.credits.count()).toBe(0);
    db.close();
  });
});
