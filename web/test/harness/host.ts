// Test host for the table card: ext-apps' own AppBridge + a sandboxed iframe with the spec's default CSP, like a chat app.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'";
(window as unknown as { startCard: unknown }).startCard = async (cardHtml: string, text: string, isError: boolean, theme: "light" | "dark", pages?: Record<string, string>) => {
  document.documentElement.style.colorScheme = theme;
  document.body.style.background = theme === "dark" ? "#1f1f1f" : "#fff";
  const iframe = document.getElementById("card") as HTMLIFrameElement;
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.srcdoc = cardHtml.replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="${CSP}">`);
  await new Promise((r) => (iframe.onload = r));
  const bridge = new AppBridge(null, { name: "harness", version: "0" }, { openLinks: {}, logging: {}, serverTools: {} }, { hostContext: { theme } } as never);
  // the card's own read_result calls: answered from canned pages keyed by offset (like the host forwarding to the server)
  bridge.oncalltool = async (p) => {
    const t = pages?.[String((p.arguments as { offset?: number })?.offset ?? 0)];
    return t ? { content: [{ type: "text", text: t }] } : { content: [{ type: "text", text: "ERROR: no such page" }], isError: true };
  };
  bridge.onsizechange = ({ height }: { height?: number }) => { if (height) iframe.style.height = `${height}px`; };
  const ready = new Promise<void>((r) => (bridge.oninitialized = () => r()));
  await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!));
  await ready;
  await bridge.sendToolResult({ content: [{ type: "text", text }], isError } as never);
};
