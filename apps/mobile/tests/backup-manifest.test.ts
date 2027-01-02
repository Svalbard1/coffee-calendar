/**
 * Тесты manifest.json (RB-BK1, plan §2.3; LO-2: минимальный утверждённый
 * состав — ровно 4 поля; RB-CSM1: checksums — sha256 hex каждого CSV).
 * Валидация даты: regex + round-trip компонент Y/M/D (невозможные
 * календарные даты отклоняются). Валидация формы checksums: непустой
 * объект, ключи — непустые строки без обрамляющих пробелов, значения —
 * 64 символа нижнего регистра hex; порядок ключей checksums в JSON —
 * порядок вставки (каталог сущностей), детерминированно.
 */
import { BackupError } from '../src/backup/errors';
import { BACKUP_ENTITIES } from '../src/backup/entity-export';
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

/** Shape-валидный детерминированный hex64 для индекса (только цифры). */
function digestOf(index: number): string {
  return index.toString(16).padStart(64, '0');
}

/** Checksums полного каталога: ключи в порядке BACKUP_ENTITIES. */
const CATALOG_CHECKSUMS: Readonly<Record<string, string>> = Object.fromEntries(
  BACKUP_ENTITIES.map((entity, index) => [entity.fileName, digestOf(index)]),
);

describe('BACKUP_FORMAT_VERSION', () => {
  it('равен 7 (RB-CSM1: checksums — sha256 CSV-артефактов)', () => {
    expect(BACKUP_FORMAT_VERSION).toBe(7);
  });
});

describe('buildManifest (LO-2: минимальный состав)', () => {
  it('валидный вход → ровно 4 поля утверждённого состава', () => {
    const manifest = buildManifest({
      appVersion: '1.0.0',
      createdAt: '2026-12-26T10:00:00.000Z',
      checksums: CATALOG_CHECKSUMS,
    });
    expect(manifest).toEqual({
      backup_format_version: 7,
      app_version: '1.0.0',
      created_at: '2026-12-26T10:00:00.000Z',
      checksums: CATALOG_CHECKSUMS,
    });
    expect(Object.keys(manifest)).toEqual([
      'backup_format_version',
      'app_version',
      'created_at',
      'checksums',
    ]);
  });

  it('пустая версия приложения → BACKUP_SERIALIZATION_ERROR', () => {
    expectBackupErrorCode(
      () => buildManifest({
        appVersion: '',
        createdAt: '2026-12-26T10:00:00.000Z',
        checksums: CATALOG_CHECKSUMS,
      }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });

  it('версия с обрамляющими пробелами → BACKUP_SERIALIZATION_ERROR', () => {
    expectBackupErrorCode(
      () => buildManifest({
        appVersion: ' 1.0.0',
        createdAt: '2026-12-26T10:00:00.000Z',
        checksums: CATALOG_CHECKSUMS,
      }),
      'BACKUP_SERIALIZATION_ERROR',
    );
    expectBackupErrorCode(
      () => buildManifest({
        appVersion: '1.0.0 ',
        createdAt: '2026-12-26T10:00:00.000Z',
        checksums: CATALOG_CHECKSUMS,
      }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });

  it.each([
    ['пустая дата', ''],
    ['без разделения T', '2026-12-26 10:00:00.000Z'],
    ['без Z', '2026-12-26T10:00:00.000'],
    ['с обрамляющим пробелом', ' 2026-12-26T10:00:00.000Z'],
    ['локальное смещение', '2026-12-26T10:00:00.000+03:00'],
    ['невозможный день месяца', '2026-02-30T10:00:00.000Z'],
    ['месяц 13', '2026-13-01T10:00:00.000Z'],
    ['секунды 60', '2026-12-26T10:00:60.000Z'],
  ])('невалидная дата (%s) → BACKUP_SERIALIZATION_ERROR', (_label, createdAt) => {
    expectBackupErrorCode(
      () => buildManifest({ appVersion: '1.0.0', createdAt, checksums: CATALOG_CHECKSUMS }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });
});

describe('buildManifest: валидация формы checksums (RB-CSM1)', () => {
  const VALID_DATE = '2026-12-26T10:00:00.000Z';

  it('пустой объект → BACKUP_SERIALIZATION_ERROR', () => {
    expectBackupErrorCode(
      () => buildManifest({ appVersion: '1.0.0', createdAt: VALID_DATE, checksums: {} }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });

  it('значение не hex → BACKUP_SERIALIZATION_ERROR', () => {
    expectBackupErrorCode(
      () => buildManifest({
        appVersion: '1.0.0',
        createdAt: VALID_DATE,
        checksums: { 'recipe.csv': 'z'.repeat(64) },
      }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });

  it('значение в верхнем регистре → BACKUP_SERIALIZATION_ERROR', () => {
    expectBackupErrorCode(
      () => buildManifest({
        appVersion: '1.0.0',
        createdAt: VALID_DATE,
        checksums: { 'recipe.csv': 'A'.repeat(64) },
      }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });

  it('значение не из 64 символов → BACKUP_SERIALIZATION_ERROR', () => {
    expectBackupErrorCode(
      () => buildManifest({
        appVersion: '1.0.0',
        createdAt: VALID_DATE,
        checksums: { 'recipe.csv': 'a'.repeat(63) },
      }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });

  it('пустой ключ → BACKUP_SERIALIZATION_ERROR', () => {
    expectBackupErrorCode(
      () => buildManifest({
        appVersion: '1.0.0',
        createdAt: VALID_DATE,
        checksums: { '': digestOf(0) },
      }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });

  it('ключ с обрамляющим пробелом → BACKUP_SERIALIZATION_ERROR', () => {
    expectBackupErrorCode(
      () => buildManifest({
        appVersion: '1.0.0',
        createdAt: VALID_DATE,
        checksums: { ' recipe.csv': digestOf(0) },
      }),
      'BACKUP_SERIALIZATION_ERROR',
    );
    expectBackupErrorCode(
      () => buildManifest({
        appVersion: '1.0.0',
        createdAt: VALID_DATE,
        checksums: { 'recipe.csv ': digestOf(0) },
      }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });
});

describe('isValidIsoUtcTimestamp (round-trip компонент)', () => {
  it.each([
    '2026-12-26T10:00:00.000Z',
    '2024-02-29T00:00:00.000Z',
    '1970-01-01T00:00:00.000Z',
    '2026-12-31T23:59:59.999Z',
  ])('%s валидна', (timestamp) => {
    expect(isValidIsoUtcTimestamp(timestamp)).toBe(true);
  });

  it.each([
    '2026-02-30T10:00:00.000Z',
    '2025-02-29T10:00:00.000Z',
    '2026-13-01T10:00:00.000Z',
    '2026-00-10T10:00:00.000Z',
    '2026-12-00T10:00:00.000Z',
    '2026-12-26T24:00:00.000Z',
    '2026-12-26T10:60:00.000Z',
    '2026-12-26T10:00:60.000Z',
  ])('%s невалидна', (timestamp) => {
    expect(isValidIsoUtcTimestamp(timestamp)).toBe(false);
  });
});

describe('manifestToJson (детерминированная сериализация)', () => {
  it('компактный JSON с фиксированным порядком ключей (checksums — после created_at)', () => {
    const manifest = buildManifest({
      appVersion: '1.0.0',
      createdAt: '2026-12-26T10:00:00.000Z',
      checksums: {
        'recipe.csv': 'a'.repeat(64),
        'coffee_lot.csv': 'b'.repeat(64),
      },
    });
    expect(manifestToJson(manifest)).toBe(
      '{"backup_format_version":7,"app_version":"1.0.0",'
        + '"created_at":"2026-12-26T10:00:00.000Z",'
        + '"checksums":{"recipe.csv":"' + 'a'.repeat(64) + '",'
        + '"coffee_lot.csv":"' + 'b'.repeat(64) + '"}}',
    );
  });

  it('порядок ключей внутри checksums = порядок вставки (каталог сущностей)', () => {
    const manifest = buildManifest({
      appVersion: '1.0.0',
      createdAt: '2026-12-26T10:00:00.000Z',
      checksums: CATALOG_CHECKSUMS,
    });
    const text = manifestToJson(manifest);
    const section = text.slice(text.indexOf('"checksums":') + '"checksums":'.length);
    const keyOrder = [...section.matchAll(/"([^"]+)":"/g)].map((match) => match[1]);
    expect(keyOrder).toEqual(BACKUP_ENTITIES.map((entity) => entity.fileName));
  });

  it('детерминированность: один и тот же manifest → идентичные байты', () => {
    const manifest = buildManifest({
      appVersion: '2.3.4',
      createdAt: '2026-01-01T00:00:00.000Z',
      checksums: CATALOG_CHECKSUMS,
    });
    expect(manifestToJson(manifest)).toBe(manifestToJson(manifest));
  });

  it('round-trip: разобранный JSON эквивалентен manifest (4 поля)', () => {
    const manifest = buildManifest({
      appVersion: '1.0.0',
      createdAt: '2026-12-26T10:00:00.000Z',
      checksums: CATALOG_CHECKSUMS,
    });
    const parsed = JSON.parse(manifestToJson(manifest)) as Record<string, unknown>;
    expect(parsed).toEqual({ ...manifest });
    expect(Object.keys(parsed)).toEqual([
      'backup_format_version',
      'app_version',
      'created_at',
      'checksums',
    ]);
  });
});