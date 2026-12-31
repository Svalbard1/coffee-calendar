/**
 * Тесты EquipmentRepository (RB-EQ1): создание/обновление/tombstone
 * equipment, выборки (активные и с tombstone), парсинг settings,
 * коды ошибок и атомарность мутаций. Реальный SQLite (node:sqlite)
 * через полный стек Database Layer — подход как в
 * inventory-repository.test.ts (НЕ проверка native SQLCipher).
 */
import { EquipmentValidationError } from '../src/domain/equipment/validation';
import type { EquipmentUpdateInput, NewEquipmentInput } from '../src/domain/equipment/types';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import type { RawSqlExecutor, SQLiteBindParams, SQLiteRunResult } from '../src/db/types';
import {
  EquipmentRepository,
  EquipmentRepositoryError,
  parseEquipmentSettings,
} from '../src/repositories/equipment-repository';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-26T10:00:00.000Z';
const LATER_ISO = '2026-12-26T11:00:00.000Z';
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEVICE_ID = 'device-test';
const RECIPE_ID = '018f3b2e-7c4a-7abc-8cde-f012345678a1';
const BREW_SESSION_ID = '018f3b2e-7c4a-7abc-8cde-f012345678b1';

function makeInput(overrides: Partial<NewEquipmentInput> = {}): NewEquipmentInput {
  return {
    type_code: 'coffee_machine',
    name: 'Кофемашина',
    ...overrides,
  };
}

/**
 * Обёртка реального SQLite: делегирует всё NodeSqliteExecutor, но
 * бросает ошибку на N-м совпадении по подстроке SQL (атомарность).
 */
class FailOnSqlExecutor implements RawSqlExecutor {
  private readonly delegate: NodeSqliteExecutor;
  private readonly pattern: string;
  private readonly failAt: number;
  private seen = 0;

  constructor(delegate: NodeSqliteExecutor, pattern: string, failAt: number) {
    this.delegate = delegate;
    this.pattern = pattern;
    this.failAt = failAt;
  }

  private shouldFail(sql: string): void {
    if (sql.includes(this.pattern)) {
      this.seen += 1;
      if (this.seen >= this.failAt) {
        throw new Error(`deliberate failure on SQL #${this.seen}: ${this.pattern}`);
      }
    }
  }

  async execAsync(sql: string): Promise<void> {
    this.shouldFail(sql);
    return this.delegate.execAsync(sql);
  }

  async runAsync(sql: string, params?: SQLiteBindParams): Promise<SQLiteRunResult> {
    this.shouldFail(sql);
    return this.delegate.runAsync(sql, params);
  }

  async getFirstAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T | null> {
    return this.delegate.getFirstAsync<T>(sql, params);
  }

  async getAllAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T[]> {
    return this.delegate.getAllAsync<T>(sql, params);
  }

  async closeAsync(): Promise<void> {
    return this.delegate.closeAsync();
  }
}

interface TestRepo {
  db: CoffeeCalendarDatabase;
  repo: EquipmentRepository;
  now: { iso: string };
}

async function createTestRepo(
  createExecutor?: () => RawSqlExecutor,
): Promise<TestRepo> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: 'equipment-repository-test.db',
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: async () => new ScriptedExecutor(
      createExecutor !== undefined ? createExecutor() : new NodeSqliteExecutor(),
      { cipherVersion: '4.5.7', probes: ['readable', 'readable'] },
    ),
    lockTimeoutMs: 1000,
  });
  await db.initialize();
  const now = { iso: NOW_ISO };
  const repo = new EquipmentRepository({ db, randomSource: new FakeCsprng(), nowIso: () => now.iso });
  return { db, repo, now };
}

/** Сеедит recipe + brew_session — FK-родителей для связей brew_session_equipment. */
async function seedBrewSession(db: CoffeeCalendarDatabase, brewSessionId: string): Promise<void> {
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version) VALUES (?,?,?,?,?,?,?,?)',
    [RECIPE_ID, 'Рецепт', 'V60', 18, 'ACTIVE', NOW_ISO, NOW_ISO, 1],
  );
  await db.run(
    'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count,'
      + ' total_dose, occurred_at, created_at, device_id, rating, notes,'
      + ' photo_ref, actual_brew_time_s, actual_yield_g)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [brewSessionId, `op-${brewSessionId}`, RECIPE_ID, 'V60', 2, 30,
     NOW_ISO, NOW_ISO, DEVICE_ID, null, null, null, null, null],
  );
}

/** Вставляет одну связь brew_session_equipment с явным id (контроль порядка). */
async function seedLink(
  db: CoffeeCalendarDatabase,
  id: string,
  brewSessionId: string,
  equipmentId: string,
  settingsSnapshot: string | null,
): Promise<void> {
  await db.run(
    'INSERT INTO brew_session_equipment (id, brew_session_id, equipment_id,'
      + ' settings_snapshot, created_at, device_id) VALUES (?,?,?,?,?,?)',
    [id, brewSessionId, equipmentId, settingsSnapshot, NOW_ISO, DEVICE_ID],
  );
}

/** Ожидает EquipmentRepositoryError с ожидаемым кодом. */
async function expectRepoErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(EquipmentRepositoryError);
  expect((error as EquipmentRepositoryError).code).toBe(code);
}

/** Ожидает EquipmentValidationError с ожидаемым кодом. */
async function expectValidationCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(EquipmentValidationError);
  expect((error as EquipmentValidationError).code).toBe(code);
}

describe('EquipmentRepository.createEquipment', () => {
  it('создаёт equipment; version = 1; deleted_at = null; id — UUIDv7 (N-9)', async () => {
    const { repo, now } = await createTestRepo();
    const equipment = await repo.createEquipment(makeInput());
    expect(equipment.version).toBe(1);
    expect(equipment.deleted_at).toBeNull();
    expect(equipment.created_at).toBe(now.iso);
    expect(equipment.updated_at).toBe(now.iso);
    expect(UUID_V7_RE.test(equipment.id)).toBe(true);
  });

  it('round-trip всех полей, включая settings (JSON-объект)', async () => {
    const { repo } = await createTestRepo();
    const equipment = await repo.createEquipment(
      makeInput({
        manufacturer: 'Brews',
        model: 'X1',
        purchased_at: '2026-11-01',
        notes: 'Куплена',
        settings: { steam_wand: true },
      }),
    );
    expect(equipment.manufacturer).toBe('Brews');
    expect(equipment.model).toBe('X1');
    expect(equipment.purchased_at).toBe('2026-11-01');
    expect(equipment.notes).toBe('Куплена');
    expect(equipment.settings).toEqual({ steam_wand: true });
  });

  it('невалидный вход → EquipmentValidationError (запись не выполняется)', async () => {
    const { db, repo } = await createTestRepo();
    await expectValidationCode(
      repo.createEquipment(makeInput({ type_code: 'custom_type' as never })),
      'EQUIPMENT_TYPE_CODE_INVALID',
    );
    const count = await db.getFirst<Record<string, unknown>>('SELECT COUNT(*) AS cnt FROM equipment');
    expect(Number(count?.['cnt'])).toBe(0);
  });
});

describe('EquipmentRepository.updateEquipment', () => {
  it('обновляет поля; version +1; updated_at = now; undefined-поля не трогаются', async () => {
    const { repo, now } = await createTestRepo();
    const created = await repo.createEquipment(makeInput({ notes: 'Заметка' }));

    now.iso = LATER_ISO;
    const updated = await repo.updateEquipment(created.id, { name: 'Новое имя' });
    expect(updated.name).toBe('Новое имя');
    expect(updated.version).toBe(2);
    expect(updated.notes).toBe('Заметка'); // undefined — не изменено
    expect(updated.updated_at).toBe(LATER_ISO);
  });

  it('null очищает nullable-поля', async () => {
    const { repo } = await createTestRepo();
    const created = await repo.createEquipment(makeInput({ manufacturer: 'Brews', notes: 'Заметка' }));
    const updated = await repo.updateEquipment(created.id, { manufacturer: null, notes: null });
    expect(updated.manufacturer).toBeNull();
    expect(updated.notes).toBeNull();
  });

  it('type_code во входе отклоняется (О-14/EQ-12)', async () => {
    const { repo } = await createTestRepo();
    const created = await repo.createEquipment(makeInput());
    const badInput = { type_code: 'grinder' } as unknown as EquipmentUpdateInput;
    await expectValidationCode(
      repo.updateEquipment(created.id, badInput),
      'EQUIPMENT_TYPE_CODE_INVALID',
    );
  });

  it('tombstone-запись → EQUIPMENT_ALREADY_DELETED; отсутствующая → EQUIPMENT_NOT_FOUND', async () => {
    const { repo } = await createTestRepo();
    const created = await repo.createEquipment(makeInput());
    await repo.tombstoneEquipment(created.id);
    await expectRepoErrorCode(
      repo.updateEquipment(created.id, { name: 'X' }),
      'EQUIPMENT_ALREADY_DELETED',
    );
    await expectRepoErrorCode(
      repo.updateEquipment('018f3b2e-7c4a-7abc-8cde-f01234567899', { name: 'X' }),
      'EQUIPMENT_NOT_FOUND',
    );
  });

  it('атомарность: сбой внутри транзакции не оставляет частичных изменений', async () => {
    const { db, repo } = await createTestRepo(
      () => new FailOnSqlExecutor(new NodeSqliteExecutor(), 'UPDATE equipment', 1),
    );
    const created = await repo.createEquipment(makeInput({ name: 'Исходное' }));
    await expect(repo.updateEquipment(created.id, { name: 'Новое' })).rejects.toThrow(/deliberate failure/);
    const row = await db.getFirst<Record<string, unknown>>(
      'SELECT name, version FROM equipment WHERE id = ?',
      [created.id],
    );
    expect(row?.['name']).toBe('Исходное');
    expect(Number(row?.['version'])).toBe(1);
  });
});

describe('EquipmentRepository.tombstoneEquipment', () => {
  it('устанавливает deleted_at; version +1; повторный tombstone → EQUIPMENT_ALREADY_DELETED', async () => {
    const { repo, now } = await createTestRepo();
    const created = await repo.createEquipment(makeInput());
    now.iso = LATER_ISO;
    const tombstoned = await repo.tombstoneEquipment(created.id);
    expect(tombstoned.deleted_at).toBe(LATER_ISO);
    expect(tombstoned.version).toBe(2);
    await expectRepoErrorCode(repo.tombstoneEquipment(created.id), 'EQUIPMENT_ALREADY_DELETED');
    await expectRepoErrorCode(
      repo.tombstoneEquipment('018f3b2e-7c4a-7abc-8cde-f01234567899'),
      'EQUIPMENT_NOT_FOUND',
    );
  });
});

describe('EquipmentRepository: выборки', () => {
  it('getActiveEquipment: активная — возвращается; tombstone/отсутствующая → EQUIPMENT_NOT_FOUND', async () => {
    const { repo } = await createTestRepo();
    const active = await repo.createEquipment(makeInput());
    const deleted = await repo.createEquipment(makeInput({ name: 'Удалённая' }));
    await repo.tombstoneEquipment(deleted.id);

    const found = await repo.getActiveEquipment(active.id);
    expect(found?.id).toBe(active.id);
    await expectRepoErrorCode(repo.getActiveEquipment(deleted.id), 'EQUIPMENT_NOT_FOUND');
    await expectRepoErrorCode(
      repo.getActiveEquipment('018f3b2e-7c4a-7abc-8cde-f01234567899'),
      'EQUIPMENT_NOT_FOUND',
    );
  });

  it('getEquipmentByIdIncludingTombstone: tombstone-запись возвращается', async () => {
    const { repo } = await createTestRepo();
    const deleted = await repo.createEquipment(makeInput());
    await repo.tombstoneEquipment(deleted.id);
    const found = await repo.getEquipmentByIdIncludingTombstone(deleted.id);
    expect(found?.id).toBe(deleted.id);
    expect(found?.deleted_at).not.toBeNull();
    await expectRepoErrorCode(
      repo.getEquipmentByIdIncludingTombstone('018f3b2e-7c4a-7abc-8cde-f01234567899'),
      'EQUIPMENT_NOT_FOUND',
    );
  });

  it('listActiveEquipment: tombstone исключены; порядок type_code ASC, name ASC, id ASC', async () => {
    const { repo } = await createTestRepo();
    await repo.createEquipment(makeInput({ type_code: 'grinder', name: 'B grinder' }));
    await repo.createEquipment(makeInput({ type_code: 'grinder', name: 'A grinder' }));
    await repo.createEquipment(makeInput({ type_code: 'coffee_machine', name: 'Z machine' }));
    const deleted = await repo.createEquipment(makeInput({ type_code: 'coffee_machine', name: 'A deleted' }));
    await repo.tombstoneEquipment(deleted.id);

    const list = await repo.listActiveEquipment();
    expect(list.map((item) => item.name)).toEqual(['Z machine', 'A grinder', 'B grinder']);
    expect(list.every((item) => item.deleted_at === null)).toBe(true);
  });

  it('listDeletedEquipment: только tombstone; порядок deleted_at DESC (RB-EQ2)', async () => {
    const { repo, now } = await createTestRepo();
    await repo.createEquipment(makeInput({ name: 'Активная' }));
    const first = await repo.createEquipment(makeInput({ name: 'Первая удалённая' }));
    await repo.tombstoneEquipment(first.id);
    now.iso = LATER_ISO;
    const second = await repo.createEquipment(makeInput({ name: 'Вторая удалённая' }));
    await repo.tombstoneEquipment(second.id);

    const list = await repo.listDeletedEquipment();
    expect(list.map((item) => item.name)).toEqual(['Вторая удалённая', 'Первая удалённая']);
    expect(list.every((item) => item.deleted_at !== null)).toBe(true);
  });

  it('listDeletedEquipment: tombstone нет → []', async () => {
    const { repo } = await createTestRepo();
    await repo.createEquipment(makeInput());
    expect(await repo.listDeletedEquipment()).toEqual([]);
  });
});

describe('EquipmentRepository.listByBrewSession (RB-EQ3)', () => {
  it('порядок по id связи ASC (не порядок вставки); tombstone-equipment видно', async () => {
    const { db, repo } = await createTestRepo();
    const eq1 = await repo.createEquipment(makeInput({ name: 'Машина' }));
    const eq2 = await repo.createEquipment(makeInput({ name: 'Гриндер', type_code: 'grinder' }));
    await seedBrewSession(db, BREW_SESSION_ID);
    // Порядок вставки: bse-002 ПЕРВЫМ, затем bse-001 — вывод обязан быть
    // отсортирован по id ASC (bse-001 < bse-002), а не по времени вставки.
    await seedLink(db, 'bse-002', BREW_SESSION_ID, eq2.id, null);
    await seedLink(db, 'bse-001', BREW_SESSION_ID, eq1.id, '{"steam_wand":true}');
    await repo.tombstoneEquipment(eq2.id);

    const links = await repo.listByBrewSession(BREW_SESSION_ID);
    expect(links.map((link) => link.equipment_id)).toEqual([eq1.id, eq2.id]);
    expect(links[0]?.name).toBe('Машина');
    expect(links[0]?.deleted_at).toBeNull();
    expect(links[1]?.deleted_at).not.toBeNull(); // EQ-9: tombstone видим
  });

  it('неизвестная сессия → пустой массив', async () => {
    const { repo } = await createTestRepo();
    expect(await repo.listByBrewSession('018f3b2e-7c4a-7abc-8cde-f012345678ff')).toEqual([]);
  });
});

describe('parseEquipmentSettings (гидратация JSON-колонки)', () => {
  it('null → null; корректный объект → map', () => {
    expect(parseEquipmentSettings(null, 'id')).toBeNull();
    expect(parseEquipmentSettings('{"steam_wand":true}', 'id')).toEqual({ steam_wand: true });
    expect(parseEquipmentSettings('{}', 'id')).toEqual({});
  });

  it('повреждённый JSON и не-объект → EQUIPMENT_SETTINGS_CORRUPT', () => {
    expect(() => parseEquipmentSettings('{нет JSON', 'id')).toThrow(EquipmentRepositoryError);
    try {
      parseEquipmentSettings('[]', 'id');
    } catch (error) {
      expect((error as EquipmentRepositoryError).code).toBe('EQUIPMENT_SETTINGS_CORRUPT');
    }
    try {
      parseEquipmentSettings('42', 'id');
    } catch (error) {
      expect((error as EquipmentRepositoryError).code).toBe('EQUIPMENT_SETTINGS_CORRUPT');
    }
  });
});

describe('Триггер миграции 005: физическое удаление equipment запрещено (О-1/EQ-10)', () => {
  it('DELETE через repository-путь недоступен; raw SQL отклоняется триггером', async () => {
    const { db, repo } = await createTestRepo();
    const created = await repo.createEquipment(makeInput());
    await expect(
      db.run('DELETE FROM equipment WHERE id = ?', [created.id]),
    ).rejects.toThrow(/физическое удаление equipment запрещено/);
  });
});