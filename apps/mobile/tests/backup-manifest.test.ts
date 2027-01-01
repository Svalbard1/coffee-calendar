/**
 * Тесты manifest.json (RB-BK1, план §2.3; LO-2: минимальный утверждённый
 * состав — ровно три поля). Валидация даты: regex + round-trip
 * Y/M/D-компонентов (невозможные календарные даты отклоняются).
 */
import { BackupError } from '../src/backup/errors';
import {
  BACKUP_FORMAT_VERSION,
  buildManifest,
  isValidIsoUtcTimestamp,
  manifestToJson,
} from '../src/backup/backup-manifest';

function expectBackupErrorCode(action: () => unknown, code: string): void {
  try {
    action();
    throw new Error('ожидалось исключение');
  } catch (error) {
    expect((error as BackupError).code).toBe(code);
    expect((error as BackupError).name).toBe('BackupError');
  }
}

describe('BACKUP_FORMAT_VERSION', () => {
  it('равен 5 (RB-FIN1: расширение формата — calculated_cost в brew_session)', () => {
    expect(BACKUP_FORMAT_VERSION).toBe(5);
  });
});

describe('buildManifest (минимальный состав LO-2)', () => {
  it('валидный вход → ровно три поля в утверждённом составе', () => {
    const manifest = buildManifest({
      appVersion: '1.0.0',
      createdAt: '2026-12-26T10:00:00.000Z',
    });
    expect(manifest).toEqual({
      backup_format_version: 5,
      app_version: '1.0.0',
      created_at: '2026-12-26T10:00:00.000Z',
    });
    expect(Object.keys(manifest)).toEqual([
      'backup_format_version',
      'app_version',
      'created_at',
    ]);
  });

  it('пустая версия приложения → BACKUP_SERIALIZATION_ERROR', () => {
    expectBackupErrorCode(
      () => buildManifest({ appVersion: '', createdAt: '2026-12-26T10:00:00.000Z' }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });

  it('версия с обрамляющими пробелами → BACKUP_SERIALIZATION_ERROR', () => {
    expectBackupErrorCode(
      () => buildManifest({ appVersion: ' 1.0.0', createdAt: '2026-12-26T10:00:00.000Z' }),
      'BACKUP_SERIALIZATION_ERROR',
    );
    expectBackupErrorCode(
      () => buildManifest({ appVersion: '1.0.0 ', createdAt: '2026-12-26T10:00:00.000Z' }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });

  it.each([
    ['пустая строка', ''],
    ['не дата', 'not-a-date'],
    ['без миллисекунд', '2026-12-26T10:00:00Z'],
    ['без Z-дизайатора', '2026-12-26T10:00:00.000'],
    ['локальное смещение', '2026-12-26T10:00:00.000+03:00'],
    ['13-й месяц', '2026-13-01T00:00:00.000Z'],
    ['30 февраля', '2026-02-30T00:00:00.000Z'],
    ['25-й час', '2026-12-26T25:00:00.000Z'],
    ['60-я минута', '2026-12-26T10:60:00.000Z'],
  ])('некорректная дата (%s) → BACKUP_SERIALIZATION_ERROR', (_label, createdAt) => {
    expectBackupErrorCode(
      () => buildManifest({ appVersion: '1.0.0', createdAt }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });
});

describe('isValidIsoUtcTimestamp (round-trip компонентов)', () => {
  it('принимает корректные даты', () => {
    expect(isValidIsoUtcTimestamp('2026-12-26T10:00:00.000Z')).toBe(true);
    expect(isValidIsoUtcTimestamp('2024-02-29T23:59:59.999Z')).toBe(true); // високосный год
    expect(isValidIsoUtcTimestamp('2026-12-31T00:00:00.000Z')).toBe(true);
  });

  it('отклоняет невозможные календарные даты и форматы', () => {
    expect(isValidIsoUtcTimestamp('2023-02-29T00:00:00.000Z')).toBe(false); // не високосный
    expect(isValidIsoUtcTimestamp('2026-04-31T00:00:00.000Z')).toBe(false); // апрель — 30 дней
    expect(isValidIsoUtcTimestamp('2026-00-10T00:00:00.000Z')).toBe(false); // месяц 00
    expect(isValidIsoUtcTimestamp('2026-12-26T10:00:00.000')).toBe(false); // без Z
  });
});

describe('manifestToJson (детерминированная сериализация)', () => {
  it('компактный JSON с фиксированным порядком ключей', () => {
    const manifest = buildManifest({
      appVersion: '1.0.0',
      createdAt: '2026-12-26T10:00:00.000Z',
    });
    expect(manifestToJson(manifest))
      .toBe('{"backup_format_version":5,"app_version":"1.0.0","created_at":"2026-12-26T10:00:00.000Z"}');
  });

  it('детерминированность: один manifest → идентичные байты', () => {
    const manifest = buildManifest({
      appVersion: '2.3.4',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(manifestToJson(manifest)).toBe(manifestToJson(manifest));
  });

  it('round-trip: разобранный JSON эквивалентен manifest', () => {
    const manifest = buildManifest({
      appVersion: '1.0.0',
      createdAt: '2026-12-26T10:00:00.000Z',
    });
    const parsed = JSON.parse(manifestToJson(manifest)) as Record<string, unknown>;
    expect(parsed).toEqual({ ...manifest });
    expect(Object.keys(parsed)).toEqual(['backup_format_version', 'app_version', 'created_at']);
  });
});