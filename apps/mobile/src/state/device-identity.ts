/**
 * Идентификатор устройства (RB-UI3, план §3.5, примечание Lead в §7 брифа).
 *
 * device_id — обязательное поле каждого движения журнала Inventory
 * (B-11: UUID, версия не ограничена). UUIDv7 генерируется один раз
 * (CSPRNG из внедрённого источника; `Math.random` запрещён — см. uuid.ts)
 * и сохраняется в ячейку SecureStore `coffee-calendar-device-id`.
 *
 * ВАЖНО: это НЕ ячейка ключа базы данных
 * (`coffee-calendar.db-key.v1`, key-provider.ts) — ключ БД и его ячейка
 * вне объёма среза и не читаются/не меняются здесь.
 *
 * Повторные чтения возвращают один и тот же UUID; параллельные вызовы
 * разделяют один запрос генерации (in-flight promise). Если в ячейке
 * лежит не-UUID (повреждение), генерируется новый UUIDv7 и ячейка
 * перезаписывается.
 */
import { generateUuidV7, isUuidFormat, type RandomSource } from '../domain/recipe/uuid';
import type { SecureStoreLike } from '../db/key-provider';

/** Имя ячейки SecureStore для device_id (не ячейка ключа БД). */
export const DEVICE_ID_STORE_ITEM = 'coffee-calendar-device-id';

/** Источник device_id для стора Inventory. */
export interface DeviceIdSource {
  /** device_id (UUID): читается из хранилища или генерируется при первом вызове. */
  getDeviceId(): Promise<string>;
}

/**
 * Фабрика источника device_id: хранилище (SecureStoreLike — в тестах
 * FakeSecureStore) и источник случайных байтов (RandomSource — в тестах
 * FakeCsprng). Кэш в памяти + in-flight promise: генерация ровно одна
 * даже при параллельных вызовах.
 */
export function createDeviceIdSource(
  store: SecureStoreLike,
  randomSource: RandomSource,
): DeviceIdSource {
  let cached: string | null = null;
  let inflight: Promise<string> | null = null;

  return {
    getDeviceId(): Promise<string> {
      if (cached !== null) {
        return Promise.resolve(cached);
      }
      if (inflight !== null) {
        return inflight;
      }

      inflight = (async () => {
        const existing = await store.getItemAsync(DEVICE_ID_STORE_ITEM);
        if (existing !== null && isUuidFormat(existing)) {
          cached = existing;
          return existing;
        }
        const fresh = await generateUuidV7(randomSource);
        await store.setItemAsync(DEVICE_ID_STORE_ITEM, fresh);
        cached = fresh;
        return fresh;
      })();

      return inflight.finally(() => {
        inflight = null;
      });
    },
  };
}