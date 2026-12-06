import type { ReactNode } from "react";
import "./globals.css";

export const metadata = { title: "Tether", description: "Durable execution for LLM agents" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="top">
          <a href="/" className="brand">
            Tether
          </a>
          <span className="muted">durable execution for LLM agents</span>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
