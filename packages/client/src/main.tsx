import React, { Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './global.css';
import { LIGHT_ANIMATIONS_ENABLED } from './config/featureFlags';
import { useShell } from './mobile/useShell';

if (LIGHT_ANIMATIONS_ENABLED) document.documentElement.dataset.lightAnim = '';

// Each shell is its own chunk: a phone never downloads the office (terminal,
// editors, speech), and the desktop never downloads the phone screens.
const DesktopApp = React.lazy(() => import('./App').then(m => ({ default: m.App })));
const MobileApp = React.lazy(() => import('./mobile/MobileApp'));

function Root() {
  const shell = useShell();
  return (
    <Suspense fallback={null}>
      {shell === 'mobile' ? <MobileApp /> : <DesktopApp />}
    </Suspense>
  );
}

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root element #root not found');
}

const root = createRoot(container);
root.render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>
);
