'use client';
import { useEffect, useState } from 'react';

export default function CookieConsent() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    try { setVisible(localStorage.getItem('autopratico-cookie-notice') !== 'seen'); }
    catch { setVisible(false); }
  }, []);
  function close() {
    try { localStorage.setItem('autopratico-cookie-notice', 'seen'); } catch {}
    setVisible(false);
  }
  if (!visible) return null;
  return <aside className="cookie-banner" role="dialog" aria-label="Informação sobre cookies">
    <strong>Cookies e armazenamento local</strong>
    <p>O AutoPrático utiliza cookies estritamente necessários para manter a sessão iniciada e proteger a conta. Não activamos cookies publicitários nem ferramentas opcionais de análise nesta versão. Esta mensagem guarda apenas a sua preferência de visualização neste dispositivo.</p>
    <div className="cookie-actions">
      <button onClick={close}>Compreendi</button>
      <a href="/cookies" target="_top">Política de cookies</a>
      <a href="/privacidade" target="_top">Privacidade</a>
    </div>
  </aside>;
}
