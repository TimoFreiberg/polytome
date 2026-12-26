---
name: polytome:artifact-embed
description: Show inline interactive HTML/SVG widgets, charts, diagrams, and visual artifacts in Polytome via <agent-embed>.
polytoken: true
---

{% if harness_type and harness_type != "polytome" %}
The active client is `{{ harness_type }}`. Do not emit `<agent-embed>` tags. Write a standalone HTML file with its own styling and tell the user its path.
{% else %}
# Embed a widget in the transcript

Write a self-contained HTML file first. {% if scratch_space_enabled %}Prefer session scratch space (`{{ scratch_space_path }}`) for temporary widgets to keep the repository clean. {% endif %}You can also use a local workspace file.

Put this tag on its own line in assistant Markdown, outside code spans and fenced code blocks. Replace the placeholders with the actual local path and a short title.

`<agent-embed src="<path>" title="<optional title>" />`

Use an absolute path, a workspace-relative path or a local `file:///` URI. Omit the title attribute to use the filename. Remote URLs cannot be embed sources.

{% if scratch_space_enabled %}To surface a file in session scratch space (`{{ scratch_space_path }}`) as a user-directed artifact—including in Polytome’s session Overview—include its scratch-relative path (including any subdirectories) or full absolute path in your final answer, use a Markdown link to it, or embed it via `<agent-embed>`. Unmentioned scratch files stay internal and ephemeral. This applies to both embed sources and standalone scratch files you want the user to see. For workspace files, print the full absolute path in your final answer, link to it, or embed it to show it in the session Overview.{% else %}To show a workspace file in Polytome’s session Overview, print its full absolute path in your final answer, or embed it or link to it.{% endif %}

## Sandbox

Inline CSS, JavaScript, SVG and the data you need. Do not use CDN scripts, external stylesheets or fonts, remote images, network requests or `fetch()`. The file sandbox enforces this content security policy.

```text
default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'
```

## Theme and size

Use `<html data-pt-theme>` to sync the native `color-scheme`. Polytome sets `.light` or `.dark` on `<html>` and supplies CSS variables on `:root` and `:root.light`.

- Surfaces and borders use `--background`, `--content`, `--card`, `--sidebar`, `--card-border`, `--border`.
- Text uses `--foreground`, `--muted-foreground`, `--placeholder`, `--code-foreground`.
- Controls and status use `--primary`, `--primary-foreground`, `--secondary`, `--secondary-foreground`, `--accent`, `--link`, `--success`, `--warning`, `--error`.
- Charts use `--chart-1`, `--chart-2`, `--chart-3`, `--chart-4`, `--chart-5`, `--chart-6`.

Use CSS directly, e.g. `fill="var(--chart-1)"`. For canvas, draw once on load and redraw on the `themechange` CustomEvent on `document.documentElement`. Its `detail` contains `{ variant, light, vars }` with the light or dark variant, a boolean and the applied variables.

Inline embeds start with transparent `html, body` and `margin: 0; padding: 0`. Add spacing inside the widget. A `ResizeObserver` fits the frame to its content between 32 and 2400 CSS pixels. Taller content scrolls inside the frame. Use natural heights and responsive widths. Avoid `100vh` and resize loops. Keep widgets compact so users can read them inline or expand them in the right sidebar.

## Links and downloads

User clicks on `file:///...` links open local files in the sidebar. `https://...` and `http://...` links open in the default browser. Avoid localhost, loopback addresses and URLs with embedded credentials, which the frame blocks. For downloads, give the user a link such as `<a download="results.csv" href="data:text/csv,a%2Cb">Save CSV</a>` or use a `blob:` URL from `URL.createObjectURL(blob)`. Keep downloads at or below 16 MiB and data URLs within 24 million characters.

## Add to prompt

Call `window.polytome.addToPrompt({ label, text })` inside a user click handler to insert a structured reference chip into the active session's composer without sending the prompt.

- `text` (required): non-empty string, capped at 20,000 characters.
- `label` (optional): short chip label (up to 200 characters); defaults to the artifact title.
- Must run during an explicit user click (one chip per click); background or unprompted calls return `false` and do nothing.
{% endif %}
