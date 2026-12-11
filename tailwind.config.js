/** @type {import('tailwindcss').Config} */
// Colours: Windows 11 dark theme over the bloom wallpaper. Text is light; status colours are their light cuts.
export default {
  // Hover styles only where a mouse can hover, so taps never leave a stuck hover (mobile-native).
  future: { hoverOnlyWhenSupported: true },
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        blue: { 50: '#eff6fc', 100: '#deecf9', 200: '#c7e0f4', 300: '#99c9ef', 400: '#479ef5', 500: '#0f6cbd', 600: '#0067c0', 700: '#005a9e', 800: '#004578', 900: '#003966' },
        // Night over the photo: the grey text tiers are light, the darkest is white.
        slate: { 50: '#16285a', 100: '#1f3266', 200: '#2c3f74', 300: '#56688f', 400: '#9aa8c4', 500: '#c3cde0', 600: '#ccd5e6', 700: '#e3e9f3', 800: '#f2f5fa', 900: '#ffffff' },
        link: '#8fd3ff',
        night: '#0c1633',
        red: { 50: '#fde7e9', 100: '#fbd3d6', 200: '#f4b4b9', 300: '#ee8f97', 400: '#ff9e94', 500: '#d13438', 600: '#ffab9f', 700: '#ffab9f', 800: '#ffc2b9', 900: '#ffd6cf' },
        amber: { 50: '#fff4ce', 100: '#fde9a8', 200: '#fbd977', 300: '#f7c948', 400: '#eaa300', 500: '#d78b00', 600: '#c47a00', 700: '#ffd27a', 800: '#ffdc95', 900: '#ffe6b0' },
        emerald: { 50: '#dff6dd', 100: '#c4eec0', 200: '#9fdf98', 300: '#6ccb5f', 400: '#3fb13a', 500: '#13a10e', 600: '#0f7b0f', 700: '#9be59b', 800: '#0a520a', 900: '#073e07' },
      },
      fontFamily: {
        // Geist, dealt by the taste skill for a shop till: one grotesk, figures that line up.
        sans: ['Geist', 'Inter', 'system-ui', 'sans-serif'],
        display: ['Geist', 'Inter', 'system-ui', 'sans-serif'],
        mono: ['"Geist Mono"', 'ui-monospace', 'monospace'],
      },
    },
  },
  plugins: [],
};
