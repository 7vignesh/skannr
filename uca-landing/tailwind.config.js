export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        bg: 'rgb(var(--bg) / <alpha-value>)',
        fg: 'rgb(var(--fg) / <alpha-value>)',
        card: 'rgb(var(--card) / <alpha-value>)',
        'card-hover': 'rgb(var(--card-hover) / <alpha-value>)',
        'muted-fg': 'rgb(var(--muted-fg) / <alpha-value>)',
        accent: 'rgb(var(--fg) / <alpha-value>)',
        purple: 'rgb(var(--purple) / <alpha-value>)',
        green: 'rgb(var(--green) / <alpha-value>)',
        yellow: 'rgb(var(--yellow) / <alpha-value>)',
        border: 'rgb(var(--fg) / 0.12)',
      },
      borderRadius: {
        lg: '4px',
        xl: '6px',
      },
      fontFamily: {
        sans: ['Geist', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        mono: ['"Geist Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
        display: ['"Bricolage Grotesque"', 'Geist', 'ui-sans-serif', 'sans-serif'],
      },
      keyframes: {
        marquee: {
          '0%': { transform: 'translateX(0)' },
          '100%': { transform: 'translateX(-50%)' },
        },
        fadeInUp: {
          '0%': { opacity: '0', transform: 'translateY(28px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        scaleIn: {
          '0%': { opacity: '0', transform: 'scale(0.97)' },
          '100%': { opacity: '1', transform: 'scale(1)' },
        },
        float: {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-10px)' },
        },
        drift: {
          '0%, 100%': { transform: 'translate(0, 0) scale(1)' },
          '33%': { transform: 'translate(40px, -30px) scale(1.08)' },
          '66%': { transform: 'translate(-30px, 20px) scale(0.92)' },
        },
        pulseGlow: {
          '0%, 100%': {
            boxShadow: '0 0 0 0 rgba(10, 10, 10, 0)',
            borderColor: 'rgba(10, 10, 10, 0.12)',
          },
          '50%': {
            boxShadow: '0 0 56px -8px rgba(10, 10, 10, 0.18)',
            borderColor: 'rgba(10, 10, 10, 0.4)',
          },
        },
        barGrow: {
          '0%': { transform: 'scaleY(0.6)', opacity: '0.6' },
          '100%': { transform: 'scaleY(1)', opacity: '1' },
        },
      },
      animation: {
        marquee: 'marquee 34s linear infinite',
        'fade-in-up': 'fadeInUp 0.85s cubic-bezier(0.22, 1, 0.36, 1) forwards',
        'fade-in': 'fadeIn 0.45s ease-out forwards',
        'scale-in': 'scaleIn 0.65s cubic-bezier(0.22, 1, 0.36, 1) forwards',
        'float-slow': 'float 6s ease-in-out infinite',
        drift: 'drift 22s ease-in-out infinite',
        'pulse-glow': 'pulseGlow 3s ease-in-out infinite',
        'bar-grow': 'barGrow 0.6s cubic-bezier(0.22, 1, 0.36, 1) forwards',
      },
    },
  },
  plugins: [],
}
