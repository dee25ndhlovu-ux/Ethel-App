/** @type {import('tailwindcss').Config} */
// Colours follow Windows 11 (Fluent): the light-theme accent blue, neutral greys,
// and the system's own red, amber and green.
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        blue: { 50: '#eff6fc', 100: '#deecf9', 200: '#c7e0f4', 300: '#99c9ef', 400: '#479ef5', 500: '#0f6cbd', 600: '#0067c0', 700: '#005a9e', 800: '#004578', 900: '#003966' },
        slate: { 50: '#f9f9f9', 100: '#f3f3f3', 200: '#e5e5e5', 300: '#d1d1d1', 400: '#8a8a8a', 500: '#666666', 600: '#5c5c5c', 700: '#424242', 800: '#2b2b2b', 900: '#1a1a1a' },
        red: { 50: '#fde7e9', 100: '#fbd3d6', 200: '#f4b4b9', 300: '#ee8f97', 400: '#e5606b', 500: '#d13438', 600: '#c42b1c', 700: '#a4262c', 800: '#8a1f24', 900: '#6e0811' },
        amber: { 50: '#fff4ce', 100: '#fde9a8', 200: '#fbd977', 300: '#f7c948', 400: '#eaa300', 500: '#d78b00', 600: '#c47a00', 700: '#9d5d00', 800: '#7a4800', 900: '#5c3600' },
        emerald: { 50: '#dff6dd', 100: '#c4eec0', 200: '#9fdf98', 300: '#6ccb5f', 400: '#3fb13a', 500: '#13a10e', 600: '#0f7b0f', 700: '#0c650c', 800: '#0a520a', 900: '#073e07' },
      },
      fontFamily: {
        sans: ['"Segoe UI Variable Text"', '"Segoe UI"', '"Noto Sans"', 'system-ui', 'sans-serif'],
        // Big headings: the display cut of the same family
        display: ['"Segoe UI Variable Display"', '"Noto Sans Display"', '"Segoe UI"', '"Noto Sans"', 'system-ui', 'sans-serif'],
      },
    },
  },
  plugins: [],
};
