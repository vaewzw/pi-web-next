import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { initializeFonts } from './font-preferences';
import { initializePromptShortcuts } from './prompt-preferences';
import './style.css';
import './components/Sidebar.css';
import './components/MessageLinkMenu.css';

initializeFonts();
initializePromptShortcuts();

class AppBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (this.state.failed) return <div role="alert" style={{ padding: 24, overflow: 'auto', height: '100%' }}>
      <h2>Pi Web 页面运行失败</h2>
      <p>请重新加载；如果浏览器正常而 App 无法显示，请更新手机的 Android System WebView，或从右上角菜单在浏览器中打开。</p>
      <button className="secondary" onClick={() => location.reload()}>重新加载</button>
    </div>;
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><AppBoundary><App /></AppBoundary></React.StrictMode>);
