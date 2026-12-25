/**
 * In-memory fake хранилища для тестов (эквивалент expo-secure-store).
 * Не является production-реализацией: данные не защищены Keystore/Keychain.
 */
import type { SecureStoreLike } from '../../src/db/key-provider';

export class FakeSecureStore implements SecureStoreLike {
  private readonly items = new Map<string, string>();

  async getItemAsync(key: string): Promise<string | null> {
    return this.items.get(key) ?? null;
  }

  async setItemAsync(key: string, value: string): Promise<void> {
    this.items.set(key, value);
  }

  async deleteItemAsync(key: string): Promise<void> {
    this.items.delete(key);
  }

  // --- Хелперы для проверок в тестах ---

  has(key: string): boolean {
    return this.items.has(key);
  }

  raw(key: string): string | undefined {
    return this.items.get(key);
  }

  get size(): number {
    return this.items.size;
  }
}