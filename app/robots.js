export default function robots() {
  return {
    rules: [{
      userAgent: '*',
      allow: '/',
      disallow: ['/api/', '/admin', '/aluno', '/escola', '/redefinir']
    }],
    sitemap: 'https://rotacarta.com/sitemap.xml',
    host: 'https://rotacarta.com'
  };
}
