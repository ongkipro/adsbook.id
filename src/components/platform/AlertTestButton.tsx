import * as React from "react";
import { toast } from "sonner";
import { Bell } from "lucide-react";
import { Button } from "../ui/button";

/**
 * OBS-4 / T-44: one-click audited operator webhook test on `/platform/health`
 * for `platform_owner`.
 */
export function AlertTestButton({ configured }: { configured: boolean }) {
  const [pending, setPending] = React.useState(false);

  const send = async () => {
    setPending(true);
    try {
      const response = await fetch("/api/platform/health/test-alert", { method: "POST" });
      const payload = (await response.json().catch(() => ({}))) as { success?: boolean; message?: string; error?: string };
      if (!response.ok || !payload.success) {
        toast.error(payload.error ?? "Uji notifikasi gagal dikirim.");
        return;
      }
      toast.success(payload.message ?? "Uji notifikasi terkirim.");
    } catch {
      toast.error("Koneksi terputus. Coba lagi.");
    } finally {
      setPending(false);
    }
  };

  return (
    <Button type="button" variant="outline" size="sm" disabled={pending || !configured} onClick={() => void send()}>
      <Bell aria-hidden="true" />
      {pending ? "Mengirim…" : "Kirim uji notifikasi"}
    </Button>
  );
}
