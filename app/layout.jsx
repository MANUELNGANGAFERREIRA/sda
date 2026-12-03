import './globals.css';
import CookieConsent from '@/components/CookieConsent';

export const metadata = {
  title: 'AutoPrático — Sistema Digital de Autoescola',
  description: 'Gestão digital de autoescolas, pautas de exames e acompanhamento de alunos.',
  robots: { index: true, follow: true }
};

export default function RootLayout({ children }) {
  return <html lang="pt-AO"><body>{children}<CookieConsent /></body></html>;
}
