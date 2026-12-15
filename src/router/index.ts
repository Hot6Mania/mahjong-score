import { createRouter, createWebHistory } from 'vue-router'
import App from '@/App.vue'
import { isKnuNpmEventHost, isKnuNpmEventPath } from '@/utils/eventMode'

const routes = [
  {
    path: '/',
    name: 'scorer',
    component: App,
  },
  {
    path: '/dashboard/:tab?/:photoId?',
    name: 'dashboard',
    component: App,
  },
  {
    path: '/stats',
    redirect: '/dashboard',
  },
  {
    path: '/preview/seat-edit',
    redirect: '/',
  },
  {
    path: '/knu-npm-2026/preview/seat-edit',
    redirect: '/knu-npm-2026',
  },
  {
    path: '/knu-npm-2026/test/live',
    redirect: '/knu-npm-2026',
  },
  {
    path: '/knu-npm-2026/test',
    redirect: '/knu-npm-2026',
  },
  {
    path: '/knu-npm-2026/live',
    redirect: '/knu-npm-2026',
  },
  {
    path: '/knu-npm-2026/:tab?',
    name: 'knu-npm-event',
    component: App,
  },
  {
    path: '/test/live',
    redirect: '/',
  },
  {
    path: '/test',
    redirect: '/',
  },
  {
    path: '/live',
    redirect: '/',
  },
  {
    path: '/:pathMatch(.*)*',
    redirect: '/'
  },
]

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes,
})

router.beforeEach((to, _from, next) => {
  // Canonical 태그 동적 업데이트
  const origin = window.location.origin;
  const base = (import.meta.env.BASE_URL || '/').replace(/\/+$/, '');
  const isEvent = isKnuNpmEventHost() || isKnuNpmEventPath(to.path);
  const isDashboard = !isEvent && (to.path === '/dashboard' || to.path === '/stats');
  const canonicalUrl = isEvent
    ? `${origin}${base}${to.path === '/' ? '/' : to.path}`
    : isDashboard
      ? `${origin}${base}/dashboard`
      : `${origin}${base}/`;
  let link: HTMLLinkElement | null = document.querySelector("link[rel='canonical']");
  
  if (link) {
    link.setAttribute('href', canonicalUrl);
  } else {
    link = document.createElement('link');
    link.setAttribute('rel', 'canonical');
    link.setAttribute('href', canonicalUrl);
    document.head.appendChild(link);
  }
  
  next();
})

export default router
