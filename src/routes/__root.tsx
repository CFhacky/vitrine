import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { CabinetNotifications } from "../components/cabinet/notifications";
import appCss from "../styles.css?url";

const APP_NAME = "Vitrine";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: APP_NAME },
      { name: "description", content: "A private cabinet for manga chapters gathered from public pages." },
      { name: "theme-color", content: "#e4e6ea" },
    ],
    links: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "stylesheet", href: appCss },
    ],
  }),
  component: () => (
    <html lang="en" className="antialiased" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        <Outlet />
        <CabinetNotifications />
        <Scripts />
      </body>
    </html>
  ),
});
