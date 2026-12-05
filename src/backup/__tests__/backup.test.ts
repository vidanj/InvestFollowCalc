// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { AccountRecord, BudgetItemRecord, CreditRecord, EventRecord } from '../../db/schema';
import { SCHEMA_VERSION } from '../../db/schema';
import { backupFileName, BackupError, createBackup, readBackup, type BackupData } from '../backup';
import { decrypt, encrypt, fromBase64, PBKDF2_ITERATIONS, toBase64 } from '../crypto';
import { BACKUP_FORMAT, BACKUP_FORMAT_VERSION } from '../schema';

// Tests use few PBKDF2 iterations for speed; the count travels inside the file.
const FAST = { now: '2026-10-16T12:00:00.000Z', appVersion: '0.1.0', iterations: 1_000 };
const PASSWORD = 'correct horse battery';

const stamp = { createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' };
const account: AccountRecord = {
  id: 'acc-1',
  name: 'Ahorro',
  currency: 'MXN',
  color: '#2a78d6',
  archived: false,
  ...stamp,
};
const events: EventRecord[] = [
  {
    id: 'e1',
    accountId: 'acc-1',
    seq: 1,
    date: '2026-10-01',
    type: 'balance',
    balance: 1_000_000,
    ...stamp,
  },
  {
    id: 'e2',
    accountId: 'acc-1',
    seq: 2,
    date: '2026-10-12',
    type: 'balance',
    balance: 1_000_100,
    ...stamp,
  },
  {
    id: 'e3',
    accountId: 'acc-1',
    seq: 3,
    date: '2026-10-15',
    type: 'deposit',
    amount: 50_000,
    balanceAfter: 1_050_100,
    ...stamp,
  },
  {
    id: 'e4',
    accountId: 'acc-1',
    seq: 4,
    date: '2026-10-16',
    type: 'withdrawal',
    amount: 100,
    ...stamp,
  },
];
const budgetItems: BudgetItemRecord[] = [
  {
    id: 'b1',
    kind: 'income',
    name: 'Sueldo',
    amount: 3_000_000,
    currency: 'MXN',
    month: '2026-10',
    repeat: 'monthly',
    ...stamp,
  },
  {
    id: 'b2',
    kind: 'expense',
    name: 'Streaming',
    amount: 29_900,
    currency: 'MXN',
    category: 'subscriptions',
    month: '2026-10',
    repeat: 'monthly',
    endMonth: '2027-03',
    dueDay: 5,
    skippedMonths: ['2026-12'],
    ...stamp,
  },
  // Mirrors of the contribution e3 and the withdrawal e4.
  {
    id: 'b3',
    kind: 'expense',
    name: 'Aportación · Ahorro',
    amount: 50_000,
    currency: 'MXN',
    category: 'investment',
    month: '2026-10',
    repeat: 'none',
    sourceEventId: 'e3',
    ...stamp,
  },
  {
    id: 'b4',
    kind: 'income',
    name: 'Retiro · Ahorro',
    amount: 100,
    currency: 'MXN',
    month: '2026-10',
    repeat: 'none',
    sourceEventId: 'e4',
    ...stamp,
  },
];
const credits: CreditRecord[] = [
  {
    id: 'c1',
    name: 'Préstamo',
    currency: 'MXN',
    annualRateBps: 2750,
    ivaOnInterest: true,
    frequency: 'semimonthly',
    upfrontFees: 0,
    plans: [{ firstPaymentDate: '2026-11-02', balance: 10_000_000, payment: 154_912 }],
    ...stamp,
  },
];
const investPlan = { percent: 15, sources: { MXN: { kind: 'manual' as const, rateBps: 1_050 } } };
const data: BackupData = {
  accounts: [account],
  events,
  budgetItems,
  credits,
  settings: { investPlan },
};

async function expectBackupError(promise: Promise<unknown>, code: string) {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(BackupError);
  expect((error as BackupError).code).toBe(code);
}

/** A well-formed, correctly encrypted file around an arbitrary payload. */
async function fileWithPayload(payload: unknown): Promise<string> {
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  return JSON.stringify({
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    ...(await encrypt(plaintext, PASSWORD, 1_000)),
  });
}

const validPayload = () => ({
  schemaVersion: SCHEMA_VERSION,
  appVersion: '0.1.0',
  exportedAt: FAST.now,
  accounts: [account],
  events,
  budgetItems,
  credits,
  settings: { investPlan },
});

describe('createBackup / readBackup', () => {
  it('round-trips every account and movement exactly', async () => {
    const { fileName, text } = await createBackup(data, PASSWORD, FAST);

    expect(fileName).toBe('investfollowcalc-respaldo-2026-10-16.json');
    const contents = await readBackup(text, PASSWORD);
    expect(contents.accounts).toEqual(data.accounts);
    expect(contents.events).toEqual(data.events);
    expect(contents.budgetItems).toEqual(data.budgetItems);
    expect(contents.credits).toEqual(data.credits);
    expect(contents.settings).toEqual({ investPlan });
    expect(contents.exportedAt).toBe(FAST.now);
    expect(contents.appVersion).toBe('0.1.0');
  });

  it('never stores the data in plain text', async () => {
    const { text } = await createBackup(data, PASSWORD, FAST);
    expect(text).not.toContain('Ahorro');
    expect(text).not.toContain('1000000');
    expect(JSON.parse(text)).toMatchObject({
      format: BACKUP_FORMAT,
      formatVersion: 1,
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 1_000 },
      cipher: { name: 'AES-GCM' },
    });
  });

  it('uses 600,000 PBKDF2 iterations by default', async () => {
    const { text } = await createBackup(data, PASSWORD, { now: FAST.now, appVersion: '0.1.0' });
    expect((JSON.parse(text) as { kdf: { iterations: number } }).kdf.iterations).toBe(
      PBKDF2_ITERATIONS,
    );
    expect(PBKDF2_ITERATIONS).toBe(600_000);
  });

  it('rejects a wrong password', async () => {
    const { text } = await createBackup(data, PASSWORD, FAST);
    await expectBackupError(readBackup(text, 'wrong password'), 'WRONG_PASSWORD_OR_CORRUPT');
  });

  it('detects any altered byte', async () => {
    const { text } = await createBackup(data, PASSWORD, FAST);
    const envelope = JSON.parse(text) as { data: string; cipher: { iv: string } };
    const bytes = fromBase64(envelope.data);
    bytes[10] = (bytes[10] ?? 0) ^ 0x01;
    const tampered = JSON.stringify({ ...envelope, data: toBase64(bytes) });
    await expectBackupError(readBackup(tampered, PASSWORD), 'WRONG_PASSWORD_OR_CORRUPT');

    const iv = fromBase64(envelope.cipher.iv);
    iv[0] = (iv[0] ?? 0) ^ 0x01;
    const badIv = JSON.stringify({ ...envelope, cipher: { ...envelope.cipher, iv: toBase64(iv) } });
    await expectBackupError(readBackup(badIv, PASSWORD), 'WRONG_PASSWORD_OR_CORRUPT');
  });

  it('rejects files that are not backups', async () => {
    await expectBackupError(readBackup('not json at all', PASSWORD), 'NOT_A_BACKUP');
    await expectBackupError(readBackup('{"hello":"world"}', PASSWORD), 'NOT_A_BACKUP');
    await expectBackupError(readBackup('[1,2,3]', PASSWORD), 'NOT_A_BACKUP');
    await expectBackupError(
      readBackup(JSON.stringify({ format: BACKUP_FORMAT, formatVersion: 1 }), PASSWORD),
      'NOT_A_BACKUP',
    );
  });

  it('imports backups from version 1, which had no budget or credits', async () => {
    const v1 = {
      schemaVersion: 1,
      appVersion: '1.0.0',
      exportedAt: FAST.now,
      accounts: [account],
      events,
      settings: {},
    };
    const contents = await readBackup(await fileWithPayload(v1), PASSWORD);
    expect(contents.accounts).toEqual([account]);
    expect(contents.events).toEqual(events);
    expect(contents.budgetItems).toEqual([]);
    expect(contents.credits).toEqual([]);
  });

  it('imports backups from version 2, whose budget items were only monthly or one-off', async () => {
    // Version 2 had neither `repeat`, skipped months nor charge days.
    const toV2 = ({ repeat, ...item }: (typeof budgetItems)[number]) => {
      const v2Item = { ...item, recurring: repeat === 'monthly' };
      delete v2Item.skippedMonths;
      delete v2Item.dueDay;
      return v2Item;
    };
    const v2 = {
      ...validPayload(),
      schemaVersion: 2,
      budgetItems: [
        toV2(budgetItems[0]!),
        toV2({ ...budgetItems[1]!, repeat: 'none', endMonth: undefined }),
      ],
      settings: {},
    };
    const contents = await readBackup(await fileWithPayload(v2), PASSWORD);
    expect(contents.budgetItems.map((i) => i.repeat)).toEqual(['monthly', 'none']);
    expect(contents.budgetItems[0]).not.toHaveProperty('recurring');
    expect(contents.settings).toEqual({});
  });

  it('imports backups from version 3, before budget items could mirror a movement', async () => {
    const v3 = { ...validPayload(), schemaVersion: 3, budgetItems: budgetItems.slice(0, 2) };
    const contents = await readBackup(await fileWithPayload(v3), PASSWORD);
    expect(contents.budgetItems).toEqual(budgetItems.slice(0, 2));
    expect(contents.events).toEqual(events);
  });

  it('carries the months an expense was marked as paid, with or without a charge day', async () => {
    const gym: BudgetItemRecord = {
      id: 'b5',
      kind: 'expense',
      name: 'Gimnasio',
      amount: 50_000,
      currency: 'MXN',
      category: 'health',
      month: '2026-10',
      repeat: 'monthly',
      skippedMonths: ['2026-11'],
      paidMonths: ['2026-10', '2026-12'],
      ...stamp,
    };
    // Paid in advance: before its charge day.
    const insurance: BudgetItemRecord = {
      id: 'b6',
      kind: 'expense',
      name: 'Seguro',
      amount: 300_000,
      currency: 'MXN',
      category: 'other',
      month: '2026-10',
      repeat: 'yearly',
      dueDay: 20,
      paidMonths: ['2026-10'],
      ...stamp,
    };
    const { text } = await createBackup(
      { ...data, budgetItems: [...budgetItems, gym, insurance] },
      PASSWORD,
      FAST,
    );
    const contents = await readBackup(text, PASSWORD);
    expect(contents.budgetItems.slice(-2)).toEqual([gym, insurance]);
  });

  it('keeps the link between a movement and its budget item', async () => {
    const { text } = await createBackup(data, PASSWORD, FAST);
    const contents = await readBackup(text, PASSWORD);
    expect(contents.budgetItems.map((i) => i.sourceEventId)).toEqual([
      undefined,
      undefined,
      'e3',
      'e4',
    ]);
  });

  it('refuses backups from a newer app version', async () => {
    const { text } = await createBackup(data, PASSWORD, FAST);
    const newerFormat = JSON.stringify({ ...JSON.parse(text), formatVersion: 99 });
    await expectBackupError(readBackup(newerFormat, PASSWORD), 'UNSUPPORTED_VERSION');

    const newerSchema = await fileWithPayload({ ...validPayload(), schemaVersion: 99 });
    await expectBackupError(readBackup(newerSchema, PASSWORD), 'UNSUPPORTED_VERSION');
  });

  it('rejects decrypted content that is incomplete or inconsistent', async () => {
    const cases: unknown[] = [
      'just a string',
      { ...validPayload(), schemaVersion: undefined },
      { ...validPayload(), accounts: [{ ...account, currency: 'EUR' }] },
      { ...validPayload(), events: [...events, { ...events[0], id: 'e9', accountId: 'ghost' }] },
      { ...validPayload(), accounts: [account, account] },
      { ...validPayload(), events: [...events, events[1]] },
      { ...validPayload(), events: events.slice(2) }, // timeline no longer starts with a balance
      { ...validPayload(), events: [] }, // account without its initial balance
      { ...validPayload(), events: [{ ...events[0], balance: 1.5 }] },
      { ...validPayload(), budgetItems: undefined },
      { ...validPayload(), budgetItems: [...budgetItems, budgetItems[0]] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[0], amount: 0 }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[1], category: 'pets' }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[1], endMonth: '2026-01' }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[1], repeat: 'daily' }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[0], skippedMonths: ['2026-11'] }] }, // income
      { ...validPayload(), budgetItems: [{ ...budgetItems[1], skippedMonths: ['2026-1'] }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[0], paidMonths: ['2026-11'] }] }, // income
      // Yearly without a charge day.
      {
        ...validPayload(),
        budgetItems: [
          {
            ...budgetItems[1],
            repeat: 'yearly',
            dueDay: undefined,
            skippedMonths: undefined,
            paidMonths: ['2026-10'],
          },
        ],
      },
      // Paid in a month it was skipped.
      { ...validPayload(), budgetItems: [{ ...budgetItems[1], paidMonths: ['2026-12'] }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[1], repeat: 'weekly' }] }, // no first date
      { ...validPayload(), budgetItems: [{ ...budgetItems[1], dueDay: 32 }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[1], dueDay: '5' }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[0], dueDay: 15 }] }, // income
      // Budget items mirroring movements must match them exactly.
      { ...validPayload(), budgetItems: [{ ...budgetItems[2], sourceEventId: 'ghost' }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[2], sourceEventId: 'e1' }] }, // a balance
      { ...validPayload(), budgetItems: [{ ...budgetItems[2], sourceEventId: 'e4' }] }, // withdrawal
      { ...validPayload(), budgetItems: [{ ...budgetItems[2], amount: 49_999 }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[2], month: '2026-11' }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[2], currency: 'USD' }] },
      { ...validPayload(), budgetItems: [budgetItems[2], { ...budgetItems[2], id: 'b5' }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[2], category: 'other' }] },
      { ...validPayload(), budgetItems: [{ ...budgetItems[3], repeat: 'monthly' }] },
      { ...validPayload(), settings: { investPlan: { percent: 120, sources: {} } } },
      {
        ...validPayload(),
        settings: {
          investPlan: { percent: 10, sources: { MXN: { kind: 'manual', rateBps: -1 } } },
        },
      },
      { ...validPayload(), credits: [...credits, credits[0]] },
      { ...validPayload(), credits: [{ ...credits[0], frequency: 'daily' }] },
      { ...validPayload(), credits: [{ ...credits[0], plans: [] }] },
      // A payment that never lowers the debt would make the schedule endless.
      {
        ...validPayload(),
        credits: [
          {
            ...credits[0],
            plans: [{ firstPaymentDate: '2026-11-02', balance: 10_000_000, payment: 1 }],
          },
        ],
      },
    ];
    for (const payload of cases) {
      await expectBackupError(
        readBackup(await fileWithPayload(payload), PASSWORD),
        'INVALID_CONTENT',
      );
    }

    const notJson = JSON.stringify({
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      ...(await encrypt(new TextEncoder().encode('{oops'), PASSWORD, 1_000)),
    });
    await expectBackupError(readBackup(notJson, PASSWORD), 'INVALID_CONTENT');
  });

  it('drops unknown fields instead of storing them', async () => {
    const contents = await readBackup(
      await fileWithPayload({
        ...validPayload(),
        accounts: [{ ...account, injected: '<script>' }],
      }),
      PASSWORD,
    );
    expect(contents.accounts[0]).not.toHaveProperty('injected');
  });

  it('accepts an empty backup', async () => {
    const empty = { accounts: [], events: [], budgetItems: [], credits: [], settings: {} };
    const { text } = await createBackup(empty, PASSWORD, FAST);
    expect(await readBackup(text, PASSWORD)).toMatchObject(empty);
  });

  it('names files by export date', () => {
    expect(backupFileName('2027-01-05T23:59:59.000Z')).toBe(
      'investfollowcalc-respaldo-2027-01-05.json',
    );
  });
});

describe('crypto', () => {
  it('uses a fresh salt and IV for every encryption', async () => {
    const plaintext = new TextEncoder().encode('same input');
    const a = await encrypt(plaintext, PASSWORD, 1_000);
    const b = await encrypt(plaintext, PASSWORD, 1_000);
    expect(a.kdf.salt).not.toBe(b.kdf.salt);
    expect(a.cipher.iv).not.toBe(b.cipher.iv);
    expect(a.data).not.toBe(b.data);
    expect(new TextDecoder().decode(await decrypt(b, PASSWORD))).toBe('same input');
  });

  it('round-trips base64 for every byte value', () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
  });
});
