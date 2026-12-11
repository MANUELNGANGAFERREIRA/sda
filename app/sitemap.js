const baseUrl = 'https://rotacarta.com';
const publicPaths = [
  '/', '/sobre', '/servicos', '/perguntas-frequentes', '/contactos',
  '/termos', '/privacidade', '/cookies'
];

export default function sitemap() {
  return publicPaths.map(path => ({
    url: new URL(path, baseUrl).href,
    changeFrequency: path === '/' ? 'weekly' : 'monthly',
    priority: path === '/' ? 1 : path === '/termos' || path === '/privacidade' || path === '/cookies' ? 0.3 : 0.7
  }));
}
