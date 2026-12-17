// The launcher authenticates the initial document. Keep its temporary key out of
// links, cookies, local storage and requests to other loopback ports.
(() => {
  'use strict';
  const meta = document.querySelector('meta[name="noiee-session"]');
  const session = meta.content;
  meta.remove();
  const request = window.fetch.bind(window);
  window.fetch = (path, options = {}) => {
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) {
      throw Error('Only this session’s local API is available.');
    }
    const headers = new Headers(options.headers);
    headers.set('X-Noiee-Session', session);
    return request(url, { ...options, headers, credentials: 'omit', redirect: 'error' });
  };
})();
