'use client'

import type { TextFieldClientProps } from 'payload'

import { SelectInput, useField } from '@payloadcms/ui'

interface CapabilitiesFieldProps extends TextFieldClientProps {
  /** The capabilities the code defines, passed by the plugin. */
  options: Array<{ label: string; value: string }>
}

/**
 * Field component for a capability list in the admin panel. The list is stored as text
 * so that the database does not constrain it; this shows it as a picker over the
 * capabilities the code defines. A stored value the code no longer defines stays
 * visible and can be removed.
 */
export const CapabilitiesField = ({ field, options, path, readOnly }: CapabilitiesFieldProps) => {
  const { setValue, showError, value } = useField<string[]>({ path })
  const selected = Array.isArray(value) ? value : []
  const known = new Set(options.map((option) => option.value))
  const all = [
    ...options,
    ...selected.filter((entry) => !known.has(entry)).map((entry) => ({ label: `${entry} (unknown)`, value: entry })),
  ]

  return (
    <SelectInput
      description={field.admin?.description}
      hasMany
      label={field.label}
      name={path}
      onChange={(next) => setValue(Array.isArray(next) ? next.map((option) => String(option.value)) : [])}
      options={all}
      path={path}
      readOnly={readOnly}
      required={field.required}
      showError={showError}
      value={selected}
    />
  )
}
