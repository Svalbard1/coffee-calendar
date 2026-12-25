/**
 * Минимальный стартовый экран (Stage 4.1 §6.7).
 *
 * Позволяет проверить на устройстве/эмуляторе:
 * - запуск приложения;
 * - инициализацию инфраструктуры Database Layer;
 * - состояние подключения к БД;
 * - наличие SQLCipher (результат guard'а `PRAGMA cipher_version`).
 *
 * UI намеренно минимален: без навигации, state management и UI-kit (§6.7).
 * Состояние отображается из снимка DatabaseLayerStatus; ошибки инициализации
 * показываются явным кодом и сообщением (без секретов).
 */
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, SafeAreaView, StyleSheet, Text, View } from 'react-native';

import type { CoffeeCalendarDatabase, DatabaseLayerStatus } from './src/db/database-layer';
import { createApplicationDatabase } from './src/db/runtime';

/** Единый экземпляр БД на жизненный цикл приложения (единое соединение, §6.4). */
let database: CoffeeCalendarDatabase | null = null;

function getDatabase(): CoffeeCalendarDatabase {
  if (database === null) {
    database = createApplicationDatabase();
  }
  return database;
}

export default function App() {
  const [status, setStatus] = useState<DatabaseLayerStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const initialize = useCallback(async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      const result = await getDatabase().initialize();
      setStatus(result);
    } catch {
      // initialize() пробрасывает ошибку; снимок статуса содержит
      // состояние 'failed', результат guard'а и код последней ошибки.
      setStatus(getDatabase().getStatus());
    } finally {
      setBusy(false);
    }
  }, [busy]);

  useEffect(() => {
    // Инициализация выполняется один раз при запуске экрана (§6.7).
    void initialize();
  }, []);

  const cipherLine =
    status === null
      ? 'не проверялся'
      : status.sqlCipherVersion !== null
        ? `доступен (версия ${status.sqlCipherVersion})`
        : 'НЕдоступен — работа с БД запрещена (fail-closed)';

  return (
    <SafeAreaView style={styles.container}>
      <Text style={styles.title}>Coffee Calendar — Stage 4.1 Foundation</Text>

      <View style={styles.row}>
        <Text style={styles.label}>Приложение:</Text>
        <Text style={styles.value}>запущено</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>Инициализация:</Text>
        <Text style={styles.value}>{status === null ? '...' : status.state}</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>SQLCipher:</Text>
        <Text style={[styles.value, status !== null && status.sqlCipherVersion === null && styles.error]}>
          {cipherLine}
        </Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>Соединение с БД:</Text>
        <Text style={styles.value}>{status === null ? '...' : status.state === 'open' ? 'активно' : 'не активно'}</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>Версия схемы (user_version):</Text>
        <Text style={styles.value}>{status?.userVersion ?? '—'}</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>Ключ БД создан при этом запуске:</Text>
        <Text style={styles.value}>{status === null ? '—' : status.keyCreatedOnInitialize ? 'да' : 'нет'}</Text>
      </View>

      {status?.lastError !== null && status?.lastError !== undefined && (
        <View style={styles.row}>
          <Text style={styles.label}>Ошибка:</Text>
          <Text style={[styles.value, styles.error]}>
            {status.lastError.code}: {status.lastError.message}
          </Text>
        </View>
      )}

      <Pressable
        style={[styles.button, busy && styles.buttonDisabled]}
        disabled={busy}
        onPress={() => void initialize()}
      >
        <Text style={styles.buttonText}>{busy ? 'Инициализация...' : 'Повторить инициализацию'}</Text>
      </Pressable>

      <StatusBar style="auto" />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#fff',
    padding: 16,
  },
  title: {
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 16,
  },
  row: {
    marginBottom: 8,
  },
  label: {
    fontSize: 13,
    color: '#555',
  },
  value: {
    fontSize: 14,
    color: '#111',
  },
  error: {
    color: '#b00020',
  },
  button: {
    marginTop: 16,
    padding: 12,
    backgroundColor: '#111',
    borderRadius: 8,
    alignItems: 'center',
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  buttonText: {
    color: '#fff',
    fontSize: 14,
  },
});