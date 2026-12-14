import type { PayloadRequest } from 'payload'

/**
 * The texts the plugin puts in errors a user can see. Each takes the request, so a host
 * can return a translation for `req.i18n.language`, and the values named in the default.
 */
export interface PermissionMessages {
  /** A request without a logged-in user tried to create an account with roles or capabilities. */
  anonymousGrant: (args: { req?: PayloadRequest }) => string
  /** A write tried to give a capability the writer does not hold. */
  cannotGrant: (args: { capabilities: string[]; req?: PayloadRequest }) => string
  /** A write tried to change the capabilities of a role whose capabilities come from code. */
  codeOwnedRole: (args: { key: string; req?: PayloadRequest }) => string
  /**
   * An update would leave a document in no scope at all, and the writer does not hold
   * the capability everywhere.
   */
  emptiedScope: (args: { capability: string; req?: PayloadRequest }) => string
  /** A write set `deletedAt` (the trash) to something that is neither a date nor null. */
  invalidDeletedAt: (args: { req?: PayloadRequest }) => string
  /** The scope of a grant is not one document of a collection that grants can be scoped to. */
  invalidScope: (args: { req?: PayloadRequest }) => string
  /** A request tried to lock a document for editing that its user may not update. */
  lockWithoutUpdate: (args: { req?: PayloadRequest }) => string
  /**
   * On create: the writer holds the capability in none of the scopes the document is
   * in. On update: the write adds a scope where the writer does not hold it.
   */
  outsideScope: (args: { capability: string; req?: PayloadRequest }) => string
  /** A write tried to take the wildcard away from a protected role. */
  protectedRole: (args: { key: string; req?: PayloadRequest }) => string
  /** A write tried to delete a system role. */
  systemRoleDelete: (args: { key: string; req?: PayloadRequest }) => string
  /** A write tried to change the key of a system role. */
  systemRoleKey: (args: { key: string; req?: PayloadRequest }) => string
  /** A write tried to store a capability that the code does not define. */
  unknownCapability: (args: { capabilities: string[]; req?: PayloadRequest }) => string
  /** A write named a role by something that is not the id of a role. */
  unknownRole: (args: { ids: string[]; req?: PayloadRequest }) => string
}

/**
 * A list of capabilities or ids as it appears in a message: each value in double quotes,
 * so that the full stop of the sentence is not read as part of the last value.
 *
 * In every message a value follows the first colon of the sentence. The admin panel
 * shows a refusal as what is before the first colon and a list of what is after it,
 * split at the commas. A capability has a colon of its own (`posts:create`), so one in
 * the middle of a sentence would be cut in two there.
 */
const quoted = (values: string[]): string => values.map((value) => `"${value}"`).join(', ')

export const defaultMessages: PermissionMessages = {
  anonymousGrant: () => 'Roles and capabilities cannot be set without being logged in.',
  cannotGrant: ({ capabilities }) =>
    `You cannot grant what you do not hold yourself: ${quoted(capabilities)}.`,
  codeOwnedRole: ({ key }) =>
    `The capabilities of the role "${key}" are set in code and cannot be changed.`,
  emptiedScope: ({ capability }) =>
    `Taking this document out of every scope needs this capability everywhere: "${capability}".`,
  invalidDeletedAt: () => 'deletedAt must be a date and time in ISO 8601 form, or null to take the document out of the trash.',
  invalidScope: () => 'The scope of a grant must be one document of a collection that grants can be limited to.',
  lockWithoutUpdate: () => 'You can only lock a document that you are allowed to update.',
  outsideScope: ({ capability }) =>
    `You can only put this document in a scope where you hold this capability: "${capability}".`,
  protectedRole: ({ key }) => `The role "${key}" must keep the capability "*".`,
  systemRoleDelete: ({ key }) => `The role "${key}" is a system role and cannot be deleted.`,
  systemRoleKey: ({ key }) => `The key of the system role "${key}" cannot be changed.`,
  unknownCapability: ({ capabilities }) =>
    `The code does not define these capabilities: ${quoted(capabilities)}.`,
  unknownRole: ({ ids }) => `These are not ids of roles: ${quoted(ids)}.`,
}
