/**
 * Тесты стора «Данные» (RB-UI5, Q1–Q5 = все (a)): полный цикл копии и
 * экспорта через фейковый файловый гейтвей (реальная ФС не трогается),
 * двухшаговое восстановление (превью + подтверждение, Q5=(a)), LO-6
 * (при ошибке активная БД нетронута), очистка временных файлов после
 * передачи и при ошибке, busy-блокировка действий, безопасные сообщения
 * об ошибках (прецедент describeBrewSessionError).
 *
 * БД — реальный SQLite (node:sqlite, подход проекта — НЕ проверка
 * native SQLCipher); фабрика createDataStore получает собственное
 * соединение и фейковый гейтвей.
 */
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { APP_VERSION } from '../src/backup/app-version';
import { BackupError, RestoreError } from '../src/backup/errors';
import { buildManifest, manifestToJson } from '../src/backup/backup-manifest';
import { serializeCsv } from '../src/backup/csv-serializer';
import { sha256Hex } from '../src/backup/sha256';
import { buildFullBackup } from '../src/backup/full-backup';
import { RESTORE_ENTITIES } from '../src/backup/restore-types';
import { readZipArchive } from '../src/backup/zip-reader';
import { ExportError } from '../src/export/errors';
import { EXPORT_ENTITIES } from '../src/export/entity-export';
import { DataFilesError } from '../src/files/errors';
import { buildExportZip } from '../src/files/export-zip';
import type { DataFileGateway, PickedArchiveFile, ShareFileOptions } from '../src/files/types';
import { createDataStore, describeDataError } from '../src/state/data-store';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-26T10:00:00.000Z';
const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();
const GENERIC_ERROR_MESSAGE = 'Непредвиденная ошибка; повторите попытку.';

/** Ожидаемый порядок имён артефактов экспорта (каталог RB-UE1). */
const EXPECTED_EXPORT_NAMES = EXPORT_ENTITIES.flatMap((entity) => [
  `${entity.entityName}.csv`,
  `${entity.entityName}.json`,
]);

/** Фейковый файловый гейтвей: реальная ФС не трогается. */
class FakeDataFileGateway implements DataFileGateway {
  readonly written: { readonly fileName: string; readonly bytes: Uint8Array }[] = [];
  readonly deleted: string[] = [];
  readonly shared: { readonly uri: string; readonly options: ShareFileOptions }[] = [];
  readCalls = 0;
  picked: PickedArchiveFile | null = null;
  fileBytes: Uint8Array = new Uint8Array();
  writeError: DataFilesError | null = null;
  readError: Error | null = null;
  shareError: DataFilesError | null = null;
  deleteError: Error | null = null;
  pickError: Error | null = null;

  async writeTemporaryFile(fileName: string, bytes: Uint8Array): Promise<string> {
    if (this.writeError !== null) {
      throw this.writeError;
    }
    const uri = `fake-cache://file-${this.written.length}`;
    this.written.push({ fileName, bytes });
    return uri;
  }

  async readFileBytes(uri: string): Promise<Uint8Array> {
    this.readCalls += 1;
    if (this.readError !== null) {
      throw this.readError;
    }
    return this.fileBytes;
  }

  async shareFile(uri: string, options: ShareFileOptions): Promise<void> {
    if (this.shareError !== null) {
      throw this.shareError;
    }
    this.shared.push({ uri, options });
  }

  async deleteFile(uri: string): Promise<void> {
    if (this.deleteError !== null) {
      throw this.deleteError;
    }
    this.deleted.push(uri);
  }

  async pickArchiveFile(): Promise<PickedArchiveFile | null> {
    if (this.pickError !== null) {
      throw this.pickError;
    }
    return this.picked;
  }
}

async function createTestDb(name: string): Promise<CoffeeCalendarDatabase> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: name,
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

/** Сид: две recipes (rec-001 ACTIVE, rec-002 ARCHIVED tombstone) + ингредиент. */
async function seedTestData(db: CoffeeCalendarDatabase): Promise<void> {
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version, deleted_at) VALUES (?,?,?,?,?,?,?,?,?)',
    [
      'rec-002', 'Brazil "Santos"', 'FRENCH_PRESS', 15, 'ARCHIVED',
      '2026-12-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z', 2,
      '2026-12-20T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version, deleted_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ['rec-001', 'Ethiopia Yirgacheffe', 'V60', 18, 'ACTIVE', '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z', 1, null],
  );
  await db.run(
    'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, label,'
      + ' share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['rec-001', 1, 'COFFEE', null, 10000, null, null],
  );
}

async function recipeIds(db: CoffeeCalendarDatabase): Promise<string[]> {
  const rows = await db.getAll<{ id: string }>('SELECT id FROM recipe ORDER BY id');
  return rows.map((row) => row.id);
}

/** Архив с валидным манифестом v7 и повреждённым recipe.csv (LO-6 кейс). */
function brokenRestoreArchive(): Uint8Array {
  // Полный архив: все 15 CSV присутствуют; recipe.csv намеренно с
  // заголовком вне каталога формата RB-BK1, остальные — header-only.
  // Checksums (RB-CSM1) считаются по фактическим байтам, поэтому
  // верификация проходит, а отказ наступает на уровне CSV.
  const entries = RESTORE_ENTITIES.map((spec) => ({
    name: spec.csvFile,
    content: spec.csvFile === 'recipe.csv'
      ? 'id,name\nrec-001,Ethiopia\n'
      : serializeCsv(spec.columns.map((column) => column.name), []),
  }));
  const checksums: Record<string, string> = {};
  for (const entry of entries) {
    checksums[entry.name] = sha256Hex(TEXT_ENCODER.encode(entry.content));
  }
  const manifest = buildManifest({
    appVersion: APP_VERSION,
    createdAt: NOW_ISO,
    checksums,
  });
  return buildExportZip([
    { name: 'manifest.json', content: manifestToJson(manifest) },
    ...entries.map((entry) => ({ name: entry.name, content: entry.content })),
  ]);
}

describe('createDataStore — резервная копия (Q1=(a))', () => {
  test('полный цикл: запись, передача, очистка, итог на экране', async () => {
    const db = await createTestDb('data-backup-ok.db');
    await seedTestData(db);
    const files = new FakeDataFileGateway();
    const store = createDataStore(db, files);

    await store.getState().createBackup();

    const state = store.getState();
    expect(state.error).toBeNull();
    expect(state.busyOperation).toBeNull();
    expect(files.written.length).toBe(1);
    expect(files.written[0]?.fileName).toMatch(/^coffee-calendar-backup-\d{8}T\d{6}Z\.zip$/);
    // Архив — валидный формат Full Backup (manifest + 10 CSV).
    const archive = readZipArchive(files.written[0]?.bytes ?? new Uint8Array());
    expect(archive[0]?.name).toBe('manifest.json');
    expect(archive.length).toBe(1 + RESTORE_ENTITIES.length);
    // Передача через системное меню, затем удаление временного файла.
    expect(files.shared.length).toBe(1);
    expect(files.shared[0]?.options.mimeType).toBe('application/zip');
    expect(files.shared[0]?.uri).toBe(files.written[0] ? 'fake-cache://file-0' : '');
    expect(files.deleted).toContain('fake-cache://file-0');
    expect(state.backupResult).not.toBeNull();
    expect(state.backupResult?.fileName).toBe(files.written[0]?.fileName);
    expect(Number.isNaN(new Date(state.backupResult?.createdAt ?? '').getTime())).toBe(false);
  });

  test('ошибка передачи: временный файл всё равно удаляется', async () => {
    const db = await createTestDb('data-backup-share-fail.db');
    const files = new FakeDataFileGateway();
    files.shareError = new DataFilesError('FILES_SHARE_ERROR', 'Передача файла не удалась.');
    const store = createDataStore(db, files);

    await store.getState().createBackup();

    const state = store.getState();
    expect(state.error).toBe('FILES_SHARE_ERROR: Передача файла не удалась.');
    expect(state.backupResult).toBeNull();
    expect(state.busyOperation).toBeNull();
    expect(files.deleted).toContain('fake-cache://file-0');
  });

  test('ошибка записи: передача не выполняется, очистка не нужна', async () => {
    const db = await createTestDb('data-backup-write-fail.db');
    const files = new FakeDataFileGateway();
    files.writeError = new DataFilesError('FILES_WRITE_ERROR', 'Запись временного файла не удалась.');
    const store = createDataStore(db, files);

    await store.getState().createBackup();

    const state = store.getState();
    expect(state.error).toBe('FILES_WRITE_ERROR: Запись временного файла не удалась.');
    expect(files.shared.length).toBe(0);
    expect(files.deleted.length).toBe(0);
    expect(state.backupResult).toBeNull();
  });

  test('ошибка очистки не портит успешную операцию (best-effort)', async () => {
    const db = await createTestDb('data-backup-delete-fail.db');
    const files = new FakeDataFileGateway();
    files.deleteError = new Error('cleanup failed');
    const store = createDataStore(db, files);

    await store.getState().createBackup();

    const state = store.getState();
    expect(state.error).toBeNull();
    expect(state.backupResult).not.toBeNull();
    expect(files.shared.length).toBe(1);
  });

  test('busy-блокировка: второе нажатие во время операции — no-op', async () => {
    const db = await createTestDb('data-backup-busy.db');
    const files = new FakeDataFileGateway();
    const store = createDataStore(db, files);

    const first = store.getState().createBackup();
    const second = store.getState().createBackup();
    await Promise.all([first, second]);

    expect(files.written.length).toBe(1);
    expect(store.getState().busyOperation).toBeNull();
  });
});

describe('createDataStore — восстановление (Q2/Q5=(a))', () => {
  test('двухшаговое подтверждение: превью, затем полная замена данных', async () => {
    const db = await createTestDb('data-restore-ok.db');
    await seedTestData(db);
    const archive = await buildFullBackup(db, { nowIso: () => NOW_ISO });
    const files = new FakeDataFileGateway();
    files.picked = { uri: 'picked://backup.zip', fileName: 'backup.zip' };
    files.fileBytes = archive.zipBytes;
    const store = createDataStore(db, files);

    // Шаг 1: выбор файла — только превью, данные не меняются.
    await store.getState().pickRestoreFile();
    const previewState = store.getState();
    expect(previewState.error).toBeNull();
    expect(previewState.restorePreview).not.toBeNull();
    expect(previewState.restorePreview?.fileName).toBe('backup.zip');
    expect(previewState.restorePreview?.manifest.created_at).toBe(NOW_ISO);
    expect(previewState.restorePreview?.entityFileCount).toBe(RESTORE_ENTITIES.length);
    expect(previewState.restoreResult).toBeNull();
    expect(await recipeIds(db)).toEqual(['rec-001', 'rec-002']);

    // Между шагами в БД появляются новые данные — они будут заменены.
    await db.run(
      'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
        + ' created_at, updated_at, version) VALUES (?,?,?,?,?,?,?,?)',
      ['rec-003', 'Extra', 'V60', 16, 'ACTIVE', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z', 1],
    );

    // Шаг 2: подтверждение — полная замена (LO-6).
    await store.getState().confirmRestore();
    const restoreState = store.getState();
    expect(restoreState.error).toBeNull();
    expect(restoreState.restorePreview).toBeNull();
    expect(restoreState.restoreResult).not.toBeNull();
    expect(restoreState.restoreResult?.manifest.created_at).toBe(NOW_ISO);
    expect(restoreState.restoreResult?.restoredCounts.recipe).toBe(2);
    expect(restoreState.restoreResult?.restoredCounts.recipe_ingredient).toBe(1);
    expect(await recipeIds(db)).toEqual(['rec-001', 'rec-002']);
  });

  test('отмена пикера: состояние не меняется', async () => {
    const db = await createTestDb('data-restore-cancel.db');
    const files = new FakeDataFileGateway();
    files.picked = null;
    const store = createDataStore(db, files);

    await store.getState().pickRestoreFile();

    expect(store.getState().restorePreview).toBeNull();
    expect(store.getState().error).toBeNull();
    // Подтверждение без превью — no-op.
    await store.getState().confirmRestore();
    expect(store.getState().restoreResult).toBeNull();
    expect(store.getState().error).toBeNull();
  });

  test('отмена превью: возвращаемся к выбору файла', async () => {
    const db = await createTestDb('data-restore-cancel2.db');
    const archive = await buildFullBackup(db);
    const files = new FakeDataFileGateway();
    files.picked = { uri: 'picked://backup.zip', fileName: 'backup.zip' };
    files.fileBytes = archive.zipBytes;
    const store = createDataStore(db, files);

    await store.getState().pickRestoreFile();
    store.getState().cancelRestore();

    expect(store.getState().restorePreview).toBeNull();
    // После отмены подтверждение невозможно (pending очищен).
    await store.getState().confirmRestore();
    expect(store.getState().restoreResult).toBeNull();
  });

  test('fallback проверки расширения: не .zip — ошибка, файл не читается', async () => {
    const db = await createTestDb('data-restore-ext.db');
    const files = new FakeDataFileGateway();
    files.picked = { uri: 'picked://backup.txt', fileName: 'backup.txt' };
    const store = createDataStore(db, files);

    await store.getState().pickRestoreFile();

    expect(store.getState().error).toBe('FILES_PICK_ERROR: Выберите файл резервной копии с расширением .zip.');
    expect(store.getState().restorePreview).toBeNull();
    expect(files.readCalls).toBe(0);
  });

  test('мусор вместо архива: RESTORE_ARCHIVE_ERROR, превью не создаётся', async () => {
    const db = await createTestDb('data-restore-garbage.db');
    const files = new FakeDataFileGateway();
    files.picked = { uri: 'picked://garbage.zip', fileName: 'garbage.zip' };
    files.fileBytes = Uint8Array.from([1, 2, 3]);
    const store = createDataStore(db, files);

    await store.getState().pickRestoreFile();

    expect(store.getState().error).toMatch(/^RESTORE_ARCHIVE_ERROR: /);
    expect(store.getState().restorePreview).toBeNull();
  });

  test('архив без manifest.json: RESTORE_ARCHIVE_ERROR', async () => {
    const db = await createTestDb('data-restore-nomanifest.db');
    const files = new FakeDataFileGateway();
    files.picked = { uri: 'picked://no-manifest.zip', fileName: 'no-manifest.zip' };
    files.fileBytes = buildExportZip([{ name: 'only.csv', content: 'a,b\n1,2\n' }]);
    const store = createDataStore(db, files);

    await store.getState().pickRestoreFile();

    expect(store.getState().error).toBe('RESTORE_ARCHIVE_ERROR: Архив не содержит manifest.json.');
    expect(store.getState().restorePreview).toBeNull();
  });

  test('битый манифест: RESTORE_MANIFEST_ERROR на шаге превью', async () => {
    const db = await createTestDb('data-restore-badmanifest.db');
    const files = new FakeDataFileGateway();
    files.picked = { uri: 'picked://bad-manifest.zip', fileName: 'bad-manifest.zip' };
    files.fileBytes = buildExportZip([
      { name: 'manifest.json', content: '{"не":"валидный"}' },
    ]);
    const store = createDataStore(db, files);

    await store.getState().pickRestoreFile();

    expect(store.getState().error).toMatch(/^RESTORE_MANIFEST_ERROR: /);
    expect(store.getState().restorePreview).toBeNull();
  });

  test('LO-6: ошибка применения не трогает активную БД, превью сохраняется', async () => {
    const db = await createTestDb('data-restore-lo6.db');
    await seedTestData(db);
    const files = new FakeDataFileGateway();
    // Валидный манифест проходит превью, но CSV повреждён — применение
    // падает до COMMIT (фаза 2 валидации), активная БД нетронута.
    files.picked = { uri: 'picked://broken.zip', fileName: 'broken.zip' };
    files.fileBytes = brokenRestoreArchive();
    const store = createDataStore(db, files);

    await store.getState().pickRestoreFile();
    expect(store.getState().restorePreview).not.toBeNull();

    await store.getState().confirmRestore();

    const state = store.getState();
    expect(state.error).toMatch(/^RESTORE_CSV_ERROR: /);
    expect(state.restoreResult).toBeNull();
    expect(state.restorePreview).not.toBeNull();
    expect(state.busyOperation).toBeNull();
    expect(await recipeIds(db)).toEqual(['rec-001', 'rec-002']);
  });

  test('busy-блокировка: выбор файла во время операции — no-op', async () => {
    const db = await createTestDb('data-restore-busy.db');
    const archive = await buildFullBackup(db);
    const files = new FakeDataFileGateway();
    files.picked = { uri: 'picked://backup.zip', fileName: 'backup.zip' };
    files.fileBytes = archive.zipBytes;
    const store = createDataStore(db, files);

    const first = store.getState().pickRestoreFile();
    const second = store.getState().pickRestoreFile();
    await Promise.all([first, second]);

    expect(files.readCalls).toBe(1);
    expect(store.getState().restorePreview).not.toBeNull();
    expect(store.getState().busyOperation).toBeNull();
  });
});

describe('createDataStore — экспорт (Q3=(a))', () => {
  test('полный цикл: 30 артефактов в одном контейнере, порядок каталога', async () => {
    const db = await createTestDb('data-export-ok.db');
    await seedTestData(db);
    const files = new FakeDataFileGateway();
    const store = createDataStore(db, files);

    await store.getState().runExport();

    const state = store.getState();
    expect(state.error).toBeNull();
    expect(files.written.length).toBe(1);
    expect(files.written[0]?.fileName).toMatch(/^coffee-calendar-export-\d+\.zip$/);
    expect(files.shared.length).toBe(1);
    expect(files.shared[0]?.options.mimeType).toBe('application/zip');
    expect(files.shared[0]?.options.dialogTitle).toBe('Передать экспорт данных');
    expect(files.deleted).toContain('fake-cache://file-0');

    // Контейнер: 20 записей в порядке каталога (CSV+JSON на сущность),
    // без manifest.json (LO-7: контейнер — не формат Full Backup).
    const container = readZipArchive(files.written[0]?.bytes ?? new Uint8Array());
    expect(container.map((entry) => entry.name)).toEqual(EXPECTED_EXPORT_NAMES);
    expect(container.some((entry) => entry.name === 'manifest.json')).toBe(false);
    const recipeCsv = container.find((entry) => entry.name === 'recipe.csv');
    expect(TEXT_DECODER.decode(recipeCsv?.data ?? new Uint8Array())).toContain('rec-001');

    expect(state.exportResult).not.toBeNull();
    expect(state.exportResult?.fileName).toBe(files.written[0]?.fileName);
    expect(state.exportResult?.entitySummaries.map((summary) => summary.entityName)).toEqual(
      EXPORT_ENTITIES.map((entity) => entity.entityName),
    );
    const recipeSummary = state.exportResult?.entitySummaries.find(
      (summary) => summary.entityName === 'recipe',
    );
    // Tombstone-фильтр Q3-A: rec-002 (deleted_at) исключён из rowCount.
    expect(recipeSummary?.rowCount).toBe(1);
  });

  test('ошибка передачи: контейнер всё равно удаляется', async () => {
    const db = await createTestDb('data-export-share-fail.db');
    const files = new FakeDataFileGateway();
    files.shareError = new DataFilesError('FILES_SHARE_ERROR', 'Передача файла не удалась.');
    const store = createDataStore(db, files);

    await store.getState().runExport();

    expect(store.getState().error).toBe('FILES_SHARE_ERROR: Передача файла не удалась.');
    expect(store.getState().exportResult).toBeNull();
    expect(files.deleted).toContain('fake-cache://file-0');
  });

  test('ошибка записи: передача не выполняется', async () => {
    const db = await createTestDb('data-export-write-fail.db');
    const files = new FakeDataFileGateway();
    files.writeError = new DataFilesError('FILES_WRITE_ERROR', 'Запись временного файла не удалась.');
    const store = createDataStore(db, files);

    await store.getState().runExport();

    expect(store.getState().error).toBe('FILES_WRITE_ERROR: Запись временного файла не удалась.');
    expect(files.shared.length).toBe(0);
    expect(store.getState().exportResult).toBeNull();
  });
});

describe('describeDataError', () => {
  test('типизированные ошибки: «КОД: сообщение»', () => {
    expect(describeDataError(new BackupError('BACKUP_INVALID_ROW', 'повреждённая строка'))).toBe(
      'BACKUP_INVALID_ROW: повреждённая строка',
    );
    expect(describeDataError(new RestoreError('RESTORE_APPLY_ERROR', 'пост-проверка'))).toBe(
      'RESTORE_APPLY_ERROR: пост-проверка',
    );
    expect(describeDataError(new ExportError('EXPORT_SERIALIZATION_ERROR', 'сериализация'))).toBe(
      'EXPORT_SERIALIZATION_ERROR: сериализация',
    );
    expect(describeDataError(new DataFilesError('FILES_SHARE_ERROR', 'меню недоступно'))).toBe(
      'FILES_SHARE_ERROR: меню недоступно',
    );
  });

  test('неизвестные ошибки: обобщённое сообщение без утечки деталей', () => {
    expect(describeDataError(new Error('secret path /data/db.sqlite'))).toBe(GENERIC_ERROR_MESSAGE);
    expect(describeDataError('строка')).toBe(GENERIC_ERROR_MESSAGE);
    expect(describeDataError(null)).toBe(GENERIC_ERROR_MESSAGE);
    expect(describeDataError(undefined)).toBe(GENERIC_ERROR_MESSAGE);
  });
});