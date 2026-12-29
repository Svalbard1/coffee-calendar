/**
 * Тесты device_id (RB-UI3, план §3.5).
 *
 * device_id — стабильный идентификатор устройства для полей
 * inventory_movement.device_id (B-11: UUIDv7, создаётся один раз и
 * хранится в expo-secure-store). Проверяются: генерация UUIDv7 и запись
 * в собственную ячейку при первом вызове, повторное чтение без
 * повторной генерации, чтение существующего значения, восстановление
 * при повреждённом значении, общий pending-слот для параллельных
 * вызовов и неизменяемость ячейки ключа БД.
 *
 * Реальная SecureStore не используется: FakeSecureStore из test-utils
 * (тот же подход, что и в database-layer.test.ts / key-provider
 * тестах); реальный SecureStore проверяется native-циклом.
 */
import {
  DEVICE_ID_STORE_ITEM,
  createDeviceIdSource,
} from '../src/state/device-identity';
import { DATABASE_KEY_STORE_ITEM } from '../src/db/key-provider';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// B-11: device_id — UUID любой версии; для «существующего значения»
// теста подходит фиксированный UUIDv4.
const EXISTING_UUID = '550e8400-e29b-41d4-a716-446655440000';

describe('device-identity (RB-UI3)', () => {
  it('первый вызов: генерирует UUIDv7 и пишет в ячейку coffee-calendar-device-id', async () => {
    const secureStore = new FakeSecureStore();
    const source = createDeviceIdSource(secureStore, new FakeCsprng());

    const id = await source.getDeviceId();

    expect(UUID_V7_RE.test(id)).toBe(true);
    expect(DEVICE_ID_STORE_ITEM).toBe('coffee-calendar-device-id');
    expect(secureStore.has(DEVICE_ID_STORE_ITEM)).toBe(true);
    expect(secureStore.raw(DEVICE_ID_STORE_ITEM)).toBe(id);
  });

  it('ячейка ключа БД не читается и не перезаписывается', async () => {
    const secureStore = new FakeSecureStore();
    // «Как если бы» ключ БД уже лежал в хранилище (реальная ячейка
    // DATABASE_KEY_STORE_ITEM — device-identity её не трогает).
    await secureStore.setItemAsync(DATABASE_KEY_STORE_ITEM, 'existing-db-key-material');
    const source = createDeviceIdSource(secureStore, new FakeCsprng());

    await source.getDeviceId();

    expect(secureStore.raw(DATABASE_KEY_STORE_ITEM)).toBe('existing-db-key-material');
    // Ровно две ячейки: ключ БД + device-id; третья не создавалась.
    expect(secureStore.size).toBe(2);
  });

  it('повторные чтения: тот же UUID, повторной генерации нет', async () => {
    const random = new FakeCsprng();
    const secureStore = new FakeSecureStore();
    const source = createDeviceIdSource(secureStore, random);

    const first = await source.getDeviceId();
    const second = await source.getDeviceId();
    const third = await source.getDeviceId();

    expect(second).toBe(first);
    expect(third).toBe(first);
    // generateUuidV7 запрашивает 16 байт ровно один раз за все чтения.
    expect(random.requestedLengths.filter((length) => length === 16)).toHaveLength(1);
  });

  it('существующий UUID в ячейке: возвращается без генерации', async () => {
    const secureStore = new FakeSecureStore();
    await secureStore.setItemAsync(DEVICE_ID_STORE_ITEM, EXISTING_UUID);
    const random = new FakeCsprng();
    const source = createDeviceIdSource(secureStore, random);

    expect(await source.getDeviceId()).toBe(EXISTING_UUID);
    expect(random.requestedLengths).toHaveLength(0);
    expect(secureStore.raw(DEVICE_ID_STORE_ITEM)).toBe(EXISTING_UUID);
  });

  it('повреждённое значение: генерирует новый UUIDv7 и перезаписывает ячейку', async () => {
    const secureStore = new FakeSecureStore();
    await secureStore.setItemAsync(DEVICE_ID_STORE_ITEM, 'not-a-uuid');
    const source = createDeviceIdSource(secureStore, new FakeCsprng());

    const id = await source.getDeviceId();

    expect(UUID_V7_RE.test(id)).toBe(true);
    expect(secureStore.raw(DEVICE_ID_STORE_ITEM)).toBe(id);
  });

  it('параллельные вызовы: одна генерация, одно и то же значение', async () => {
    const random = new FakeCsprng();
    const secureStore = new FakeSecureStore();
    const source = createDeviceIdSource(secureStore, random);

    const [first, second, third] = await Promise.all([
      source.getDeviceId(),
      source.getDeviceId(),
      source.getDeviceId(),
    ]);

    expect(first).toBe(second);
    expect(second).toBe(third);
    expect(random.requestedLengths.filter((length) => length === 16)).toHaveLength(1);
    expect(secureStore.raw(DEVICE_ID_STORE_ITEM)).toBe(first);
  });
});