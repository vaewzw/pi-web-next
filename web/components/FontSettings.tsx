import { useEffect, useState } from 'react';
import { CODE_FONTS, DEFAULT_FONTS, UI_FONTS, loadFontStyles, setFonts, useFonts, type FontPreferences } from '../font-preferences';
import './FontSettings.css';

export function FontSettings() {
  const fonts = useFonts();
  const [saved, setSaved] = useState(true);
  const [fontStatus, setFontStatus] = useState('');
  const change = (next: FontPreferences) => setSaved(setFonts(next));

  useEffect(() => {
    let active = true;
    const selected = [UI_FONTS.find(font => font.id === fonts.ui), CODE_FONTS.find(font => font.id === fonts.code)];
    const bundled = selected.filter(font => font?.webFamily);
    if (!bundled.length) { setFontStatus(''); return; }
    setFontStatus('loading');
    loadFontStyles(fonts).then(() => Promise.all(bundled.map(font => document.fonts.load(`400 15px "${font!.webFamily}"`, '清晰阅读，专注创造。The quick brown fox · 0123456789'))))
      .then(results => { if (active) setFontStatus(results.every(faces => faces.length > 0) ? 'ready' : 'error'); })
      .catch(() => { if (active) setFontStatus('error'); });
    return () => { active = false; };
  }, [fonts.ui, fonts.code]);

  return <section className="font-settings" aria-labelledby="font-settings-title">
    <div className="font-settings-heading"><h3 id="font-settings-title">字体</h3><button className="quiet-button" onClick={() => change(DEFAULT_FONTS)}>恢复默认字体</button></div>
    <p id="font-settings-hint" className="muted font-settings-hint">标有“内置”的字体由本项目提供，手机无需安装，首次使用按需加载。“本机”字体需设备已安装，否则使用备用字体。选择会自动保存。</p>
    <div className="font-settings-fields">
      <label htmlFor="ui-font">界面与正文字体</label>
      <select id="ui-font" value={fonts.ui} aria-describedby="font-settings-hint" onChange={event => change({ ...fonts, ui: event.target.value })}>
        {UI_FONTS.map(font => <option key={font.id} value={font.id}>{font.label}</option>)}
      </select>
      <label htmlFor="code-font">代码字体</label>
      <select id="code-font" value={fonts.code} aria-describedby="code-font-hint" onChange={event => change({ ...fonts, code: event.target.value })}>
        {CODE_FONTS.map(font => <option key={font.id} value={font.id}>{font.label}</option>)}
      </select>
    </div>
    {fontStatus && <p className="muted font-settings-hint" role="status">{fontStatus === 'loading' ? '正在加载字体，暂用备用字体显示…' : fontStatus === 'ready' ? '内置字体已就绪。' : <>字体暂未加载成功，当前使用备用字体。<button className="quiet-button" onClick={() => location.reload()}>刷新重试</button></>}</p>}
    <p id="code-font-hint" className="muted font-settings-hint">代码块、工具输出和路径使用等宽字体；中文字符由设备上的中文字体补齐。</p>
    <div className="font-preview" aria-label="字体预览">
      <span className="small-label">实时预览</span>
      <p>清晰阅读，专注创造。<br />The quick brown fox · 0123456789</p>
      <pre><code>{'const hello = "你好，Pi";\n// 0O 1Il {} [] => !='}</code></pre>
    </div>
    {!saved && <p className="font-settings-hint" role="status">字体已应用，但浏览器未允许保存；刷新后将恢复原设置。</p>}
  </section>;
}
