/**
 * Collects script errors of a page. WebKit reports a Next.js link prefetch that was cancelled because the page changed as
 * an access control error. Nothing failed in that case, so exactly that message is ignored.
 */
const CANCELLED_PREFETCH = /[?&]_rsc=\S* due to access control checks\.$/;
exports.collectPageErrors = (page, errors) => page.on('pageerror', (error) => {
  if (CANCELLED_PREFETCH.test(error.message)) return;
  console.error('BROWSER ERROR', page.url(), error.stack);
  errors.push(error.message);
});