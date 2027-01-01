/**
 * Тесты каталога и чтения сущностей User Export (RB-UE1, план §2
 * Q2-A/Q3-A; решение владельца 2026-12-27): инварианты состава и
 * неизменяемости каталога, чтение через реальный SQLite (node:sqlite,
 * подход проекта — НЕ проверка native SQLCipher): tombstone-фильтр
 * deleted_at IS NULL, детерминированный порядок PK ASC, пустые таблицы.
 */
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { EXPORT_ENTITIES, readEntityRows } from '../src/export/entity-export';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';

async function createTestDb(): Promise<CoffeeCalendarDatabase> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: 'export-entity-export-test.db',
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: async () => new ScriptedExecutor(
      new NodeSqliteExecutor(),
      { cipherVersion: '4.5.7', probes: ['readable', 'readable'] },
    ),
    lockTimeoutMs: 1000,
  });
  await db.initialize();
  return db;
}

/**
 * Компактный сид: recipe (rec-002 tombstone), recipe_ingredient,
 * brew_session, coffee_lot (lot-002 tombstone), inventory_movement.
 * Порядок вставки НЕ совпадает с порядком PK — проверка ORDER BY PK ASC.
 * Значения только bind-параметрами; CHECK-ограничения соблюдены.
 */
async function seedTestData(db: CoffeeCalendarDatabase): Promise<void> {
  // recipe: rec-002 (tombstone) до rec-001.
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version, notes, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?)',
    [
      'rec-002', 'Old recipe', 'FRENCH_PRESS', 15, 'ARCHIVED',
      '2026-12-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z', 1, null,
      '2026-12-20T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version, notes, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?)',
    [
      'rec-001', 'Ethiopia, Yirgacheffe "natural"', 'V60', 18, 'ACTIVE',
      '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z', 1, '', null,
    ],
  );
  // recipe_ingredient: pos-2 до pos-1 для rec-001; строка rec-002 (без
  // колонки deleted_at — фильтр Q3-A к этой таблице не применяется).
  await db.run(
    'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, label,'
      + ' share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['rec-001', 2, 'MILK', 'Milk', null, 100, 'ML'],
  );
  await db.run(
    'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, label,'
      + ' share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['rec-001', 1, 'COFFEE', null, 10000, null, null],
  );
  await db.run(
    'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, label,'
      + ' share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['rec-002', 1, 'OTHER', 'Cinnamon', null, 5, 'G'],
  );
  // brew_session: bs-002 до bs-001.
  await db.run(
    'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count,'
      + ' total_dose, occurred_at, created_at, device_id) VALUES (?,?,?,?,?,?,?,?,?)',
    [
      'bs-002', 'op-bs-002', 'rec-002', 'FRENCH_PRESS', 2, 30,
      '2026-12-21T08:00:00.000Z', '2026-12-21T08:00:00.000Z', DEVICE_ID,
    ],
  );
  await db.run(
    'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count,'
      + ' total_dose, occurred_at, created_at, device_id) VALUES (?,?,?,?,?,?,?,?,?)',
    [
      'bs-001', 'op-bs-001', 'rec-001', 'V60', 1, 18,
      '2026-12-22T09:30:00.000Z', '2026-12-22T09:30:00.000Z', DEVICE_ID,
    ],
  );
  // coffee_lot: lot-002 (tombstone) до lot-001.
  await db.run(
    'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount,'
      + ' shipping, currency, purchased_at, version, updated_at, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [
      'lot-002', 'Old lot', 100, 0, 0, 0, 'RUB',
      '2026-12-10T00:00:00.000Z', 1, '2026-12-25T00:00:00.000Z',
      '2026-12-25T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount,'
      + ' shipping, currency, purchased_at, version, updated_at, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [
      'lot-001', 'Ethiopia Guji 200g', 200, 125000, 5000, 300, 'RUB',
      '2026-12-15T00:00:00.000Z', 2, '2026-12-20T00:00:00.000Z', null,
    ],
  );
  // inventory_movement: mov-003 до mov-001/mov-002.
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams,'
      + ' occurred_at, device_id) VALUES (?,?,?,?,?,?)',
    [
      'mov-003', 'lot-002', 'MOVEMENT_VOID', -100,
      '2026-12-24T00:00:00.000Z', DEVICE_ID,
    ],
  );
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams,'
      + ' occurred_at, device_id) VALUES (?,?,?,?,?,?)',
    [
      'mov-001', 'lot-001', 'MOVEMENT_PURCHASE', 200,
      '2026-12-15T00:00:00.000Z', DEVICE_ID,
    ],
  );
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams,'
      + ' occurred_at, device_id) VALUES (?,?,?,?,?,?)',
    [
      'mov-002', 'lot-001', 'MOVEMENT_ADJUSTMENT', -15,
      '2026-12-20T12:00:00.000Z', DEVICE_ID,
    ],
  );

  // equipment (RB-EQ1): eq-002 tombstone ПЕРЕД eq-001 — проверка порядка;
  // name с запятой и кавычками — кейс кавычкования CSV.
  await db.run(
    'INSERT INTO equipment (id, type_code, name, manufacturer, model,'
      + ' purchased_at, notes, settings, version, created_at, updated_at, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'eq-002', 'grinder', 'Old grinder', null, null,
      null, null, null, 1, '2026-12-05T00:00:00.000Z',
      '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO equipment (id, type_code, name, manufacturer, model,'
      + ' purchased_at, notes, settings, version, created_at, updated_at, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'eq-001', 'coffee_machine', 'Машина, "основная"', 'Brews', 'X1',
      '2026-11-01', 'Куплена, "нравится"', '{"steam_wand":true}', 2,
      '2026-11-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z', null,
    ],
  );
  // recipe_equipment (RB-EQ1): link-002 tombstone ПЕРЕД link-001.
  await db.run(
    'INSERT INTO recipe_equipment (id, recipe_id, equipment_id, version,'
      + ' created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,?,?)',
    [
      'link-002', 'rec-001', 'eq-002', 2,
      '2026-12-06T00:00:00.000Z', '2026-12-25T00:00:00.000Z',
      '2026-12-25T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO recipe_equipment (id, recipe_id, equipment_id, version,'
      + ' created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,?,?)',
    [
      'link-001', 'rec-001', 'eq-001', 1,
      '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z', null,
    ],
  );
}

function descriptor(entityName: string) {
  const descriptor = EXPORT_ENTITIES.find((entity) => entity.entityName === entityName);
  if (descriptor === undefined) {
    throw new Error(`Сущность ${entityName} не найдена в каталоге`);
  }
  return descriptor;
}

describe('каталог EXPORT_ENTITIES (инварианты плана §2 Q2-A)', () => {
  it('состав и порядок: все 12 сущностей пользовательских данных (RB-CONS1: +1)', () => {
    expect(EXPORT_ENTITIES.map((entity) => entity.entityName)).toEqual([
      'recipe',
      'recipe_ingredient',
      'brew_session',
      'recipe_snapshot',
      'recipe_snapshot_ingredient',
      'brew_void',
      'coffee_lot',
      'inventory_movement',
      'equipment',
      'recipe_equipment',
      'brew_session_equipment',
      'brew_log_coffee_consumption',
    ]);
  });

  it('tableName совпадает с entityName (1:1 с таблицами схемы)', () => {
    for (const entity of EXPORT_ENTITIES) {
      expect(entity.tableName).toBe(entity.entityName);
    }
  });

  it('tombstone-флаги: recipe, coffee_lot, equipment, recipe_equipment (Q3-A + RB-EQ1)', () => {
    const tombstoned = EXPORT_ENTITIES
      .filter((entity) => entity.hasTombstone)
      .map((entity) => entity.entityName);
    expect(tombstoned).toEqual(['recipe', 'coffee_lot', 'equipment', 'recipe_equipment']);
  });

  it('tombstone-таблицы содержат колонку deleted_at', () => {
    for (const entity of EXPORT_ENTITIES) {
      if (entity.hasTombstone) {
        expect(entity.columns).toContain('deleted_at');
      }
    }
  });

  it('у каждой сущности непустые уникальные колонки и непустой порядок сортировки', () => {
    for (const entity of EXPORT_ENTITIES) {
      expect(entity.columns.length).toBeGreaterThan(0);
      expect(new Set(entity.columns).size).toBe(entity.columns.length);
      expect(entity.orderBy.length).toBeGreaterThan(0);
      for (const column of entity.orderBy) {
        expect(entity.columns).toContain(column);
      }
    }
  });

  it('каталог глубоко заморожен (инвариант неизменяемости)', () => {
    expect(Object.isFrozen(EXPORT_ENTITIES)).toBe(true);
    for (const entity of EXPORT_ENTITIES) {
      expect(Object.isFrozen(entity)).toBe(true);
      expect(Object.isFrozen(entity.columns)).toBe(true);
      expect(Object.isFrozen(entity.orderBy)).toBe(true);
    }
  });

  it('каталог неизменяем: попытки изменения отклоняются', () => {
    // Reflect.set на замороженном объекте возвращает false в любом режиме
    // (strict/sloppy) — детерминированная проверка неизменяемости.
    expect(Reflect.set(EXPORT_ENTITIES[0], 'entityName', 'hacked')).toBe(false);
    expect(EXPORT_ENTITIES[0].entityName).toBe('recipe');
    expect(Reflect.set(EXPORT_ENTITIES[0], 'columns', ['extra'])).toBe(false);
    expect(EXPORT_ENTITIES[0].columns).not.toContain('extra');
  });
});

describe('readEntityRows (реальный SQLite, node:sqlite)', () => {
  let db: CoffeeCalendarDatabase;

  beforeAll(async () => {
    db = await createTestDb();
    await seedTestData(db);
  });

  afterAll(async () => {
    await db.close();
  });

  it('recipe: tombstone-запись исключена (Q3-A), порядок id ASC', async () => {
    const rows = await readEntityRows(db, descriptor('recipe'));
    expect(rows.map((row) => row['id'])).toEqual(['rec-001']);
  });

  it('recipe_ingredient: порядок recipe_id ASC, position ASC; tombstone-фильтр не применяется (у таблицы нет deleted_at)', async () => {
    const rows = await readEntityRows(db, descriptor('recipe_ingredient'));
    expect(rows.map((row) => [row['recipe_id'], row['position']])).toEqual([
      ['rec-001', 1],
      ['rec-001', 2],
      ['rec-002', 1],
    ]);
  });

  it('brew_session: порядок id ASC независимо от порядка вставки', async () => {
    const rows = await readEntityRows(db, descriptor('brew_session'));
    expect(rows.map((row) => row['id'])).toEqual(['bs-001', 'bs-002']);
  });

  it('coffee_lot: tombstone-запись исключена (Q3-A)', async () => {
    const rows = await readEntityRows(db, descriptor('coffee_lot'));
    expect(rows.map((row) => row['id'])).toEqual(['lot-001']);
  });

  it('inventory_movement: порядок op_id ASC независимо от порядка вставки', async () => {
    const rows = await readEntityRows(db, descriptor('inventory_movement'));
    expect(rows.map((row) => row['op_id'])).toEqual([
      'mov-001',
      'mov-002',
      'mov-003',
    ]);
  });

  it('equipment / recipe_equipment: tombstone-записи исключены (Q3-A), порядок id ASC (RB-EQ1)', async () => {
    const equipmentRows = await readEntityRows(db, descriptor('equipment'));
    expect(equipmentRows.map((row) => row['id'])).toEqual(['eq-001']);
    const linkRows = await readEntityRows(db, descriptor('recipe_equipment'));
    expect(linkRows.map((row) => row['id'])).toEqual(['link-001']);
  });

  it('пустая таблица → пустой массив (валидно)', async () => {
    const rows = await readEntityRows(db, descriptor('brew_void'));
    expect(rows).toEqual([]);
  });

  it('строка содержит ровно колонки дескриптора', async () => {
    const entity = descriptor('recipe');
    const rows = await readEntityRows(db, entity);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([...entity.columns].sort());
    }
  });
});