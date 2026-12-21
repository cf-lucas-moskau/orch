// How the side panel shows a link (served to the page as /cockpit-links.js; tested in test/cockpit.test.ts).
// pr: a GitHub PR, which no page may frame. plain: not a web link. loopback: a page on this Mac, which only a browser
// on this Mac can open. insecure: an http page while the cockpit itself is on https (the phone through tailscale serve):
// the browser would block it inside the frame, so it opens in its own tab. probe: ask /api/frame whether it may be
// framed. Each of the first four shows as a card with a button that opens it in a new tab.
export function linkView(url, { https, local }) {
  if (/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(url)) return 'pr';
  if (!/^https?:/i.test(url)) return 'plain';
  if (/^https?:\/\/(localhost|127\.)/i.test(url) && !local) return 'loopback';
  if (https && /^http:/i.test(url)) return 'insecure';
  return 'probe';
}
