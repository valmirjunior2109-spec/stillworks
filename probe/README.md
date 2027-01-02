# Pearcrow probe

One script that shows where your live app is breaking: failed checkouts, dead API keys, rate limits, crashes. No account, no build step, no dependencies. MIT.

![The Pearcrow panel over a demo checkout page, listing a JavaScript crash and a failed request with their likely causes](../assets/probe.png)

## Install

1. Paste this as the **first** script inside `<head>`, so it is there before anything can fail:

```html
<script src="https://cdn.jsdelivr.net/gh/valmirjunior2109-spec/stillworks@probe-v0.4.0/probe/pearcrow.js"
        integrity="sha384-273KD2ajyJpaOyYC/6CZPTobSwJJR/DyqaB2c9C5oR8cPRlvs4BZ3GZVxQWoqxoi"
        crossorigin="anonymous"></script>
```

2. Deploy, then open your live app with `?pearcrow` at the end of the address: `https://your-app.com/?pearcrow`
3. Use the app: sign up, log in, pay, ask the AI something. Whatever fails shows up in the panel.

| Your app | Where it goes |
| --- | --- |
| Lovable, Bolt, Vite, plain HTML | `index.html`, right after `<head>` |
| Next.js (App Router) | `app/layout.tsx`, inside a `<head>` in the root layout, as a plain `<script>`. In JSX, write `crossOrigin` |
| v0, Replit and others | ask your agent: "add this script as the first one in the page's head" |

Or paste the snippet into your coding agent and let it do step 1.

## What it catches

| It sees | For example |
| --- | --- |
| Failed requests (`fetch` and `XMLHttpRequest`, so axios too) | 429, 401, 402, 5xx, timeouts, CORS and no connection |
| JavaScript crashes | uncaught errors and promises nobody handled |
| Files that don't load | a missing script, style or image |
| Broken pages | a link of your app that leads to a 404, or a page that answers 5xx |
| Buttons that do nothing | three quick clicks with no reaction on the page |
| Text you can't see | a label with almost the same color as its background, often only in dark mode, on hover or on focus |

Each problem comes with a likely cause, from the status and the error message: out of credits, rate limit, rejected API key, blocked by a database rule, payment refused, timeout, and others. They are rules, not AI, and they can be wrong.

## What you can do with it

- **Copy for my agent:** every problem as Markdown, ready to paste into Claude Code, Cursor or Lovable.
- **Share:** a short post for Reddit, X or Discord, which you can edit before copying, or a link with a preview card. They carry only the type of problem, the part of the app, the status code and a count. Never your domain, address, error message or keys.

## What it doesn't do

- **It sees your tab only.** Without a server, no script can show you what happened in a customer's browser. That is what [Pearcrow Cloud](https://pearcrow.com/cloud?utm_source=gh_probe) is for: free for one project, same script plus a key.
- **It can't see inside your server.** If your backend hides a failure behind a plain "500", you get the 500 and a pointer to the logs. If it answers 200 with an error inside, it isn't caught.
- **It sees the theme you are using.** Switch to dark mode and move over the buttons to check those too. With a photo, a gradient, a shadow or a fade behind the text, it says nothing.
- **It can't catch what failed before it loaded,** or inside an iframe from another site, such as the Stripe card field.

## Privacy

- **Visitors get nothing.** Without `?pearcrow` the script stops at once: no panel, nothing recorded, no function replaced.
- **Nothing is sent anywhere,** unless you add a Pearcrow Cloud key yourself (`data-key` on the script tag). Findings stay in that tab's `sessionStorage` and are gone when you close it.
- **Keys, tokens, emails and query values are removed** before anything is kept. The filter works by patterns, so read the agent report before you post it in public.
- **`?pearcrow` isn't a password.** Anyone who adds it sees the errors of their own tab, the same ones their browser's developer tools already show.
- **`integrity`** makes the browser refuse the file if it ever changes. Prefer your own copy? Download [`pearcrow.js`](pearcrow.js) and serve it yourself.

## Good to know

- The panel stays on while you move between pages. Turn it off in the panel or with `?pearcrow=off`.
- With a Content Security Policy, allow `https://cdn.jsdelivr.net` in `script-src`, or serve the file yourself.
- Failed calls to analytics sites are ignored: that is usually your ad blocker.
- In the console, `pearcrow.report()` returns the report and `pearcrow.findings()` the raw list.

## Try it on the demo app

```sh
git clone https://github.com/valmirjunior2109-spec/stillworks && cd stillworks
npm run demo:probe
# open http://127.0.0.1:4173/checkout?pearcrow
```
