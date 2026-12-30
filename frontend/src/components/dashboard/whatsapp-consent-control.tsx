"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, MessageCircle, ShieldCheck, ShieldOff } from "lucide-react";
import { crmApi, type Customer, type Lead, type WhatsAppConsent } from "@/lib/api";
import { useAuthStore } from "@/store/auth";

const SOURCE_LABELS: Record<string, string> = {
  manual:   "registro manual",
  web_form: "formulario web",
  chat:     "conversación de WhatsApp",
  import:   "importación CSV",
};

function fmt(date: string | null | undefined) {
  return date ? new Date(date).toLocaleDateString("es-GT", { day: "numeric", month: "short", year: "numeric" }) : "";
}

/**
 * WhatsApp marketing consent (Meta policy) for a Lead or Customer.
 * Granting it requires an explicit confirmation and records date, source and user.
 * Render with `key={record.id}`: it keeps the latest server state locally.
 */
export function WhatsAppConsentControl<T extends (Lead | Customer)>({
  kind,
  record,
  onUpdated,
}: {
  kind: "lead" | "customer";
  record: T & Partial<WhatsAppConsent>;
  onUpdated?: (updated: T) => void;
}) {
  const { tokens, organization } = useAuthStore();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [current, setCurrent] = useState<Partial<WhatsAppConsent>>(record);

  const mutation = useMutation({
    mutationFn: (value: boolean): Promise<Lead | Customer> => {
      const data = { whatsapp_opt_in: value, ...(value ? { whatsapp_opt_in_source: "manual" as const } : {}) };
      return kind === "lead"
        ? crmApi.updateLead(tokens!.access, organization!.id, record.id, data)
        : crmApi.updateCustomer(tokens!.access, organization!.id, record.id, data);
    },
    onSuccess: (updated) => {
      setConfirming(false);
      setCurrent(updated as Partial<WhatsAppConsent>);
      queryClient.invalidateQueries({ queryKey: [kind === "lead" ? "leads" : "customers"] });
      queryClient.invalidateQueries({ queryKey: ["wa-audience"] });
      queryClient.invalidateQueries({ queryKey: ["wa-campaign-readiness"] });
      onUpdated?.(updated as T);
    },
  });

  const optedIn = !!current.whatsapp_opt_in;
  const optedOut = !optedIn && !!current.whatsapp_opt_out_at;

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/50 p-3">
      <div className="flex items-start gap-2.5">
        <MessageCircle className={`mt-0.5 h-4 w-4 flex-shrink-0 ${optedIn ? "text-green-400" : "text-slate-500"}`} />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-slate-200">Campañas de WhatsApp</p>
          {optedIn ? (
            <p className="mt-0.5 text-[11px] text-green-400">
              Con consentimiento desde el {fmt(current.whatsapp_opt_in_at)}
              {current.whatsapp_opt_in_source ? ` · ${SOURCE_LABELS[current.whatsapp_opt_in_source] ?? current.whatsapp_opt_in_source}` : ""}
              {current.whatsapp_opt_in_by_name ? ` · por ${current.whatsapp_opt_in_by_name}` : ""}
            </p>
          ) : optedOut ? (
            <p className="mt-0.5 text-[11px] text-red-400">Se dio de baja el {fmt(current.whatsapp_opt_out_at)}. No recibirá campañas.</p>
          ) : (
            <p className="mt-0.5 text-[11px] text-slate-500">Sin consentimiento: no recibirá campañas de WhatsApp.</p>
          )}
        </div>
        {!confirming && (
          optedIn ? (
            <button
              onClick={() => mutation.mutate(false)}
              disabled={mutation.isPending}
              className="flex flex-shrink-0 items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-400 transition-colors hover:border-red-500/50 hover:text-red-400 disabled:opacity-50"
            >
              {mutation.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <ShieldOff className="h-3 w-3" />}
              Dar de baja
            </button>
          ) : (
            <button
              onClick={() => setConfirming(true)}
              className="flex flex-shrink-0 items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-300 transition-colors hover:border-green-500/50 hover:text-green-400"
            >
              <ShieldCheck className="h-3 w-3" />
              Registrar consentimiento
            </button>
          )
        )}
      </div>

      {confirming && (
        <div className="mt-2.5 rounded-md border border-green-900/50 bg-green-950/20 p-2.5">
          <p className="text-[11px] text-slate-300">
            Confirmo que este contacto <strong>aceptó expresamente</strong> recibir mensajes de mi empresa por WhatsApp
            {optedOut ? " y que volvió a autorizarlo después de darse de baja" : ""}.
          </p>
          <div className="mt-2 flex gap-2">
            <button
              onClick={() => mutation.mutate(true)}
              disabled={mutation.isPending}
              className="flex items-center gap-1 rounded-md bg-green-700 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-green-600 disabled:opacity-50"
            >
              {mutation.isPending && <Loader2 className="h-3 w-3 animate-spin" />} Confirmar
            </button>
            <button onClick={() => setConfirming(false)} className="rounded-md px-2.5 py-1 text-[11px] text-slate-400 hover:bg-slate-800">
              Cancelar
            </button>
          </div>
        </div>
      )}
      {mutation.isError && <p className="mt-2 text-[11px] text-red-400">{(mutation.error as Error).message}</p>}
    </div>
  );
}
