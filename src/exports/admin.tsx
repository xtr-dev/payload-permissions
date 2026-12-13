'use client'

import type { DefaultCellComponentProps, TextFieldClientProps } from 'payload'

import { DefaultCell, SelectInput, useField } from '@payloadcms/ui'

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
    ...selected.filter((entry) => !known.has(entry)).map((entry) => ({ label: `${entry} (not defined in code)`, value: entry })),
  ]

  return (
    <div className="permissions-capabilities">
      {/*
        Payload cuts the label of a selected value off at 150 pixels, which is shorter
        than `permissions:manage-grants`. Its rule is in a cascade layer, so this one
        wins without `!important`. The label still shortens with an ellipsis when the
        field itself is narrower than the name.
      */}
      <style>{'.permissions-capabilities .multi-value-label { max-width: none; }'}</style>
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
    </div>
  )
}

/**
 * Cell component for a capability list in the list views of the admin panel. Payload's
 * default cell prints a text field with many values as JSON, `["posts:read","posts:update"]`.
 * This hands the same cell the capabilities as one text, separated by commas, so that the
 * link to the document, the placeholder for an empty value and the styling stay Payload's.
 */
export const CapabilitiesCell = (props: DefaultCellComponentProps) => {
  const list: unknown = props.cellData
  const text = Array.isArray(list) ? list.map(String).join(', ') : typeof list === 'string' ? list : ''
  return <DefaultCell {...props} cellData={text as never} />
}
