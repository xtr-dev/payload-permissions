import type { Metadata } from 'next'
import type { ReactNode } from 'react'

export const metadata: Metadata = {
  description: 'Dev app of @xtr-dev/payload-permissions',
  title: 'payload-permissions dev app',
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return children
}
