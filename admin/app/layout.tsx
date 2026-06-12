/**
 * Root Layout — admin/app/layout.tsx
 */

import React from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import './globals.css';

export const metadata: Metadata = {
  title:       'VisionMorph AI — Admin',
  description: 'Internal admin dashboard',
};

const NAV_ITEMS = [
  { href: '/dashboard',   label: 'Dashboard',   icon: '◈' },
  { href: '/users',       label: 'Users',        icon: '👥' },
  { href: '/generations', label: 'Moderation',   icon: '🛡️' },
  { href: '/templates',   label: 'Templates',    icon: '🎨' },
  { href: '/ai-costs',    label: 'AI Costs',     icon: '⚡' },
];

function Sidebar() {
  return (
    <aside className="fixed inset-y-0 left-0 z-40 w-60 flex flex-col bg-dark-400 border-r border-white/[0.06]">
      {/* Brand */}
      <div className="flex items-center gap-3 px-6 py-5 border-b border-white/[0.06]">
        <div className="w-8 h-8 rounded-xl bg-brand-600 flex items-center justify-center text-base">✦</div>
        <div>
          <p className="text-sm font-bold text-white leading-tight">VisionMorph</p>
          <p className="text-[10px] text-zinc-500 uppercase tracking-widest">Admin</p>
        </div>
      </div>

      {/* Navigation */}
      <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
        {NAV_ITEMS.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            className="group flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium text-zinc-400 hover:text-white hover:bg-white/5 transition-all duration-150"
          >
            <span className="text-base w-5 text-center">{item.icon}</span>
            {item.label}
          </Link>
        ))}
      </nav>

      {/* Footer */}
      <div className="px-6 py-4 border-t border-white/[0.06]">
        <Link
          href="/api/auth/signout"
          className="text-xs text-zinc-600 hover:text-zinc-400 transition-colors"
        >
          Sign out
        </Link>
      </div>
    </aside>
  );
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <head />
      <body className="bg-dark-500 text-white antialiased font-sans">
        <Sidebar />
        <main className="pl-60 min-h-screen">
          <div className="max-w-[1440px] mx-auto p-8">
            {children}
          </div>
        </main>
      </body>
    </html>
  );
}
