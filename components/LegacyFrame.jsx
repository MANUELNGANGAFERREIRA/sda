'use client';
import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';

export default function LegacyFrame() {
  const pathname = usePathname() || '/';
  const frame = useRef(null);
  const initialized = useRef(false);

  useEffect(() => {
    const makeSrc = () => `${window.location.pathname}${window.location.search ? window.location.search + '&' : '?'}__legacy=1${window.location.hash}`;
    if (frame.current && !initialized.current) { frame.current.src = makeSrc(); initialized.current = true; }
    const onMessage = (event) => {
      if (event.origin !== window.location.origin || event.data?.type !== 'autopratico:navigate') return;
      const next = event.data.path || '/';
      if (next.startsWith('/') && !next.startsWith('//')) {
        const method = event.data.replace ? 'replaceState' : 'pushState';
        window.history[method]({}, '', next);
      }
    };
    const onPop = () => { if (frame.current) frame.current.src = makeSrc(); };
    window.addEventListener('message', onMessage);
    window.addEventListener('popstate', onPop);
    return () => { window.removeEventListener('message', onMessage); window.removeEventListener('popstate', onPop); };
  }, [pathname]);

  return <iframe ref={frame} className="legacy-frame" title="AutoPrático" src={`${pathname}?__legacy=1`} />;
}
