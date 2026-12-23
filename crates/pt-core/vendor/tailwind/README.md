# Offline Tailwind runtimes

These are unmodified browser bundles. Keep both versions so legacy artifacts
can use `tailwind.config` and v4 artifacts can use CSS-based configuration.
The sandbox never downloads scripts at runtime.

| File | Source | SHA-256 |
| --- | --- | --- |
| play-3.4.17.js | https://cdn.tailwindcss.com/3.4.17 | `176e894661aa9cdc9a5cba6c720044cbbf7b8bd80d1c9a142a7c24b1b6c50d15` |
| browser-4.3.5.js | `package/dist/index.global.js` from `npm pack @tailwindcss/browser@4.3.5` | `2d0753619d37bb4452761b874ffc6ae6429e9e051eb26f44c5ac83c7362fc7b1` |

LICENSE comes from the same npm archive. When updating, change the embedded
paths in sandbox.rs and rerun the artifact browser tests.
