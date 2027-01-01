/**
 * Валидация Full Backup до применения (RB-BK2, LO-6 фаза 2):
 * manifest (LO-2: ровно 3 утверждённых поля, версия формата === 3),
 * CSV (заголовок === каталог формата, типы строк, NOT NULL),
 * уникальность PK, FK-связи (открытый вопрос №1: FK-граф ARCHIVE).
 * CHECK-ограничения домена намеренно не дублируются (источник истины —
 * схема SQLite; срабатывают на INSERT внутри транзакции).
 */
import { serializeCsv } from '../src/backup/csv-serializer';
import { BACKUP_ENTITIES } from '../src/backup/entity-export';
import { RestoreError } from '../src/backup/errors';
import {
  RESTORE_DELETE_ORDER,
  RESTORE_ENTITIES,
  RESTORE_RELATIONS,
  type RestoreEntitySpec,
} from '../src/backup/restore-types';
import {
  csvFieldToValue,
  parseAllEntities,
  parseEntityCsv,
  validateManifestBytes,
  validateRelations,
  validateUniqueKeys,
} from '../src/backup/restore-validation';
import type { ZipArchiveEntry } from '../src/backup/zip-reader';

const ENCODER = new TextEncoder();
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const TS = '2026-12-26T10:00:00.000Z';

function specOf(table: string): RestoreEntitySpec {
  const spec = RESTORE_ENTITIES.find((entity) => entity.table === table);
  expect(spec).toBeDefined();
  return spec!;
}

function expectErrorCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RestoreError);
  expect((caught as RestoreError).code).toBe(code);
}

/** Строка значений в порядке колонок спецификации (ключи = имена колонок). */
function rowFromSpec(
  spec: RestoreEntitySpec,
  values: Record<string, string | number | null>,
): (string | number | null)[] {
  return spec.columns.map((column) => {
    if (!(column.name in values)) {
      throw new Error(`тест: отсутствует значение для колонки ${column.name}`);
    }
    return values[column.name]!;
  });
}

function csvOf(spec: RestoreEntitySpec, rows: readonly (readonly (string | number | null)[])[]): string {
  return serializeCsv(spec.columns.map((column) => column.name), rows);
}

function bytesOf(text: string): Uint8Array {
  return ENCODER.encode(text);
}

function recipeRow(overrides: Record<string, string | number | null> = {}): (string | number | null)[] {
  const spec = specOf('recipe');
  return rowFromSpec(spec, {
    id: 'rec-1',
    name: 'Test',
    method_code: 'V60',
    dose_per_serving_g: 18,
    status: 'ACTIVE',
    created_at: TS,
    updated_at: TS,
    version: 1,
    description: null,
    default_servings: null,
    water_ml: null,
    brew_time_s: null,
    water_temp_c: null,
    grind_size: null,
    method_params: null,
    notes: null,
    deleted_at: null,
    ...overrides,
  });
}

describe('validateManifestBytes (LO-2: ровно 3 утверждённых поля)', () => {
  const validManifest = JSON.stringify({
    backup_format_version: 5,
    app_version: '1.0.0',
    created_at: TS,
  });

  it('валидный manifest -> объект BackupManifest', () => {
    expect(validateManifestBytes(bytesOf(validManifest))).toEqual({
      backup_format_version: 5,
      app_version: '1.0.0',
      created_at: TS,
    });
  });

  it('backup_format_version != 5 -> RESTORE_MANIFEST_ERROR', () => {
    const text = JSON.stringify({
      backup_format_version: 2,
      app_version: '1.0.0',
      created_at: TS,
    });
    expectErrorCode(() => validateManifestBytes(bytesOf(text)), 'RESTORE_MANIFEST_ERROR');
  });

  it('backup_format_version не целое число -> ошибка', () => {
    const text = JSON.stringify({
      backup_format_version: 1.5,
      app_version: '1.0.0',
      created_at: TS,
    });
    expectErrorCode(() => validateManifestBytes(bytesOf(text)), 'RESTORE_MANIFEST_ERROR');
  });

  it('отсутствует created_at -> ошибка', () => {
    const text = JSON.stringify({ backup_format_version: 5, app_version: '1.0.0' });
    expectErrorCode(() => validateManifestBytes(bytesOf(text)), 'RESTORE_MANIFEST_ERROR');
  });

  it('app_version пустая строка -> ошибка', () => {
    const text = JSON.stringify({
      backup_format_version: 5,
      app_version: '',
      created_at: TS,
    });
    expectErrorCode(() => validateManifestBytes(bytesOf(text)), 'RESTORE_MANIFEST_ERROR');
  });

  it('created_at без миллисекунд -> ошибка', () => {
    const text = JSON.stringify({
      backup_format_version: 5,
      app_version: '1.0.0',
      created_at: '2026-12-26T10:00:00Z',
    });
    expectErrorCode(() => validateManifestBytes(bytesOf(text)), 'RESTORE_MANIFEST_ERROR');
  });

  it('created_at с невозможной календарной датой -> ошибка', () => {
    const text = JSON.stringify({
      backup_format_version: 5,
      app_version: '1.0.0',
      created_at: '2026-02-30T00:00:00.000Z',
    });
    expectErrorCode(() => validateManifestBytes(bytesOf(text)), 'RESTORE_MANIFEST_ERROR');
  });

  it('неизвестные дополнительные поля игнорируются (толерантное чтение)', () => {
    const text = JSON.stringify({
      backup_format_version: 5,
      app_version: '1.0.0',
      created_at: TS,
      schema_version: 99,
      device_id: 'unknown',
    });
    expect(validateManifestBytes(bytesOf(text)).backup_format_version).toBe(5);
  });

  it('не-объект JSON -> ошибка', () => {
    expectErrorCode(() => validateManifestBytes(bytesOf('[1,2]')), 'RESTORE_MANIFEST_ERROR');
    expectErrorCode(() => validateManifestBytes(bytesOf('"text"')), 'RESTORE_MANIFEST_ERROR');
  });

  it('невалидный UTF-8 -> ошибка', () => {
    expectErrorCode(
      () => validateManifestBytes(new Uint8Array([0xff, 0xfe, 0x00])),
      'RESTORE_MANIFEST_ERROR',
    );
  });

  it('невалидный JSON -> ошибка', () => {
    expectErrorCode(() => validateManifestBytes(bytesOf('{broken')), 'RESTORE_MANIFEST_ERROR');
  });
});

describe('csvFieldToValue: семантика null vs пустая строка', () => {
  it('пустое без кавычек -> null; кавычкованное "" -> пустая строка', () => {
    expect(csvFieldToValue({ text: '', quoted: false })).toBeNull();
    expect(csvFieldToValue({ text: '', quoted: true })).toBe('');
    expect(csvFieldToValue({ text: 'x', quoted: false })).toBe('x');
  });
});

describe('parseEntityCsv: заголовок и типы строк', () => {
  const recipeSpec = specOf('recipe');

  it('валидная строка: типы конвертированы (integer -> number, текст дословно)', () => {
    const rows = parseEntityCsv(recipeSpec, csvOf(recipeSpec, [recipeRow()]));
    expect(rows.length).toBe(1);
    expect(rows[0]![0]).toBe('rec-1');
    expect(rows[0]![3]).toBe(18); // dose_per_serving_g: integer
    expect(rows[0]![7]).toBe(1); // version: integer
    expect(rows[0]![8]).toBeNull(); // description: NULL
    expect(rows[0]![15]).toBeNull(); // notes: NULL
  });

  it('кавычкованная пустая строка в NOT NULL text -> допустимо', () => {
    const rows = parseEntityCsv(recipeSpec, csvOf(recipeSpec, [recipeRow({ name: '' })]));
    expect(rows[0]![1]).toBe('');
  });

  it('пустое без кавычек в NOT NULL text -> RESTORE_INVALID_ROW', () => {
    // serializeCsv сериализует null как пустое поле без кавычек.
    expectErrorCode(
      () => parseEntityCsv(recipeSpec, csvOf(recipeSpec, [recipeRow({ name: null })])),
      'RESTORE_INVALID_ROW',
    );
  });

  it('пустое без кавычек в NOT NULL integer -> RESTORE_INVALID_ROW', () => {
    expectErrorCode(
      () => parseEntityCsv(recipeSpec, csvOf(recipeSpec, [recipeRow({ dose_per_serving_g: null })])),
      'RESTORE_INVALID_ROW',
    );
  });

  it('float/экспонента/пробелы/unsafe-range в integer-колонке -> RESTORE_INVALID_ROW', () => {
    // Числа передаются как текст (CSV — текст): подмена через raw-сериализацию.
    const rawRows = [
      ['rec-1', 'Test', 'V60', '1.5', 'ACTIVE', TS, TS, '1', null, null, null, null, null, null, null, null, null],
      ['rec-1', 'Test', 'V60', '1e3', 'ACTIVE', TS, TS, '1', null, null, null, null, null, null, null, null, null],
      ['rec-1', 'Test', 'V60', ' 5', 'ACTIVE', TS, TS, '1', null, null, null, null, null, null, null, null, null],
      ['rec-1', 'Test', 'V60', '9007199254740993', 'ACTIVE', TS, TS, '1', null, null, null, null, null, null, null, null, null],
    ];
    for (const raw of rawRows) {
      expectErrorCode(
        () => parseEntityCsv(recipeSpec, csvOf(recipeSpec, [raw])),
        'RESTORE_INVALID_ROW',
      );
    }
  });

  it('не ISO 8601 UTC в datetime-колонке -> RESTORE_INVALID_ROW', () => {
    expectErrorCode(
      () => parseEntityCsv(recipeSpec, csvOf(recipeSpec, [recipeRow({ created_at: 'not-a-date' })])),
      'RESTORE_INVALID_ROW',
    );
  });

  it('невалидный JSON в json-колонке -> RESTORE_INVALID_ROW', () => {
    expectErrorCode(
      () => parseEntityCsv(recipeSpec, csvOf(recipeSpec, [recipeRow({ method_params: '{bad' })])),
      'RESTORE_INVALID_ROW',
    );
  });

  it('валидный JSON в json-колонке сохраняется дословно', () => {
    const rows = parseEntityCsv(recipeSpec, csvOf(recipeSpec, [recipeRow({ method_params: '{"a":1}' })]));
    expect(rows[0]![14]).toBe('{"a":1}');
  });

  it('заголовок с неверным числом колонок -> RESTORE_CSV_ERROR', () => {
    expectErrorCode(
      () => parseEntityCsv(recipeSpec, 'id,name\r\nrec-1,Test\r\n'),
      'RESTORE_CSV_ERROR',
    );
  });

  it('заголовок с неверным именем колонки -> RESTORE_CSV_ERROR', () => {
    expectErrorCode(
      () => parseEntityCsv(recipeSpec, 'id,nam,method_code\r\n'),
      'RESTORE_CSV_ERROR',
    );
  });

  it('строка с неверным числом полей -> RESTORE_CSV_ERROR', () => {
    expectErrorCode(
      () => parseEntityCsv(recipeSpec, csvOf(recipeSpec, [recipeRow()]) + 'extra,fields\r\n'),
      'RESTORE_CSV_ERROR',
    );
  });

  it('пустой файл (без заголовка) -> RESTORE_CSV_ERROR', () => {
    expectErrorCode(() => parseEntityCsv(recipeSpec, ''), 'RESTORE_CSV_ERROR');
  });

  it('файл только с заголовком -> 0 строк (валидно)', () => {
    expect(parseEntityCsv(recipeSpec, csvOf(recipeSpec, [])).length).toBe(0);
  });
});

describe('parseAllEntities: состав архива', () => {
  function headerOnlyEntries(): ZipArchiveEntry[] {
    return RESTORE_ENTITIES.map((spec) => ({
      name: spec.csvFile,
      data: bytesOf(csvOf(spec, [])),
    }));
  }

  it('все 10 CSV присутствуют -> map на 10 таблиц (пустые)', () => {
    const restored = parseAllEntities(headerOnlyEntries());
    expect(restored.size).toBe(RESTORE_ENTITIES.length);
    for (const spec of RESTORE_ENTITIES) {
      expect(restored.get(spec.table)!.length).toBe(0);
    }
  });

  it('отсутствующий CSV сущности -> RESTORE_CSV_ERROR', () => {
    const entries = headerOnlyEntries().filter((entry) => entry.name !== 'recipe.csv');
    expectErrorCode(() => parseAllEntities(entries), 'RESTORE_CSV_ERROR');
  });

  it('лишние записи архива игнорируются (толерантное чтение)', () => {
    const entries = [...headerOnlyEntries(), { name: 'extra.txt', data: bytesOf('x') }];
    expect(parseAllEntities(entries).size).toBe(RESTORE_ENTITIES.length);
  });

  it('невалидный UTF-8 в CSV -> RESTORE_CSV_ERROR', () => {
    const entries = headerOnlyEntries().map((entry) =>
      entry.name === 'recipe.csv'
        ? { name: entry.name, data: new Uint8Array([0xff, 0xfe]) }
        : entry,
    );
    expectErrorCode(() => parseAllEntities(entries), 'RESTORE_CSV_ERROR');
  });
});

describe('validateUniqueKeys: дубликаты PRIMARY KEY', () => {
  it('дубликат id recipe -> RESTORE_INVALID_ROW', () => {
    const restored = new Map<string, readonly (readonly (string | number | null)[])[]>([
      ['recipe', [recipeRow(), recipeRow()]],
    ]);
    expectErrorCode(() => validateUniqueKeys(restored), 'RESTORE_INVALID_ROW');
  });

  it('дубликат составного PK (recipe_id, position) -> RESTORE_INVALID_ROW', () => {
    const spec = specOf('recipe_ingredient');
    const rows = [
      rowFromSpec(spec, { recipe_id: 'rec-1', position: 1, ingredient_type: 'COFFEE', label: null, share_bps: 10000, quantity: null, unit: null }),
      rowFromSpec(spec, { recipe_id: 'rec-1', position: 1, ingredient_type: 'MILK', label: 'Milk', share_bps: null, quantity: 100, unit: 'ML' }),
    ];
    const restored = new Map<string, readonly (readonly (string | number | null)[])[]>([
      ['recipe_ingredient', rows],
    ]);
    expectErrorCode(() => validateUniqueKeys(restored), 'RESTORE_INVALID_ROW');
  });

  it('уникальные PK -> без ошибки', () => {
    const spec = specOf('recipe_ingredient');
    const rows = [
      rowFromSpec(spec, { recipe_id: 'rec-1', position: 1, ingredient_type: 'COFFEE', label: null, share_bps: 10000, quantity: null, unit: null }),
      rowFromSpec(spec, { recipe_id: 'rec-1', position: 2, ingredient_type: 'MILK', label: 'Milk', share_bps: null, quantity: 100, unit: 'ML' }),
    ];
    const restored = new Map<string, readonly (readonly (string | number | null)[])[]>([
      ['recipe_ingredient', rows],
    ]);
    expect(() => validateUniqueKeys(restored)).not.toThrow();
  });
});

describe('validateRelations: FK-связи архива (открытый вопрос №1)', () => {
  function baseTables(): Map<string, readonly (readonly (string | number | null)[])[]> {
    const recipeSpec = specOf('recipe');
    const sessionSpec = specOf('brew_session');
    const lotSpec = specOf('coffee_lot');
    const equipmentSpec = specOf('equipment');
    const map = new Map<string, readonly (readonly (string | number | null)[])[]>();
    map.set('recipe', [recipeRow()]);
    map.set('brew_session', [
      rowFromSpec(sessionSpec, {
        id: 'bs-1', op_id: 'op-1', recipe_id: 'rec-1', method_code: 'V60',
        servings_count: 1, total_dose: 18, occurred_at: TS, created_at: TS,
        device_id: DEVICE_ID, rating: null, notes: null, photo_ref: null,
        actual_brew_time_s: null, actual_yield_g: null, calculated_cost: null,
      }),
    ]);
    map.set('coffee_lot', [
      rowFromSpec(lotSpec, {
        id: 'lot-1', name: 'Lot', purchase_weight_g: 200, purchase_price: 1000,
        discount: 0, shipping: 0, currency: 'RUB', purchased_at: TS, version: 1,
        updated_at: TS, deleted_at: null,
      }),
    ]);
    map.set('equipment', [
      rowFromSpec(equipmentSpec, {
        id: 'eq-1', type_code: 'coffee_machine', name: 'Machine',
        manufacturer: null, model: null, purchased_at: '2026-11-01',
        notes: null, settings: null, version: 1, created_at: TS,
        updated_at: TS, deleted_at: null,
      }),
    ]);
    return map;
  }

  it('валидные связи -> без ошибки', () => {
    const map = baseTables();
    const ingredientSpec = specOf('recipe_ingredient');
    const movementSpec = specOf('inventory_movement');
    map.set('recipe_ingredient', [
      rowFromSpec(ingredientSpec, { recipe_id: 'rec-1', position: 1, ingredient_type: 'COFFEE', label: null, share_bps: 10000, quantity: null, unit: null }),
    ]);
    map.set('inventory_movement', [
      rowFromSpec(movementSpec, {
        op_id: 'mov-1', lot_id: 'lot-1', type: 'MOVEMENT_PURCHASE', quantity_grams: 200,
        occurred_at: TS, brew_session_id: null, correction_of: null, device_id: DEVICE_ID, note: null,
      }),
    ]);
    const linkSpec = specOf('recipe_equipment');
    map.set('recipe_equipment', [
      rowFromSpec(linkSpec, {
        id: 'link-1', recipe_id: 'rec-1', equipment_id: 'eq-1', version: 1,
        created_at: TS, updated_at: TS, deleted_at: null,
      }),
    ]);
    expect(() => validateRelations(map)).not.toThrow();
  });

  it('recipe_ingredient -> отсутствующий recipe: RESTORE_RELATION_ERROR', () => {
    const map = baseTables();
    const ingredientSpec = specOf('recipe_ingredient');
    map.set('recipe_ingredient', [
      rowFromSpec(ingredientSpec, { recipe_id: 'ghost', position: 1, ingredient_type: 'COFFEE', label: null, share_bps: 10000, quantity: null, unit: null }),
    ]);
    expectErrorCode(() => validateRelations(map), 'RESTORE_RELATION_ERROR');
  });

  it('brew_session -> отсутствующий recipe: RESTORE_RELATION_ERROR', () => {
    const map = baseTables();
    const sessionSpec = specOf('brew_session');
    map.set('brew_session', [
      rowFromSpec(sessionSpec, {
        id: 'bs-1', op_id: 'op-1', recipe_id: 'ghost', method_code: 'V60',
        servings_count: 1, total_dose: 18, occurred_at: TS, created_at: TS,
        device_id: DEVICE_ID, rating: null, notes: null, photo_ref: null,
        actual_brew_time_s: null, actual_yield_g: null, calculated_cost: null,
      }),
    ]);
    expectErrorCode(() => validateRelations(map), 'RESTORE_RELATION_ERROR');
  });

  it('recipe_snapshot.brew_session_id -> отсутствующая сессия: RESTORE_RELATION_ERROR', () => {
    const map = baseTables();
    const snapshotSpec = specOf('recipe_snapshot');
    map.set('recipe_snapshot', [
      rowFromSpec(snapshotSpec, {
        id: 'snap-1', brew_session_id: 'ghost', recipe_id: 'rec-1', recipe_version: 1,
        name: 'Test', method_code: 'V60', method_display_name: 'V60',
        dose_per_serving_g: 18, water_ml: null, brew_time_s: null, water_temp_c: null,
        grind_size: null, method_params: null, description: null, notes: null, created_at: TS,
      }),
    ]);
    expectErrorCode(() => validateRelations(map), 'RESTORE_RELATION_ERROR');
  });

  it('recipe_snapshot.recipe_id без FK (D2): ghost-рецепт допустим', () => {
    const map = baseTables();
    const snapshotSpec = specOf('recipe_snapshot');
    map.set('recipe_snapshot', [
      rowFromSpec(snapshotSpec, {
        id: 'snap-1', brew_session_id: 'bs-1', recipe_id: 'ghost-recipe', recipe_version: 1,
        name: 'Test', method_code: 'V60', method_display_name: 'V60',
        dose_per_serving_g: 18, water_ml: null, brew_time_s: null, water_temp_c: null,
        grind_size: null, method_params: null, description: null, notes: null, created_at: TS,
      }),
    ]);
    expect(() => validateRelations(map)).not.toThrow();
  });

  it('inventory_movement.lot_id -> отсутствующая партия: RESTORE_RELATION_ERROR', () => {
    const map = baseTables();
    const movementSpec = specOf('inventory_movement');
    map.set('inventory_movement', [
      rowFromSpec(movementSpec, {
        op_id: 'mov-1', lot_id: 'ghost', type: 'MOVEMENT_PURCHASE', quantity_grams: 200,
        occurred_at: TS, brew_session_id: null, correction_of: null, device_id: DEVICE_ID, note: null,
      }),
    ]);
    expectErrorCode(() => validateRelations(map), 'RESTORE_RELATION_ERROR');
  });

  it('brew_void -> отсутствующая сессия: RESTORE_RELATION_ERROR', () => {
    const map = baseTables();
    const voidSpec = specOf('brew_void');
    map.set('brew_void', [
      rowFromSpec(voidSpec, {
        op_id: 'void-1', correction_of: 'op-1', brew_session_id: 'ghost',
        occurred_at: TS, device_id: DEVICE_ID, reason: null,
      }),
    ]);
    expectErrorCode(() => validateRelations(map), 'RESTORE_RELATION_ERROR');
  });

  it('recipe_equipment.recipe_id -> отсутствующий recipe: RESTORE_RELATION_ERROR', () => {
    const map = baseTables();
    const linkSpec = specOf('recipe_equipment');
    map.set('recipe_equipment', [
      rowFromSpec(linkSpec, {
        id: 'link-1', recipe_id: 'ghost', equipment_id: 'eq-1', version: 1,
        created_at: TS, updated_at: TS, deleted_at: null,
      }),
    ]);
    expectErrorCode(() => validateRelations(map), 'RESTORE_RELATION_ERROR');
  });

  it('recipe_equipment.equipment_id -> отсутствующее equipment: RESTORE_RELATION_ERROR', () => {
    const map = baseTables();
    const linkSpec = specOf('recipe_equipment');
    map.set('recipe_equipment', [
      rowFromSpec(linkSpec, {
        id: 'link-1', recipe_id: 'rec-1', equipment_id: 'ghost', version: 1,
        created_at: TS, updated_at: TS, deleted_at: null,
      }),
    ]);
    expectErrorCode(() => validateRelations(map), 'RESTORE_RELATION_ERROR');
  });
});
describe('restore-parity: RESTORE_ENTITIES против каталога BACKUP_ENTITIES (RB-BK1)', () => {
  it('состав таблиц и имён CSV-файлов совпадает с каталогом backup', () => {
    expect(RESTORE_ENTITIES.map((spec) => spec.table).sort())
      .toEqual(BACKUP_ENTITIES.map((descriptor) => descriptor.tableName).sort());
    expect(RESTORE_ENTITIES.map((spec) => spec.csvFile).sort())
      .toEqual(BACKUP_ENTITIES.map((descriptor) => descriptor.fileName).sort());
  });

  it('колонки каждой сущности совпадают с каталогом дословно (имена и порядок)', () => {
    const byTable = new Map(BACKUP_ENTITIES.map((d) => [d.tableName, d]));
    for (const spec of RESTORE_ENTITIES) {
      const descriptor = byTable.get(spec.table);
      expect(descriptor).toBeDefined();
      expect(spec.columns.map((column) => column.name)).toEqual(descriptor!.columns);
    }
  });

  it('типы колонок — из допустимого набора формата', () => {
    const allowed = new Set(['text', 'integer', 'datetime', 'json']);
    for (const spec of RESTORE_ENTITIES) {
      for (const column of spec.columns) {
        expect(allowed.has(column.type)).toBe(true);
      }
    }
  });

  it('RESTORE_DELETE_ORDER: дети удаляются раньше родителей (FK RESTRICT)', () => {
    for (const relation of RESTORE_RELATIONS) {
      const childIndex = RESTORE_DELETE_ORDER.indexOf(relation.childTable);
      const parentIndex = RESTORE_DELETE_ORDER.indexOf(relation.parentTable);
      expect(childIndex).toBeGreaterThanOrEqual(0);
      expect(parentIndex).toBeGreaterThanOrEqual(0);
      expect(childIndex).toBeLessThan(parentIndex);
    }
  });

  it('RESTORE_RELATIONS: все FK-потомки после своих родителей в порядке импорта', () => {
    const importOrder = RESTORE_ENTITIES.map((spec) => spec.table);
    for (const relation of RESTORE_RELATIONS) {
      expect(importOrder.indexOf(relation.childTable))
        .toBeGreaterThan(importOrder.indexOf(relation.parentTable));
    }
  });
});
