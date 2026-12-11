import React from 'react';
import { createRoot } from 'react-dom/client';
// Fonts ship inside the app, so it looks the same offline and never calls out to a font service.
import '@fontsource/geist/latin-400.css';
import '@fontsource/geist/latin-500.css';
import '@fontsource/geist/latin-600.css';
import '@fontsource/geist/latin-700.css';
import '@fontsource/geist-mono/latin-400.css';
import InventoryManagementSystem from './InventoryManagementSystem.jsx';
import './index.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <InventoryManagementSystem />
  </React.StrictMode>,
);

// The offline worker: once installed, Octavious opens and works with no internet.
if ('serviceWorker' in navigator && import.meta.env.PROD && !import.meta.env.VITE_DESKTOP) { // the Windows program carries its own files
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
