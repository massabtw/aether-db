import type { Config } from 'tailwindcss';

const config: Config = {
  darkMode: 'class',
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      colors: {
        kernel: {
          bg: '#020617', // slate-950
          surface: '#0f172a', // slate-900
          border: '#1e293b', // slate-800
          cyan: '#22d3ee', // cyan-400
          emerald: '#34d399', // emerald-400
          violet: '#8b5cf6', // violet-500
          amber: '#fbbf24', // amber-400
          rose: '#f43f5e', // rose-500
        },
      },
      fontFamily: {
        mono: [
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'Monaco',
          'Consolas',
          'Liberation Mono',
          'Courier New',
          'monospace',
        ],
      },
      boxShadow: {
        'glow-cyan': '0 0 18px rgba(34, 211, 238, 0.22)',
        'glow-emerald': '0 0 18px rgba(52, 211, 153, 0.22)',
        'glow-violet': '0 0 18px rgba(139, 92, 246, 0.22)',
        'glow-amber': '0 0 18px rgba(251, 191, 36, 0.22)',
        'glow-rose': '0 0 18px rgba(244, 63, 94, 0.22)',
      },
      backgroundImage: {
        'kernel-grid':
          'linear-gradient(to right, rgba(30, 41, 59, 0.35) 1px, transparent 1px), linear-gradient(to bottom, rgba(30, 41, 59, 0.35) 1px, transparent 1px)',
      },
    },
  },
  plugins: [],
};

export default config;
