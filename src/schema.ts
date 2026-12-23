import type pg from 'pg'

/** Tables, columns, constraints, indexes and enums, without the bookkeeping of the migration tool. */
export async function describeSchema(db: pg.Pool) {
  const rows = async (sql: string) => (await db.query(sql)).rows as Record<string, unknown>[]
  const own = (column: string) => `${column} NOT IN ('_prisma_migrations', 'schema_migration')`
  return {
    columns:
      await rows(`SELECT table_name AS "table", column_name AS "column", udt_name AS type, datetime_precision AS precision,
      is_nullable = 'YES' AS nullable, column_default AS "default" FROM information_schema.columns
      WHERE table_schema = 'public' AND ${own('table_name')} ORDER BY table_name, ordinal_position`),
    constraints:
      await rows(`SELECT conrelid::regclass::text AS "table", conname AS name, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype IN ('p', 'u', 'c', 'f')
      AND ${own('conrelid::regclass::text')} ORDER BY 1, 2`),
    indexes: await rows(`SELECT tablename AS "table", indexname AS name, indexdef AS definition FROM pg_indexes
      WHERE schemaname = 'public' AND ${own('tablename')} ORDER BY 1, 2`),
    enums: await rows(`SELECT typname AS name, array_agg(enumlabel::text ORDER BY enumsortorder) AS labels
      FROM pg_enum JOIN pg_type ON pg_type.oid = enumtypid GROUP BY typname ORDER BY 1`),
  }
}
