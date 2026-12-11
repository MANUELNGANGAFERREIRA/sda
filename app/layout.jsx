import './globals.css';
import CookieConsent from '@/components/CookieConsent';

export const metadata = {
  metadataBase: new URL('https://rotacarta.com'),
  applicationName: 'RotaCarta',
  title: {
    default: 'RotaCarta | Gestão Digital de Escolas de Condução em Angola',
    template: '%s | RotaCarta'
  },
  description: 'A RotaCarta simplifica a gestão de escolas de condução em Angola. Organize alunos, leia pautas de exames, publique resultados e facilite a comunicação com os alunos.',
  keywords: ['RotaCarta', 'RotaCarta Angola', 'escolas de condução em Angola', 'gestão de escolas de condução', 'software de autoescolas', 'pautas de exames de condução', 'portal do aluno'],
  alternates: { canonical: '/' },
  openGraph: {
    type: 'website',
    siteName: 'RotaCarta',
    locale: 'pt_AO',
    title: 'RotaCarta | Gestão Digital de Escolas de Condução em Angola',
    description: 'Plataforma digital para gestão de escolas de condução, alunos, pautas de exames e publicação de resultados em Angola.',
    url: 'https://rotacarta.com/',
    images: [{ url: '/assets/sda-logo.png', width: 1250, height: 1250, alt: 'RotaCarta' }]
  },
  twitter: {
    card: 'summary_large_image',
    title: 'RotaCarta | Gestão Digital de Escolas de Condução em Angola',
    description: 'Organize alunos, pautas de exames e resultados com a RotaCarta.',
    images: ['/assets/sda-logo.png']
  },
  robots: { index: true, follow: true }
};

const structuredData = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: 'RotaCarta',
  url: 'https://rotacarta.com/',
  description: 'Plataforma digital de gestão de escolas de condução em Angola.',
  applicationCategory: 'BusinessApplication',
  operatingSystem: 'Web'
};

export default function RootLayout({ children }) {
  return <html lang="pt-AO"><body>{children}<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }} /><CookieConsent /></body></html>;
}
