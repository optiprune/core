import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

const staticEntryRoutes = new Map([
  ['/1x', '/1x/index.html'],
  ['/1x/', '/1x/index.html'],
  ['/1x/docs', '/1x/docs.html'],
  ['/1x/docs/', '/1x/docs.html'],
  ['/1x/plugins', '/1x/plugins.html'],
  ['/1x/plugins/', '/1x/plugins.html'],
  ['/1x/blog', '/1x/blog.html'],
  ['/1x/blog/', '/1x/blog.html'],
  ['/1x/blogs.html', '/1x/blog.html'],
  ['/1x/blogs', '/1x/blog.html'],
  ['/1x/blogs/', '/1x/blog.html'],
  ['/docs', '/docs/index.html'],
  ['/docs/', '/docs/index.html'],
  ['/blog', '/blog/index.html'],
  ['/blog/', '/blog/index.html'],
  ['/plugins', '/plugins/index.html'],
  ['/plugins/', '/plugins/index.html'],
]);

function cleanStaticRoutes() {
  return {
    name: 'clean-static-routes',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
        const target = staticEntryRoutes.get(pathname);
        if (target) {
          req.url = target;
          next();
          return;
        }

        const publicRoot = path.join(process.cwd(), 'public');
        const normalized = pathname.replace(/^\/+/, '');
        const directoryIndex = path.join(publicRoot, normalized, 'index.html');
        const withoutSlashIndex = path.join(publicRoot, `${normalized}/index.html`);

        if (pathname.endsWith('/') && fs.existsSync(directoryIndex)) {
          req.url = `${pathname}index.html`;
        } else if (!pathname.endsWith('/') && fs.existsSync(withoutSlashIndex)) {
          req.url = `${pathname}/index.html`;
        }

        next();
      });
    },
  };
}

export default defineConfig({
  appType: 'mpa',
  plugins: [cleanStaticRoutes()],
});
