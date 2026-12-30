// Mintlify runs every .js file in this folder on every docs page. This one
// loads the script that records how a visitor first arrived (the `wm-acq`
// cookie described in privacy.mdx). Only worldmonitor.app serves that file.
if (/(^|\.)worldmonitor\.app$/.test(location.hostname)) {
  const script = document.createElement('script');
  script.async = true;
  script.src = '/tools/first-touch.js';
  document.head.appendChild(script);
}
