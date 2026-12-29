/**
 * Экран состояния (Stage 4.1 §6.7, перенесён из App.tsx в RB-UI1).
 *
 * Диагностика Database Layer на устройстве: состояние инициализации,
 * guard SQLCipher (`PRAGMA cipher_version`), user_version, создание ключа,
 * безопасная диагностика ошибки (codeOf, без секретов, §8).
 * Состояние берёт из db-store (инициализация запускается в root layout);
 * кнопка «Повторить» повторяет инициализацию после ошибки.
 */
import { StyleSheet, Text, View } from 'react-native';

import { useDbStore } from '../state/app-stores';
import { Button, ErrorBanner, Screen } from '../ui/primitives';
import { colors, spacing, typography } from '../ui/theme';

function StatusRow({ label, value, isError = false }: { label: string; value: string; isError?: boolean }) {
  return (
    <View style={styles.row}>
      <Text style={typography.label}>{label}</Text>
      <Text style={[typography.body, isError ? styles.error : null]}>{value}</Text>
    </View>
  );
}

export default function StatusScreen() {
  const status = useDbStore((state) => state.status);
  const initializing = useDbStore((state) => state.initializing);
  const initialize = useDbStore((state) => state.initialize);

  const cipherLine =
    status === null
      ? 'не проверялся'
      : status.sqlCipherVersion !== null
        ? `доступен (версия ${status.sqlCipherVersion})`
        : 'НЕдоступен — работа с БД запрещена (fail-closed)';

  return (
    <Screen>
      <Text style={typography.title}>Coffee Calendar — состояние</Text>

      <StatusRow label="Приложение" value="запущено" />
      <StatusRow label="Инициализация" value={status === null ? '...' : status.state} />
      <StatusRow
        label="SQLCipher"
        value={cipherLine}
        isError={status !== null && status.sqlCipherVersion === null}
      />
      <StatusRow
        label="Соединение с БД"
        value={status === null ? '...' : status.state === 'open' ? 'активно' : 'не активно'}
      />
      <StatusRow label="Версия схемы (user_version)" value={String(status?.userVersion ?? '—')} />
      <StatusRow
        label="Ключ БД создан при этом запуске"
        value={status === null ? '—' : status.keyCreatedOnInitialize ? 'да' : 'нет'}
      />

      {status?.lastError != null && (
        <ErrorBanner message={`${status.lastError.code}: ${status.lastError.message}`} />
      )}

      <Button
        label={initializing ? 'Инициализация...' : 'Повторить инициализацию'}
        disabled={initializing}
        onPress={() => void initialize()}
        style={styles.button}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  row: { marginBottom: spacing.sm },
  error: { color: colors.danger },
  button: { marginTop: spacing.lg },
});