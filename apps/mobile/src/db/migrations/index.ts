/**
 * Реестр миграций Coffee Calendar (Stage 4.1).
 *
 * Порядок обязан быть непрерывным (1..N) — это проверяет MigrationRunner.
 * Новые миграции добавляются только с увеличенным version.
 */
import { infrastructureMetaMigration } from './001-infrastructure-meta';
import { recipesMigration } from './002-recipes';
import { brewSessionMigration } from './003-brew-session';
import { inventoryMigration } from './004-inventory';
import { equipmentMigration } from './005-equipment';
import { brewSessionEquipmentMigration } from './006-brew-session-equipment';
import { brewLogCoffeeConsumptionMigration } from './007-brew-log-coffee-consumption';
import { brewSessionCostMigration } from './008-brew-session-cost';
import { maintenanceMigration } from './009-maintenance';
import type { Migration } from './runner';

export const BUILT_IN_MIGRATIONS: readonly Migration[] = [infrastructureMetaMigration, recipesMigration, brewSessionMigration, inventoryMigration, equipmentMigration, brewSessionEquipmentMigration, brewLogCoffeeConsumptionMigration, brewSessionCostMigration, maintenanceMigration];

export { MigrationRunner } from './runner';
export type { Migration, MigrationResult } from './runner';