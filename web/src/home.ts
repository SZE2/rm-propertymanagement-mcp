// Public home page at "/": what this server is and how to connect. No data, no queries, no sign-in needed.
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function homePage(origin: string, inviteOnly: boolean, byEmail = false): Response {
  const mcp = esc(`${origin}/mcp`);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rent Manager MCP (read-only)</title><style>
body{font-family:system-ui,sans-serif;max-width:42rem;margin:2.5rem auto;padding:0 1rem;line-height:1.55;color:#1a1a1a;background:#fff}
@media (prefers-color-scheme:dark){body{color:#eee;background:#161616}code{background:#2a2a2a}}
code{background:#f2f2f2;padding:.1rem .35rem;border-radius:4px;word-break:break-all}h2{margin-top:2rem}li{margin:.3rem 0}.note{opacity:.85;font-size:.95rem}
</style></head><body><main>
<h1>Rent Manager MCP <span class="note">(read-only)</span></h1>
<p>This server lets an AI assistant answer questions from your company's Rent Manager data: vacancies, delinquency, rent rolls,
lease expirations, financial reports and more. It can only <strong>read</strong> data, never change it, and each person signs in
with their own Rent Manager login, so they see only what Rent Manager lets them see.</p>
${inviteOnly ? `<p class="note">Access is by invitation for now. If sign-in says you are not allowed yet, contact the administrator.</p>` : ""}
<h2>Connect</h2>
<p>Server address: <code>${mcp}</code></p>
<ul>
<li><strong>Claude.ai / Claude Desktop</strong>: Settings &rsaquo; Connectors &rsaquo; Add custom connector, paste the address.</li>
<li><strong>ChatGPT</strong>: chatgpt.com/plugins &rsaquo; + &rsaquo; Add custom MCP server, paste the address, choose OAuth.</li>
<li><strong>Claude Code</strong>: <code>claude mcp add --transport http rentmanager ${mcp}</code></li>
</ul>
<p>You are then sent to this server's sign-in page: your Rent Manager company code, username and password. The assistant never
sees your password; it is stored encrypted so your session can be renewed, and disconnecting the app deletes it.</p>
${byEmail ? `<p>If your administrator added your email address instead, choose <strong>Sign in with your email</strong> there: you get a
one-time code by email and need no Rent Manager password.</p>` : ""}
<h2>Things to ask</h2>
<ul>
<li>Which units are vacant at &lt;property&gt;?</li>
<li>Who is behind on rent at &lt;property&gt;? Show balance and days late.</li>
<li>Make a PDF rent roll for &lt;property&gt;.</li>
<li>Which leases expire in the next 90 days?</li>
<li>Show the profit and loss for last month for &lt;property&gt;.</li>
</ul>
<p class="note">Answers come live from Rent Manager. Check important numbers in Rent Manager itself. This is an unofficial community
project, not made or supported by Rent Manager.</p>
</main></body></html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", "x-content-type-options": "nosniff" } });
}
