export default {
  output: 'standalone',
  poweredByHeader: false,
  async redirects() {
    return [{ source: '/app', destination: '/app/index.html', permanent: false }];
  },
};
