import React from 'react';
import { createRoot } from 'react-dom/client';
import InventoryManagementSystem from './InventoryManagementSystem.jsx';
import './index.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <InventoryManagementSystem />
  </React.StrictMode>,
);
