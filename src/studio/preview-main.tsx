import React from 'react';
import { createRoot } from 'react-dom/client';
import '../index.css';
import '../approved-ui.css';
import { installPreviewStorage } from './sampleData';
import { PreviewBridge } from './previewBridge';
import { PAGES } from './model';

const storage = installPreviewStorage();
const { default: App } = await import('../App');
const container = document.getElementById('root')!;
const root = createRoot(container);
if (window.parent === window) {
  const page = new URLSearchParams(location.search).get('page');
  root.render(<App initialTab={PAGES.find((item) => item.id === page)?.id || 'chat'} />);
} else {
  new PreviewBridge(container, (state) => {
    storage.setItem('relay_theme_v2', JSON.stringify(state.dark ? 'dark' : 'light'));
    root.render(<App key={state.page} initialTab={state.page} />);
  });
}
