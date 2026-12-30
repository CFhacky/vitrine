import { Toaster } from "sonner";

export function CabinetNotifications() {
  return (
    <Toaster
      theme="light"
      position="bottom-center"
      toastOptions={{
        style: {
          background: "var(--color-surface)",
          color: "var(--color-fg)",
          border: "1px solid var(--color-line)",
        },
      }}
    />
  );
}
