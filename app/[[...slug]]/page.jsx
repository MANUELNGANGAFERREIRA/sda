import LegacyFrame from '@/components/LegacyFrame';

const seoPages = {
  '/': {
    title: 'RotaCarta | Gestão Digital de Escolas de Condução em Angola',
    description: 'A RotaCarta simplifica a gestão de escolas de condução em Angola. Organize alunos, leia pautas de exames, publique resultados e facilite a comunicação com os alunos.',
    keywords: ['RotaCarta', 'RotaCarta Angola', 'escolas de condução em Angola', 'gestão de escolas de condução', 'software para escolas de condução', 'pautas de exames de condução', 'portal do aluno']
  },
  '/sobre': {
    title: 'Sobre',
    description: 'Conheça a RotaCarta, plataforma digital para gestão de escolas de condução, organização de alunos, pautas de exames e comunicação em Angola.',
    keywords: ['RotaCarta Angola', 'gestão de escolas de condução', 'digitalização de escolas de condução']
  },
  '/servicos': {
    title: 'Gestão de escolas de condução',
    description: 'Organize alunos, leia pautas de exames, publique resultados e facilite a comunicação entre escolas de condução e alunos com a RotaCarta.',
    keywords: ['software para escolas de condução', 'sistema de gestão de autoescolas', 'gestão de exames de condução', 'publicação de resultados']
  },
  '/perguntas-frequentes': {
    title: 'Perguntas frequentes',
    description: 'Respostas sobre contas, códigos de escola, gestão de alunos, pautas e consulta de resultados de exames de condução na RotaCarta.',
    keywords: ['consulta de pautas de condução', 'resultados de exames de condução', 'portal do aluno de condução']
  },
  '/contactos': {
    title: 'Contactos',
    description: 'Informações de contacto e suporte da plataforma RotaCarta para escolas de condução e alunos em Angola.',
    keywords: ['RotaCarta contacto', 'suporte escolas de condução']
  },
  '/termos': {
    title: 'Termos de utilização',
    description: 'Consulte os termos de utilização da plataforma RotaCarta.',
    keywords: ['termos RotaCarta']
  },
  '/privacidade': {
    title: 'Política de privacidade',
    description: 'Saiba como a RotaCarta trata os dados pessoais utilizados no funcionamento da plataforma.',
    keywords: ['privacidade RotaCarta']
  },
  '/cookies': {
    title: 'Política de cookies',
    description: 'Informação sobre cookies necessários e armazenamento local usados pela RotaCarta.',
    keywords: ['cookies RotaCarta']
  },
  '/aluno/entrar': { title: 'Portal do aluno de condução', description: 'Aceda ao portal do aluno da RotaCarta para consultar a informação disponibilizada pela sua escola.', private: true },
  '/aluno/registar': { title: 'Registo de aluno', description: 'Crie a sua conta de aluno na RotaCarta.', private: true },
  '/aluno': { title: 'Área do aluno', description: 'Área reservada do aluno na RotaCarta.', private: true },
  '/escola/entrar': { title: 'Acesso da escola', description: 'Aceda à área reservada da escola na RotaCarta.', private: true },
  '/escola/registar': { title: 'Registo de escola', description: 'Registe a sua escola de condução na RotaCarta.', private: true },
  '/escola': { title: 'Gestão da escola', description: 'Área reservada de gestão da escola na RotaCarta.', private: true },
  '/escola/novos-alunos': { title: 'Gestão de novos alunos', description: 'Área reservada para organização dos alunos da escola na RotaCarta.', private: true },
  '/escola/plano': { title: 'Créditos e pagamentos', description: 'Área reservada de créditos e pagamentos da escola na RotaCarta.', private: true },
  '/escola/pedidos': { title: 'Pedidos de alunos', description: 'Área reservada de pedidos de alunos da escola na RotaCarta.', private: true },
  '/escola/avisos': { title: 'Avisos pendentes', description: 'Área reservada de avisos da escola na RotaCarta.', private: true },
  '/escola/recuperar': { title: 'Recuperar acesso da escola', description: 'Recupere o acesso à conta da escola na RotaCarta.', private: true },
  '/aluno/recuperar': { title: 'Recuperar acesso do aluno', description: 'Recupere o acesso à sua conta de aluno na RotaCarta.', private: true },
  '/redefinir': { title: 'Definir nova senha', description: 'Defina uma nova senha da sua conta RotaCarta.', private: true },
  '/admin': { title: 'Administração', description: 'Área de administração da RotaCarta.', private: true }
};

export async function generateMetadata({ params }) {
  const { slug = [] } = await params;
  const pathname = slug.length ? `/${slug.join('/')}` : '/';
  const page = seoPages[pathname] || { title: 'Página não encontrada', description: 'A página pedida não foi encontrada na RotaCarta.' };
  const canonical = pathname === '/' ? '/' : pathname;
  const title = pathname === '/' ? { absolute: page.title } : page.title;
  return {
    title,
    description: page.description,
    ...(page.keywords ? { keywords: page.keywords } : {}),
    alternates: { canonical },
    robots: page.private ? { index: false, follow: false } : { index: true, follow: true },
    openGraph: {
      type: 'website', siteName: 'RotaCarta', locale: 'pt_AO', title: page.title,
      description: page.description, url: `https://rotacarta.com${canonical}`,
      images: [{ url: '/assets/sda-logo.png', width: 1250, height: 1250, alt: 'RotaCarta' }]
    },
    twitter: { card: 'summary_large_image', title: page.title, description: page.description, images: ['/assets/sda-logo.png'] }
  };
}

export default function HomePage() {
  return <LegacyFrame />;
}
