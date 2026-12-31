import { defineConfig } from 'vitepress';

const SITE_URL = 'https://docs.airlock.bot';
const OG_IMAGE_URL = `${SITE_URL}/og-image.png`;
const OG_IMAGE_ALT = 'Airlock Documentation — Permissions-aware MCP gateway for AI agents';
const DEFAULT_TITLE = 'Airlock — Documentation';
const DEFAULT_DESCRIPTION =
  'Permissions-aware MCP gateway for AI agents. Quickstart, policy concepts, approvals, OS sandboxing, middleware pipeline, and YAML configuration reference.';

export default defineConfig({
  // Patched esbuild cannot lower destructuring for Safari 14.0.
  vite: { build: { target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14.1'] } },
  title: 'Airlock',
  description: DEFAULT_DESCRIPTION,
  cleanUrls: true,
  lastUpdated: true,
  head: [
    ['link', { rel: 'icon', href: '/favicon.png', type: 'image/png' }],
    ['meta', { name: 'theme-color', media: '(prefers-color-scheme: dark)', content: '#0a0a0b' }],
    ['meta', { name: 'theme-color', media: '(prefers-color-scheme: light)', content: '#ffffff' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'Airlock Docs' }],
    ['meta', { property: 'og:image', content: OG_IMAGE_URL }],
    ['meta', { property: 'og:image:width', content: '1600' }],
    ['meta', { property: 'og:image:height', content: '900' }],
    ['meta', { property: 'og:image:type', content: 'image/png' }],
    ['meta', { property: 'og:image:alt', content: OG_IMAGE_ALT }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: OG_IMAGE_URL }],
    ['meta', { name: 'twitter:image:alt', content: OG_IMAGE_ALT }],
  ],
  transformHead({ pageData }) {
    const title =
      pageData.title && pageData.title !== 'Airlock'
        ? `${pageData.title} | Airlock`
        : DEFAULT_TITLE;
    const description = pageData.description || DEFAULT_DESCRIPTION;
    const isNestedIndex =
      /(?:^|\/)index\.md$/.test(pageData.relativePath) && pageData.relativePath !== 'index.md';
    const relativePath = pageData.relativePath
      .replace(/(?:^|\/)index\.md$/, '')
      .replace(/\.md$/, '');
    const pageUrl = relativePath
      ? `${SITE_URL}/${relativePath}${isNestedIndex ? '/' : ''}`
      : `${SITE_URL}/`;

    return [
      ['link', { rel: 'canonical', href: pageUrl }],
      ['meta', { property: 'og:url', content: pageUrl }],
      ['meta', { property: 'og:title', content: title }],
      ['meta', { property: 'og:description', content: description }],
      ['meta', { name: 'twitter:title', content: title }],
      ['meta', { name: 'twitter:description', content: description }],
    ];
  },
  themeConfig: {
    siteTitle: 'Airlock',
    logo: '/favicon.png',
    nav: [
      { text: 'Guide', link: '/quickstart' },
      { text: 'Concepts', link: '/concepts/permissions' },
      { text: 'Reference', link: '/reference/config' },
      { text: 'GitHub', link: 'https://github.com/airlock-dev/airlock' },
    ],
    sidebar: [
      {
        text: 'Get Started',
        items: [
          { text: 'Introduction', link: '/' },
          { text: 'Quickstart', link: '/quickstart' },
          { text: 'Docker Deploy', link: '/guides/docker-deploy' },
          { text: 'Claude Code Setup', link: '/guides/claude-code' },
          { text: 'OpenClaw Setup', link: '/guides/openclaw' },
          { text: 'Connecting HTTP Agents', link: '/guides/http-agents' },
        ],
      },
      {
        text: 'Concepts',
        items: [
          { text: 'Permissions', link: '/concepts/permissions' },
          { text: 'Providers and Tools', link: '/concepts/providers-and-tools' },
          { text: 'Approvals and Audit', link: '/concepts/approvals-and-audit' },
          { text: 'Sandbox Presets and Variants', link: '/concepts/sandboxing' },
          { text: 'Middleware Pipeline', link: '/concepts/middleware' },
        ],
      },
      {
        text: 'Guides',
        items: [
          { text: 'CLI Discovery', link: '/guides/cli-discovery' },
          { text: 'API Discovery', link: '/guides/api-discovery' },
          { text: 'File Uploads', link: '/guides/file-uploads' },
          { text: 'Composable Profiles', link: '/guides/profiles' },
          { text: 'Dashboard', link: '/guides/dashboard' },
          { text: 'Sandboxed Python Variants', link: '/guides/sandboxed-python' },
          { text: 'Hook Endpoint', link: '/guides/hook-endpoint' },
        ],
      },
      {
        text: 'Reference',
        items: [
          { text: 'Config Reference', link: '/reference/config' },
          { text: 'CLI Commands', link: '/reference/cli' },
          { text: 'HITL Providers', link: '/reference/hitl-providers' },
          { text: 'Management API', link: '/reference/management-api' },
        ],
      },
    ],
    search: { provider: 'local' },
    socialLinks: [{ icon: 'github', link: 'https://github.com/airlock-dev/airlock' }],
    footer: {
      message: 'MIT Licensed',
      copyright: 'Copyright 2026 Airlock',
    },
  },
});
