import type { Metadata } from 'next';
import React from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'AetherDB — Relational & HNSW Vector Database Internals Studio',
  description:
    'From-scratch relational and HNSW vector database engine featuring 4KB slotted pages with IEEE CRC32, LRU-K buffer pool, B+Tree and HNSW 60fps topology visualization, MVCC snapshot isolation, ARIES WAL crash recovery, and cost-based SQL optimizer.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-slate-950 text-slate-100 antialiased selection:bg-cyan-400/25 selection:text-cyan-200">
        {children}
      </body>
    </html>
  );
}
