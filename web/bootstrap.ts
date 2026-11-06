/** Load the app through a promise so dependency parse/evaluation failures leave
 * a recoverable message instead of an empty root in an embedded WebView. */
export function showStartupFailure(root: HTMLElement | null): void {
  if (!root) return;
  while (root.firstChild) root.removeChild(root.firstChild);
  const panel = document.createElement('div');
  panel.setAttribute('role', 'alert');
  panel.style.cssText = 'padding:24px;font:15px/1.8 sans-serif;overflow:auto;max-height:100%';
  const title = document.createElement('h2');
  title.textContent = 'Pi Web 页面未能启动';
  const detail = document.createElement('p');
  detail.textContent = '请重新加载。如果浏览器正常而 App 无法显示，请更新手机的 Android System WebView，或从右上角菜单在浏览器中打开。';
  const retry = document.createElement('button');
  retry.textContent = '重新加载';
  retry.style.cssText = 'padding:10px 16px;border:1px solid currentColor;border-radius:6px;margin-top:16px';
  retry.addEventListener('click', () => location.reload());
  panel.append(title, detail, retry);
  root.append(panel);
}

// Start fetching the saved web font's stylesheet without waiting for the main
// bundle to download and evaluate; text would otherwise reflow when it arrives.
void import('./font-preferences').then(fonts => fonts.initializeFonts()).catch(() => { /* main retries. */ });
void import('./main').catch(() => showStartupFailure(document.getElementById('root')));
