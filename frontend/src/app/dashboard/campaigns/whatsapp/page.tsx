"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { DashboardHeader } from "@/components/layout/dashboard-sidebar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { useAuthStore } from "@/store/auth";
import {
  crmApi, whatsappTemplatesApi,
  type WhatsAppCampaign, type WACampaignStatus, type WAParamSpec, type WhatsAppTemplate,
  type TemplateComponent, type WACampaignAudience, type WANumberHealth,
} from "@/lib/api";
import {
  Plus, X, Loader2, Pencil, Trash2, Send, Eye, MessageCircle, Users, CheckCheck,
  AlertCircle, Clock, Search, ShieldCheck, RotateCw, ListChecks, ExternalLink, FileText,
  FlaskConical, PauseCircle, Gauge,
} from "lucide-react";

// ─── Constantes ───────────────────────────────────────────────────────────────

const STATUS_CONFIG: Record<WACampaignStatus, { label: string; variant: "default" | "success" | "warning" | "destructive" | "secondary" }> = {
  draft:     { label: "Borrador",   variant: "secondary" },
  scheduled: { label: "Programada", variant: "default" },
  sending:   { label: "Enviando",   variant: "warning" },
  paused:    { label: "Pausada",    variant: "destructive" },
  sent:      { label: "Enviada",    variant: "success" },
  failed:    { label: "Fallida",    variant: "destructive" },
};

const SEGMENT_LABELS: Record<string, string> = {
  all:      "Todos los clientes",
  basic:    "Básico",
  frequent: "Frecuente",
  vip:      "VIP",
  premium:  "Premium",
};

const PARAM_SOURCES: { value: WAParamSpec["source"]; label: string }[] = [
  { value: "nombre",   label: "Nombre del cliente" },
  { value: "empresa",  label: "Empresa del cliente" },
  { value: "segmento", label: "Segmento del cliente" },
  { value: "texto",    label: "Texto fijo…" },
];
const SAMPLE = { nombre: "Ana López", empresa: "ACME", segmento: "VIP" };

const selectCls = "w-full rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-200 focus:border-orange-500 focus:outline-none";

const EMPTY_FORM: Partial<WhatsAppCampaign> = {
  name: "", target_segment: "all", template: null, template_params: {},
};

// ─── Template helpers ─────────────────────────────────────────────────────────

const VAR_RE = /\{\{\s*(\d+)\s*\}\}/g;

function compText(components: TemplateComponent[] | undefined, type: TemplateComponent["type"]) {
  return components?.find((c) => c.type === type)?.text ?? "";
}

function varsOf(text: string): number[] {
  return [...new Set([...text.matchAll(VAR_RE)].map((m) => Number(m[1])))].sort((a, b) => a - b);
}

function templateVars(components: TemplateComponent[] | undefined) {
  return { header: varsOf(compText(components, "HEADER")), body: varsOf(compText(components, "BODY")) };
}

function unsupportedReason(t: WhatsAppTemplate): string {
  for (const c of t.components ?? []) {
    const fmt = (c as { format?: string }).format;
    if (c.type === "HEADER" && fmt && fmt !== "TEXT") return "encabezado multimedia";
    if (c.type === "BUTTONS" && c.buttons?.some((b) => b.type === "URL" && /\{\{/.test(b.url ?? ""))) return "botón con URL variable";
  }
  return "";
}

function sampleValue(spec: WAParamSpec | undefined) {
  if (!spec) return "…";
  if (spec.source === "texto") return spec.value?.trim() || "…";
  return SAMPLE[spec.source];
}

function renderTemplate(components: TemplateComponent[] | undefined, params: WhatsAppCampaign["template_params"] | undefined) {
  const fill = (text: string, part: "header" | "body") =>
    text.replace(VAR_RE, (_, n) => sampleValue(params?.[part]?.[n]));
  return {
    header: fill(compText(components, "HEADER"), "header"),
    body: fill(compText(components, "BODY"), "body"),
    footer: compText(components, "FOOTER"),
    buttons: components?.find((c) => c.type === "BUTTONS")?.buttons ?? [],
  };
}

function missingParams(components: TemplateComponent[] | undefined, params: WhatsAppCampaign["template_params"] | undefined) {
  const vars = templateVars(components);
  return (["header", "body"] as const).some((part) =>
    vars[part].some((n) => {
      const spec = params?.[part]?.[String(n)];
      return !spec || (spec.source === "texto" && !spec.value?.trim());
    }),
  );
}

// ─── WhatsApp bubble preview ──────────────────────────────────────────────────

function TemplateBubble({ components, params }: { components?: TemplateComponent[]; params: WhatsAppCampaign["template_params"] }) {
  const r = renderTemplate(components, params);
  return (
    <div className="max-w-xs rounded-2xl rounded-tl-sm bg-slate-800 p-3 shadow">
      {r.header && <p className="mb-1 text-sm font-semibold text-slate-100">{r.header}</p>}
      <p className="whitespace-pre-wrap text-sm text-slate-100">{r.body || "(sin cuerpo)"}</p>
      {r.footer && <p className="mt-1.5 text-xs text-slate-400">{r.footer}</p>}
      {r.buttons.length > 0 && (
        <div className="mt-2 space-y-1 border-t border-slate-700 pt-2">
          {r.buttons.map((b, i) => (
            <p key={i} className="text-center text-xs font-medium text-sky-400">{b.text}</p>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Audience breakdown ───────────────────────────────────────────────────────

function AudienceBreakdown({ audience, compact = false }: { audience?: WACampaignAudience; compact?: boolean }) {
  if (!audience) return <div className="h-16 animate-pulse rounded-lg bg-slate-900" />;
  const excluded = [
    { n: audience.no_consent, label: "sin consentimiento de WhatsApp" },
    { n: audience.opted_out, label: "dados de baja" },
    { n: audience.no_phone, label: "sin teléfono válido" },
    { n: audience.recently_contacted, label: `con otra campaña en los últimos ${audience.frequency_cap_days} días` },
    { n: audience.already_processed, label: "ya procesados en esta campaña" },
  ].filter((e) => e.n > 0);
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/60 px-3 py-2.5 text-xs">
      <p className="text-slate-300">
        <span className="font-semibold text-slate-100">{audience.total}</span> clientes en el segmento →{" "}
        <span className={`font-bold ${audience.eligible > 0 ? "text-green-400" : "text-red-400"}`}>{audience.eligible} recibirán el mensaje</span>
      </p>
      {excluded.length > 0 && (
        <ul className={`mt-1.5 space-y-0.5 text-slate-500 ${compact ? "" : "pl-1"}`}>
          {excluded.map((e) => <li key={e.label}>· {e.n} {e.label}</li>)}
        </ul>
      )}
      {audience.no_consent > 0 && !compact && (
        <p className="mt-2 text-slate-400">
          Para incluir más clientes, registra su consentimiento de WhatsApp en su ficha de{" "}
          <Link href="/dashboard/customers" className="text-orange-400 underline">Clientes</Link>.
        </p>
      )}
    </div>
  );
}

// ─── Number quality (Meta) ────────────────────────────────────────────────────

const QUALITY: Record<string, { label: string; cls: string; hint: string }> = {
  GREEN:   { label: "Alta",  cls: "bg-green-950/50 text-green-400 border-green-900/60",
             hint: "Tu número tiene buena reputación." },
  YELLOW:  { label: "Media", cls: "bg-yellow-950/50 text-yellow-400 border-yellow-900/60",
             hint: "Meta detectó señales negativas (bloqueos o reportes). Reduce la frecuencia y envía solo a clientes interesados." },
  RED:     { label: "Baja",  cls: "bg-red-950/50 text-red-400 border-red-900/60",
             hint: "Riesgo alto de restricción. No envíes campañas hasta que la calidad mejore." },
  UNKNOWN: { label: "Sin datos", cls: "bg-slate-900 text-slate-400 border-slate-700",
             hint: "Meta aún no tiene datos suficientes de calidad para este número." },
};

function useNumberHealth() {
  const { tokens, organization } = useAuthStore();
  return useQuery({
    queryKey: ["wa-number-health", organization?.id],
    queryFn: () => crmApi.getWANumberHealth(tokens!.access, organization!.id),
    enabled: !!tokens && !!organization,
    staleTime: 5 * 60_000,
  });
}

function NumberHealthBadge({ health }: { health?: WANumberHealth }) {
  if (!health?.available) return null;
  const q = QUALITY[health.quality_rating ?? "UNKNOWN"] ?? QUALITY.UNKNOWN;
  return (
    <div className={`mb-6 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border px-4 py-2.5 text-xs ${q.cls}`}>
      <span className="flex items-center gap-1.5 font-medium"><Gauge className="h-4 w-4" /> Calidad del número: {q.label}</span>
      <span className="text-slate-400">{health.verified_name} · {health.display_phone}</span>
      <span className="text-slate-400">
        Límite diario: {health.daily_limit ? `${health.daily_limit.toLocaleString("es-GT")} contactos nuevos / 24 h` : "sin límite publicado"}
      </span>
      <span className="w-full text-[11px] opacity-80">{q.hint}</span>
    </div>
  );
}

// ─── Readiness notice ─────────────────────────────────────────────────────────

function ReadinessNotice() {
  const { tokens, organization } = useAuthStore();
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: ["wa-campaign-readiness", organization?.id],
    queryFn: () => crmApi.getWACampaignReadiness(tokens!.access, organization!.id),
    enabled: !!tokens && !!organization,
  });
  const sync = useMutation({
    mutationFn: () => whatsappTemplatesApi.syncWhatsAppTemplates(tokens!.access, organization!.id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["wa-campaign-readiness"] });
      queryClient.invalidateQueries({ queryKey: ["wa-templates"] });
      queryClient.invalidateQueries({ queryKey: ["whatsapp-templates"] });
    },
  });
  if (!data) return null;

  let notice: { title: string; text: React.ReactNode } | null = null;
  if (!data.whatsapp_connected) {
    notice = {
      title: "WhatsApp no está conectado",
      text: <>Conecta tu número en <Link href="/dashboard/integrations" className="underline">Integraciones</Link> para poder enviar campañas.</>,
    };
  } else if (data.approved_templates === 0) {
    notice = {
      title: "No tienes plantillas aprobadas por Meta",
      text: (
        <>
          Meta solo permite campañas con plantillas aprobadas.{" "}
          {data.pending_templates > 0
            ? `Tienes ${data.pending_templates} pendiente(s) de aprobación. `
            : <>Crea una en <Link href="/dashboard/whatsapp/plantillas" className="underline">Plantillas</Link>. </>}
          <button onClick={() => sync.mutate()} disabled={sync.isPending} className="font-medium underline disabled:opacity-50">
            {sync.isPending ? "Sincronizando…" : "Sincronizar estado con Meta"}
          </button>
          {sync.isError && <span className="ml-1 text-red-400">{(sync.error as Error).message}</span>}
        </>
      ),
    };
  } else if (data.customers_with_consent === 0) {
    notice = {
      title: "Ningún cliente ha dado su consentimiento",
      text: <>Las campañas solo llegan a clientes con consentimiento de WhatsApp registrado. Márcalo en la ficha de cada cliente en <Link href="/dashboard/customers" className="underline">Clientes</Link>.</>,
    };
  }
  if (!notice) {
    return (
      <div className="mb-6 flex items-center gap-2 rounded-xl border border-green-900/50 bg-green-950/20 px-4 py-2.5 text-xs text-green-400">
        <ShieldCheck className="h-4 w-4 flex-shrink-0" />
        WhatsApp conectado · {data.approved_templates} plantilla(s) aprobada(s) · {data.customers_with_consent} cliente(s) con consentimiento.
        Solo se envía a clientes con consentimiento y como máximo una campaña cada 7 días por cliente.
      </div>
    );
  }
  return (
    <div className="mb-6 flex items-start gap-2 rounded-xl border border-yellow-900/50 bg-yellow-950/20 px-4 py-3">
      <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-yellow-500" />
      <div>
        <p className="text-sm font-medium text-yellow-400">{notice.title}</p>
        <p className="mt-0.5 text-xs text-yellow-600">{notice.text}</p>
      </div>
    </div>
  );
}

// ─── Campaign Card ────────────────────────────────────────────────────────────

function CampaignCard({
  campaign, onEdit, onDelete, onPreview, onSend, onTest, onResume, onResults, isResuming,
}: {
  campaign: WhatsAppCampaign;
  onEdit: () => void;
  onDelete: () => void;
  onPreview: () => void;
  onSend: () => void;
  onTest: () => void;
  onResume: () => void;
  onResults: () => void;
  isResuming: boolean;
}) {
  const cfg = STATUS_CONFIG[campaign.status];
  const [confirmDelete, setConfirmDelete] = useState(false);
  const editable = ["draft", "scheduled", "failed"].includes(campaign.status) && campaign.sent_count === 0;
  const processed = campaign.sent_count + campaign.failed_count;
  const bodyText = compText(campaign.template_detail?.components, "BODY");

  return (
    <Card className="border-slate-800 bg-slate-950 transition-colors hover:border-slate-700">
      <CardContent className="p-5">
        <div className="mb-3 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="truncate font-semibold text-slate-100">{campaign.name}</h3>
            <p className="mt-0.5 truncate text-xs text-slate-500">
              {SEGMENT_LABELS[campaign.target_segment] ?? campaign.target_segment}
              {campaign.template_detail && <> · Plantilla <span className="font-mono">{campaign.template_detail.name}</span></>}
            </p>
          </div>
          <Badge variant={cfg.variant}>{cfg.label}</Badge>
        </div>

        <div className="mb-3 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2">
          {campaign.template_detail ? (
            <p className="line-clamp-3 whitespace-pre-wrap text-xs text-slate-400">{bodyText}</p>
          ) : (
            <p className="text-xs text-amber-400">
              Sin plantilla aprobada{campaign.message_template ? " (campaña antigua de texto libre)" : ""}. Edítala y elige una plantilla para poder enviarla.
            </p>
          )}
        </div>

        <div className="mb-3 grid grid-cols-3 gap-2 text-xs">
          <div className="rounded border border-slate-800 bg-slate-900 px-2 py-1.5 text-center">
            <p className="text-slate-500">Destinatarios</p>
            <p className="font-bold text-slate-200">{campaign.recipient_count}</p>
          </div>
          <div className="rounded border border-slate-800 bg-slate-900 px-2 py-1.5 text-center">
            <p className="text-slate-500">Enviados</p>
            <p className={`font-bold ${campaign.sent_count > 0 ? "text-green-400" : "text-slate-500"}`}>{campaign.sent_count}</p>
          </div>
          <div className="rounded border border-slate-800 bg-slate-900 px-2 py-1.5 text-center">
            <p className="text-slate-500">Fallidos</p>
            <p className={`font-bold ${campaign.failed_count > 0 ? "text-red-400" : "text-slate-500"}`}>{campaign.failed_count}</p>
          </div>
        </div>

        {campaign.status === "sending" && (
          <div className="mb-3">
            <div className="mb-1 flex justify-between text-[11px] text-slate-400">
              <span className="flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" /> Enviando…</span>
              <span>{processed} / {campaign.recipient_count}</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-slate-800">
              <div className="h-full bg-green-600 transition-all"
                style={{ width: `${campaign.recipient_count ? Math.min(100, (processed / campaign.recipient_count) * 100) : 0}%` }} />
            </div>
          </div>
        )}

        {campaign.last_error && (
          <p className="mb-3 flex gap-1.5 rounded border border-red-900/50 bg-red-950/20 px-2 py-1.5 text-xs text-red-400">
            {campaign.status === "paused" && <PauseCircle className="mt-px h-3.5 w-3.5 flex-shrink-0" />}
            <span>{campaign.last_error}</span>
          </p>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="outline" className="h-7 gap-1.5 border-slate-700 text-xs text-slate-400 hover:text-white"
            onClick={onPreview} disabled={!campaign.template_detail}>
            <Eye className="h-3 w-3" /> Vista previa
          </Button>
          {editable && (
            <>
              <Button size="sm" variant="outline" className="h-7 gap-1.5 border-slate-700 text-xs text-slate-400 hover:text-orange-400"
                onClick={onEdit}>
                <Pencil className="h-3 w-3" /> Editar
              </Button>
              <Button size="sm" variant="outline" className="h-7 gap-1.5 border-slate-700 text-xs text-slate-400 hover:text-sky-400"
                disabled={!campaign.template_detail} onClick={onTest}>
                <FlaskConical className="h-3 w-3" /> Prueba
              </Button>
              <Button size="sm" className="h-7 gap-1.5 bg-green-700 text-xs text-white hover:bg-green-600"
                disabled={!campaign.template_detail} onClick={onSend}>
                <Send className="h-3 w-3" /> Enviar
              </Button>
            </>
          )}
          {(campaign.can_resume || campaign.status === "paused") && (
            <Button size="sm" className="h-7 gap-1.5 bg-amber-700 text-xs text-white hover:bg-amber-600"
              disabled={isResuming} onClick={onResume}>
              {isResuming ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCw className="h-3 w-3" />} Reanudar envío
            </Button>
          )}
          {processed > 0 && (
            <Button size="sm" variant="outline" className="h-7 gap-1.5 border-slate-700 text-xs text-slate-400 hover:text-white"
              onClick={onResults}>
              <ListChecks className="h-3 w-3" /> Resultados
            </Button>
          )}
          {campaign.status !== "sending" && (
            !confirmDelete ? (
              <button onClick={() => setConfirmDelete(true)} className="ml-auto text-slate-600 transition-colors hover:text-red-400"
                aria-label="Eliminar campaña">
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            ) : (
              <div className="ml-auto flex items-center gap-1.5">
                <span className="text-xs text-slate-500">¿Eliminar?</span>
                <Button size="sm" className="h-6 bg-red-600 text-xs text-white" onClick={onDelete}>Sí</Button>
                <Button size="sm" variant="outline" className="h-6 border-slate-700 text-xs text-slate-400"
                  onClick={() => setConfirmDelete(false)}>No</Button>
              </div>
            )
          )}
        </div>
      </CardContent>
    </Card>
  );
}

// ─── Campaign Form ────────────────────────────────────────────────────────────

function CampaignForm({
  initial, onSave, onClose, isSaving, error,
}: {
  initial: Partial<WhatsAppCampaign>;
  onSave: (data: Partial<WhatsAppCampaign>) => void;
  onClose: () => void;
  isSaving: boolean;
  error: string | null;
}) {
  const { tokens, organization } = useAuthStore();
  const [form, setForm] = useState<Partial<WhatsAppCampaign>>(initial);

  const { data: templatesData, isLoading: tplLoading } = useQuery({
    queryKey: ["wa-templates", organization?.id],
    queryFn: () => whatsappTemplatesApi.getWhatsAppTemplates(tokens!.access, organization!.id),
    enabled: !!tokens && !!organization,
  });
  const approved = useMemo(
    () => (templatesData?.results ?? []).filter((t) => t.status === "approved"),
    [templatesData],
  );
  const selected = approved.find((t) => t.id === form.template) ?? null;
  const vars = templateVars(selected?.components);

  const { data: audience } = useQuery({
    queryKey: ["wa-audience", organization?.id, form.target_segment],
    queryFn: () => crmApi.getWACampaignAudience(tokens!.access, organization!.id, { segment: form.target_segment ?? "all" }),
    enabled: !!tokens && !!organization,
  });

  const setParam = (part: "header" | "body", n: number, spec: WAParamSpec) =>
    setForm((p) => ({
      ...p,
      template_params: { ...p.template_params, [part]: { ...(p.template_params?.[part] ?? {}), [String(n)]: spec } },
    }));

  const pickTemplate = (id: string) => {
    const t = approved.find((x) => x.id === id);
    // Default mapping: {{1}} → customer name, others → fixed text to fill
    const v = templateVars(t?.components);
    const def = (nums: number[]) =>
      Object.fromEntries(nums.map((n) => [String(n), n === 1 ? { source: "nombre" } : { source: "texto", value: "" }]));
    setForm((p) => ({ ...p, template: id || null, template_params: { header: def(v.header), body: def(v.body) } as WhatsAppCampaign["template_params"] }));
  };

  const canSave = !!form.name?.trim() && !!selected && !unsupportedReason(selected) && !missingParams(selected?.components, form.template_params);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-slate-800 bg-slate-950 p-6 shadow-2xl">
        <div className="mb-5 flex items-center justify-between">
          <h2 className="text-lg font-bold text-slate-100">{initial.id ? "Editar campaña" : "Nueva campaña WhatsApp"}</h2>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-300" aria-label="Cerrar"><X className="h-5 w-5" /></button>
        </div>

        <div className="grid gap-6 md:grid-cols-[1fr_260px]">
          <div className="space-y-4">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-400">Nombre de la campaña *</label>
              <Input value={form.name ?? ""} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                placeholder="Ej: Promoción de verano VIP" />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-400">Segmento objetivo</label>
              <select value={form.target_segment} className={selectCls}
                onChange={(e) => setForm((p) => ({ ...p, target_segment: e.target.value as WhatsAppCampaign["target_segment"] }))}>
                {Object.entries(SEGMENT_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-400">Plantilla aprobada por Meta *</label>
              {tplLoading ? (
                <div className="h-9 animate-pulse rounded-md bg-slate-900" />
              ) : approved.length === 0 ? (
                <p className="rounded-md border border-yellow-900/50 bg-yellow-950/20 px-3 py-2 text-xs text-yellow-500">
                  No hay plantillas aprobadas. Créalas en{" "}
                  <Link href="/dashboard/whatsapp/plantillas" className="underline">Plantillas</Link> y espera la aprobación de Meta.
                </p>
              ) : (
                <select value={form.template ?? ""} onChange={(e) => pickTemplate(e.target.value)} className={selectCls}>
                  <option value="">Selecciona una plantilla…</option>
                  {approved.map((t) => {
                    const reason = unsupportedReason(t);
                    return (
                      <option key={t.id} value={t.id} disabled={!!reason}>
                        {t.name} ({t.language}){reason ? ` — no compatible: ${reason}` : ""}
                      </option>
                    );
                  })}
                </select>
              )}
            </div>

            {selected && (vars.header.length > 0 || vars.body.length > 0) && (
              <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-900/40 p-3">
                <p className="text-xs font-medium text-slate-400">Variables de la plantilla</p>
                {(["header", "body"] as const).flatMap((part) =>
                  vars[part].map((n) => {
                    const spec = form.template_params?.[part]?.[String(n)];
                    return (
                      <div key={`${part}-${n}`} className="flex items-center gap-2">
                        <span className="w-24 flex-shrink-0 font-mono text-xs text-slate-500">
                          {part === "header" ? "Encab." : "Mensaje"} {`{{${n}}}`}
                        </span>
                        <select value={spec?.source ?? ""} className={`${selectCls} py-1.5`}
                          onChange={(e) => setParam(part, n, { source: e.target.value as WAParamSpec["source"], value: spec?.value ?? "" })}>
                          <option value="" disabled>Elegir…</option>
                          {PARAM_SOURCES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                        </select>
                        {spec?.source === "texto" && (
                          <Input className="h-8" value={spec.value ?? ""} placeholder="Texto…"
                            onChange={(e) => setParam(part, n, { source: "texto", value: e.target.value })} />
                        )}
                      </div>
                    );
                  }),
                )}
                <p className="text-[11px] text-slate-500">Si un cliente no tiene nombre o empresa se usa un texto genérico («cliente», «tu empresa»).</p>
              </div>
            )}

            <div>
              <p className="mb-1 text-xs font-medium text-slate-400">Destinatarios</p>
              <AudienceBreakdown audience={audience} />
            </div>
          </div>

          <div>
            <p className="mb-2 text-xs font-medium text-slate-400">Vista previa (ejemplo)</p>
            <div className="rounded-xl bg-[#0b141a] p-3">
              {selected ? (
                <TemplateBubble components={selected.components} params={form.template_params ?? {}} />
              ) : (
                <p className="py-10 text-center text-xs text-slate-500">Elige una plantilla</p>
              )}
            </div>
          </div>
        </div>

        {error && <p className="mt-4 text-xs text-red-400">{error}</p>}

        <div className="mt-6 flex gap-2">
          <Button className="bg-orange-600 text-white hover:bg-orange-500" disabled={!canSave || isSaving}
            onClick={() => onSave({
              name: form.name, target_segment: form.target_segment,
              template: form.template, template_params: form.template_params,
            })}>
            {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Guardar campaña"}
          </Button>
          <Button variant="outline" className="border-slate-700 text-slate-300" onClick={onClose}>Cancelar</Button>
        </div>
      </div>
    </div>
  );
}

// ─── Send confirmation ────────────────────────────────────────────────────────

function SendDialog({ campaign, onClose, onSent }: { campaign: WhatsAppCampaign; onClose: () => void; onSent: () => void }) {
  const { tokens, organization } = useAuthStore();
  const { data: audience } = useQuery({
    queryKey: ["wa-audience-campaign", campaign.id],
    queryFn: () => crmApi.getWACampaignAudience(tokens!.access, organization!.id, { campaign: campaign.id }),
    enabled: !!tokens && !!organization,
    staleTime: 0,
  });
  const send = useMutation({
    mutationFn: () => crmApi.sendWACampaign(tokens!.access, organization!.id, campaign.id),
    onSuccess: onSent,
  });
  const eligible = audience?.eligible ?? 0;
  const { data: health } = useNumberHealth();
  const quality = health?.available ? health.quality_rating : undefined;
  const overLimit = !!health?.daily_limit && eligible > health.daily_limit;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative w-full max-w-md rounded-2xl border border-slate-800 bg-slate-950 p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="flex items-center gap-2 font-bold text-slate-100"><Send className="h-4 w-4 text-green-400" /> Enviar campaña</h3>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-300" aria-label="Cerrar"><X className="h-5 w-5" /></button>
        </div>
        <p className="mb-3 text-sm text-slate-300">
          «{campaign.name}» con la plantilla <span className="font-mono">{campaign.template_detail?.name}</span>.
        </p>
        <AudienceBreakdown audience={audience} compact />
        {quality === "RED" && (
          <p className="mt-3 rounded border border-red-900/50 bg-red-950/20 px-2 py-1.5 text-xs text-red-400">
            La calidad de tu número es BAJA. Enviar ahora puede provocar que Meta lo restrinja. Recomendamos esperar.
          </p>
        )}
        {quality === "YELLOW" && (
          <p className="mt-3 rounded border border-yellow-900/50 bg-yellow-950/20 px-2 py-1.5 text-xs text-yellow-400">
            La calidad de tu número es MEDIA. Considera un segmento más pequeño y con más interés.
          </p>
        )}
        {overLimit && (
          <p className="mt-3 rounded border border-yellow-900/50 bg-yellow-950/20 px-2 py-1.5 text-xs text-yellow-400">
            Tu límite actual de Meta es {health!.daily_limit!.toLocaleString("es-GT")} contactos nuevos cada 24 h; los que lo superen fallarán.
          </p>
        )}
        <p className="mt-3 text-xs text-slate-500">
          Meta cobra cada mensaje de plantilla según su categoría. El envío no se puede deshacer.
          Si fallan demasiados mensajes, la campaña se pausará sola para proteger tu número.
        </p>
        {send.isError && <p className="mt-3 text-xs text-red-400">{(send.error as Error).message}</p>}
        <div className="mt-5 flex gap-2">
          <Button className="gap-1.5 bg-green-700 text-white hover:bg-green-600"
            disabled={!audience || eligible === 0 || send.isPending} onClick={() => send.mutate()}>
            {send.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            {eligible > 0 ? `Enviar a ${eligible} cliente${eligible === 1 ? "" : "s"}` : "Nadie cumple los requisitos"}
          </Button>
          <Button variant="outline" className="border-slate-700 text-slate-300" onClick={onClose}>Cancelar</Button>
        </div>
      </div>
    </div>
  );
}

// ─── Test send ────────────────────────────────────────────────────────────────

const TEST_PHONE_KEY = "optimiza-wa-test-phone";

function TestDialog({ campaign, onClose }: { campaign: WhatsAppCampaign; onClose: () => void }) {
  const { tokens, organization } = useAuthStore();
  const [phone, setPhone] = useState(() =>
    typeof window === "undefined" ? "" : window.localStorage.getItem(TEST_PHONE_KEY) ?? "");
  const test = useMutation({
    mutationFn: () => crmApi.testWACampaign(tokens!.access, organization!.id, campaign.id, phone),
    onSuccess: () => window.localStorage.setItem(TEST_PHONE_KEY, phone),
  });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-950 p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="flex items-center gap-2 font-bold text-slate-100"><FlaskConical className="h-4 w-4 text-sky-400" /> Envío de prueba</h3>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-300" aria-label="Cerrar"><X className="h-5 w-5" /></button>
        </div>
        <p className="mb-3 text-xs text-slate-400">
          Envía «{campaign.name}» solo a tu número para ver cómo llega. No cuenta para la campaña ni para el límite de frecuencia.
        </p>
        <label className="mb-1 block text-xs font-medium text-slate-400">Tu número de WhatsApp</label>
        <Input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+502 5555 0000" />
        {test.isSuccess && <p className="mt-3 text-xs text-green-400">Enviado. Revisa tu WhatsApp en unos segundos.</p>}
        {test.isError && <p className="mt-3 text-xs text-red-400">{(test.error as Error).message}</p>}
        <div className="mt-5 flex gap-2">
          <Button className="gap-1.5 bg-sky-700 text-white hover:bg-sky-600" disabled={!phone.trim() || test.isPending}
            onClick={() => test.mutate()}>
            {test.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} Enviar prueba
          </Button>
          <Button variant="outline" className="border-slate-700 text-slate-300" onClick={onClose}>Cerrar</Button>
        </div>
      </div>
    </div>
  );
}

// ─── Results modal ────────────────────────────────────────────────────────────

function ResultsModal({ campaign, onClose }: { campaign: WhatsAppCampaign; onClose: () => void }) {
  const { tokens, organization } = useAuthStore();
  const { data = [], isLoading } = useQuery({
    queryKey: ["wa-campaign-results", campaign.id],
    queryFn: () => crmApi.getWACampaignResults(tokens!.access, organization!.id, campaign.id),
    enabled: !!tokens && !!organization,
  });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-800 bg-slate-950 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <h3 className="font-bold text-slate-100">Resultados · {campaign.name}</h3>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-300" aria-label="Cerrar"><X className="h-5 w-5" /></button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {isLoading ? (
            <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-slate-500" /></div>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-slate-950 text-slate-500">
                <tr><th className="px-6 py-2">Cliente</th><th className="px-2 py-2">Teléfono</th><th className="px-2 py-2">Estado</th><th className="px-6 py-2">Detalle</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {data.map((r, i) => (
                  <tr key={i}>
                    <td className="px-6 py-2 text-slate-200">{r.customer}</td>
                    <td className="px-2 py-2 font-mono text-slate-400">+{r.phone}</td>
                    <td className="px-2 py-2">
                      {r.status === "sent"
                        ? <span className="text-green-400">Enviado</span>
                        : <span className="text-red-400">Fallido</span>}
                    </td>
                    <td className="px-6 py-2 text-slate-500">{r.error || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Preview Modal ────────────────────────────────────────────────────────────

function PreviewModal({ rendered, recipient, onClose }: {
  rendered: string;
  recipient: { name: string; phone: string; segment: string } | null;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-950 p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="flex items-center gap-2 font-bold text-slate-100">
            <MessageCircle className="h-4 w-4 text-green-400" /> Vista previa
          </h3>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-300" aria-label="Cerrar"><X className="h-5 w-5" /></button>
        </div>
        {recipient && (
          <div className="mb-3 text-xs text-slate-500">
            Ejemplo para: <span className="text-slate-300">{recipient.name}</span> · {recipient.phone}
          </div>
        )}
        <div className="rounded-2xl rounded-tl-sm bg-slate-800 p-4">
          <p className="whitespace-pre-wrap text-sm text-slate-100">{rendered}</p>
        </div>
        {!recipient && (
          <p className="mt-3 text-center text-xs text-slate-500">No hay clientes en este segmento; se muestran valores genéricos.</p>
        )}
      </div>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function WhatsAppCampaignsPage() {
  const { tokens, organization } = useAuthStore();
  const queryClient = useQueryClient();
  const [search, setSearch]       = useState("");
  const [statusFilter, setStatus] = useState("");
  const [showForm, setShowForm]   = useState(false);
  const [editing, setEditing]     = useState<WhatsAppCampaign | null>(null);
  const [sending, setSending]     = useState<WhatsAppCampaign | null>(null);
  const [results, setResults]     = useState<WhatsAppCampaign | null>(null);
  const [testing, setTesting]     = useState<WhatsAppCampaign | null>(null);
  const { data: health } = useNumberHealth();
  const [preview, setPreview]     = useState<{ rendered: string; recipient: { name: string; phone: string; segment: string } | null } | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["wa-campaigns", search, statusFilter],
    queryFn: () => {
      const qs = new URLSearchParams();
      if (search)       qs.set("search", search);
      if (statusFilter) qs.set("status", statusFilter);
      const q = qs.toString();
      return crmApi.getWACampaigns(tokens!.access, organization!.id, q || undefined);
    },
    enabled: !!tokens && !!organization,
    // Live progress while a campaign is being sent
    refetchInterval: (query) =>
      query.state.data?.results?.some((c) => c.status === "sending") ? 3000 : false,
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["wa-campaigns"] });
    queryClient.invalidateQueries({ queryKey: ["wa-audience"] });
  };

  const createMutation = useMutation({
    mutationFn: (d: Partial<WhatsAppCampaign>) => crmApi.createWACampaign(tokens!.access, organization!.id, d),
    onSuccess: () => { invalidate(); setShowForm(false); },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Partial<WhatsAppCampaign> }) =>
      crmApi.updateWACampaign(tokens!.access, organization!.id, id, data),
    onSuccess: () => { invalidate(); setEditing(null); setShowForm(false); },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => crmApi.deleteWACampaign(tokens!.access, organization!.id, id),
    onSuccess: invalidate,
  });

  const resumeMutation = useMutation({
    mutationFn: (id: string) => crmApi.resumeWACampaign(tokens!.access, organization!.id, id),
    onSuccess: invalidate,
  });

  const previewMutation = useMutation({
    mutationFn: (id: string) => crmApi.previewWACampaign(tokens!.access, organization!.id, id),
    onSuccess: (d) => setPreview(d),
  });

  const campaigns = data?.results ?? [];
  const stats = {
    total:    campaigns.length,
    sent:     campaigns.filter((c) => c.status === "sent").length,
    draft:    campaigns.filter((c) => c.status === "draft").length,
    contacts: campaigns.reduce((s, c) => s + c.sent_count, 0),
  };
  const formError = (createMutation.error ?? updateMutation.error) as Error | null;
  const actionError = (resumeMutation.error ?? previewMutation.error ?? deleteMutation.error) as Error | null;

  return (
    <>
      <DashboardHeader title="Campañas WhatsApp" />
      <div className="flex-1 overflow-y-auto p-4 sm:p-6">

        <ReadinessNotice />
        <NumberHealthBadge health={health} />

        <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            { label: "Total campañas", value: stats.total,    icon: MessageCircle, color: "text-blue-400" },
            { label: "Enviadas",       value: stats.sent,     icon: CheckCheck,    color: "text-green-400" },
            { label: "Borradores",     value: stats.draft,    icon: Clock,         color: "text-slate-400" },
            { label: "Msgs enviados",  value: stats.contacts, icon: Users,         color: "text-orange-400" },
          ].map(({ label, value, icon: Icon, color }) => (
            <div key={label} className="rounded-xl border border-slate-800 bg-slate-950 p-4">
              <div className="mb-1 flex items-center gap-2">
                <Icon className={`h-4 w-4 ${color}`} />
                <span className="text-xs text-slate-500">{label}</span>
              </div>
              <p className={`text-2xl font-bold ${color}`}>{value}</p>
            </div>
          ))}
        </div>

        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input className="w-full pl-9 sm:w-52" placeholder="Buscar campañas..." value={search}
                onChange={(e) => setSearch(e.target.value)} />
            </div>
            <select value={statusFilter} onChange={(e) => setStatus(e.target.value)}
              className="rounded-xl border border-slate-700 bg-slate-900 px-3 py-2.5 text-sm text-slate-300">
              <option value="">Todos los estados</option>
              {Object.entries(STATUS_CONFIG).map(([v, { label }]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <Link href="/dashboard/whatsapp/plantillas"
              className="flex items-center gap-1.5 rounded-md border border-slate-700 px-3 py-2 text-sm text-slate-300 hover:bg-slate-800">
              <FileText className="h-4 w-4" /> Plantillas <ExternalLink className="h-3 w-3" />
            </Link>
            <Button onClick={() => { setEditing(null); setShowForm(true); }} className="gap-2 bg-orange-600 text-white hover:bg-orange-500">
              <Plus className="h-4 w-4" /> Nueva campaña
            </Button>
          </div>
        </div>

        {actionError && <p className="mb-4 text-xs text-red-400">{actionError.message}</p>}

        {isLoading ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[1, 2, 3].map((i) => <div key={i} className="h-56 animate-pulse rounded-xl border border-slate-800 bg-slate-950" />)}
          </div>
        ) : campaigns.length === 0 ? (
          <div className="py-20 text-center">
            <MessageCircle className="mx-auto mb-3 h-12 w-12 text-slate-700" />
            <p className="font-medium text-slate-400">Sin campañas de WhatsApp</p>
            <p className="mt-1 text-sm text-slate-400">Crea tu primera campaña para llegar a tus clientes</p>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {campaigns.map((c) => (
              <CampaignCard key={c.id} campaign={c}
                onEdit={() => { setEditing(c); setShowForm(true); }}
                onDelete={() => deleteMutation.mutate(c.id)}
                onPreview={() => previewMutation.mutate(c.id)}
                onSend={() => setSending(c)}
                onTest={() => setTesting(c)}
                onResume={() => resumeMutation.mutate(c.id)}
                onResults={() => setResults(c)}
                isResuming={resumeMutation.isPending && resumeMutation.variables === c.id}
              />
            ))}
          </div>
        )}
      </div>

      {showForm && (
        <CampaignForm
          initial={editing ?? EMPTY_FORM}
          error={formError?.message ?? null}
          onClose={() => { setShowForm(false); setEditing(null); createMutation.reset(); updateMutation.reset(); }}
          isSaving={createMutation.isPending || updateMutation.isPending}
          onSave={(d) => (editing ? updateMutation.mutate({ id: editing.id, data: d }) : createMutation.mutate(d))}
        />
      )}

      {sending && (
        <SendDialog campaign={sending} onClose={() => setSending(null)}
          onSent={() => { setSending(null); invalidate(); }} />
      )}

      {results && <ResultsModal campaign={results} onClose={() => setResults(null)} />}

      {testing && <TestDialog campaign={testing} onClose={() => setTesting(null)} />}

      {preview && (
        <PreviewModal rendered={preview.rendered} recipient={preview.recipient} onClose={() => setPreview(null)} />
      )}
    </>
  );
}
