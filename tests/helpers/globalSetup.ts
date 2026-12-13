// Vitest wants a file with a default export. The setup itself comes from the family's
// shared test helper, which picks the database from DATABASE_ADAPTER and DATABASE_URI.
export { globalSetup as default } from '@xtr-dev/payload-tx/testing'
