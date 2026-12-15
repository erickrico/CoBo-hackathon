export default {
  output: 'standalone',
  poweredByHeader: false,
  async redirects() {
    return [{ source: '/demo/:path*', destination: '/app/index.html', permanent: false }, { source: '/app', destination: '/app/index.html', permanent: false }];
  },
};
