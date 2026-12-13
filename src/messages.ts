import type { PayloadRequest } from 'payload'

/**
 * The texts the plugin puts in errors a user can see. Each takes the request, so a host
 * can return a translation for `req.i18n.language`, and the values named in the default.
 */
export interface PermissionMessages {
  /** A write tried to give a capability the writer does not hold. */
  cannotGrant: (args: { capabilities: string[]; req?: PayloadRequest }) => string
  /** A write tried to change the capabilities of a role whose capabilities come from code. */
  codeOwnedRole: (args: { key: string; req?: PayloadRequest }) => string
  /** The writer holds the capability in none of the scopes the document is in. */
  outsideScope: (args: { capability: string; req?: PayloadRequest }) => string
  /** A write tried to take the wildcard away from a protected role. */
  protectedRole: (args: { key: string; req?: PayloadRequest }) => string
  /** A write tried to delete a system role. */
  systemRoleDelete: (args: { key: string; req?: PayloadRequest }) => string
  /** A write tried to change the key of a system role. */
  systemRoleKey: (args: { key: string; req?: PayloadRequest }) => string
  /** A write tried to store a capability that the code does not define. */
  unknownCapability: (args: { capabilities: string[]; req?: PayloadRequest }) => string
}

export const defaultMessages: PermissionMessages = {
  cannotGrant: ({ capabilities }) =>
    `You cannot grant what you do not hold yourself: ${capabilities.join(', ')}.`,
  codeOwnedRole: ({ key }) =>
    `The capabilities of the role "${key}" are set in code and cannot be changed here.`,
  outsideScope: ({ capability }) =>
    `You do not hold "${capability}" in the scope of this document.`,
  protectedRole: ({ key }) => `The role "${key}" must keep the capability "*".`,
  systemRoleDelete: ({ key }) => `The role "${key}" is a system role and cannot be deleted.`,
  systemRoleKey: ({ key }) => `The key of the system role "${key}" cannot be changed.`,
  unknownCapability: ({ capabilities }) => `Unknown capability: ${capabilities.join(', ')}.`,
}
