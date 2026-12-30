"use client";

import { useState, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { DashboardHeader } from "@/components/layout/dashboard-sidebar";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Search, Send, Phone, X, Plus, Tag, Clock,
  MessageCircle, Loader2, WifiOff,
  ExternalLink, UserPlus, CheckCircle2, ChevronRight, Link2, UserCheck, Users,
} from "lucide-react";
import { integrationsApi } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { FeatureGate } from "@/components/dashboard/feature-gate";
import Link from "next/link";
import { crmRecordHref } from "@/lib/whatsapp-conversations";
import {
  CreateLeadModal, LinkContactModal, WaAvatar, WhatsAppChat, useWhatsAppConversations,
} from "@/components/dashboard/whatsapp-chat";

// ─── Tab navigation ───────────────────────────────────────────────────────────

function WhatsAppTabs() {
  const pathname = usePathname();
  const tabs = [
    { label: "Conversaciones", href: "/dashboard/whatsapp" },
    { label: "Plantillas",     href: "/dashboard/whatsapp/plantillas" },
  ];
  return (
    <nav className="flex border-b border-slate-800 bg-slate-950 px-4">
      {tabs.map((tab) => {
        const active = pathname === tab.href;
        return (
          <Link
            key={tab.href}
            href={tab.href}
            className={`-mb-px border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${
              active
                ? "border-orange-500 text-orange-400"
                : "border-transparent text-slate-400 hover:text-slate-200"
            }`}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}

// ─── Not-connected card ───────────────────────────────────────────────────────

function NotConnectedCard() {
  return (
    <div className="mx-4 my-3 flex items-start gap-3 rounded-xl border border-slate-700 bg-slate-900 px-4 py-3.5">
      <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-slate-800">
        <WifiOff className="h-4 w-4 text-slate-400" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="text-sm font-semibold text-slate-200">WhatsApp no está conectado</p>
        <p className="text-xs text-slate-400">
          Conecta tu integración de WhatsApp Business para gestionar conversaciones y plantillas.
        </p>
      </div>
      <Link
        href="/dashboard/integrations"
        className="flex flex-shrink-0 items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700"
      >
        Ir a Integraciones
        <ExternalLink className="h-3 w-3" />
      </Link>
    </div>
  );
}

// ─── Empty state ──────────────────────────────────────────────────────────────

function EmptyState({ isConnected }: { isConnected: boolean }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <div className="flex h-14 w-14 items-center justify-center rounded-full bg-slate-800">
        <MessageCircle className="h-7 w-7 text-slate-400" />
      </div>
      <p className="text-sm font-semibold text-slate-300">
        {isConnected ? "Sin conversaciones aún" : "WhatsApp no conectado"}
      </p>
      <p className="max-w-xs text-xs text-slate-500">
        {isConnected
          ? "Cuando alguien te escriba por WhatsApp aparecerá aquí."
          : "Conecta tu número de WhatsApp Business para ver mensajes."}
      </p>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function WhatsAppPage() {
  const { tokens, organization } = useAuthStore();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [showNewMessage, setShowNewMessage] = useState(false);
  const [newPhone, setNewPhone] = useState("");
  const [newBody, setNewBody] = useState("");
  const [mobileChatOpen, setMobileChatOpen] = useState(false);
  const [showCreateLead, setShowCreateLead] = useState(false);
  const [showLink, setShowLink] = useState(false);
  const queryClient = useQueryClient();
  const refreshContacts = () => queryClient.invalidateQueries({ queryKey: ["whatsapp-contacts"] });
  const [leadCreatedId, setLeadCreatedId] = useState<string | null>(null);

  const authReady = !!tokens && !!organization;
  const orgId = organization?.id ? String(organization.id) : "";

  // ── Integrations ────────────────────────────────────────────────────────────
  const { data: integrations } = useQuery({
    queryKey: ["integrations", orgId],
    queryFn: () => integrationsApi.getAll(tokens!.access, orgId),
    enabled: authReady,
  });
  const isConnected = integrations?.results?.some(
    (i: { channel_type: string; status: string }) => i.channel_type === "whatsapp" && i.status === "connected"
  ) ?? false;

  // ── WhatsApp conversations (messages + CRM names) ────────────────────────────
  const { messages: messagesData, conversations, isLoading: msgsLoading } = useWhatsAppConversations();

  // Default to the most recent conversation when nothing is selected
  const selected =
    conversations.find((c) => c.id === selectedId) ?? (selectedId ? null : conversations[0] ?? null);

  const handleSelectConversation = (id: string) => {
    setSelectedId(id);
    setMobileChatOpen(true);
    setLeadCreatedId(null);
  };

  const q = search.toLowerCase();
  const filtered = conversations.filter(
    (c) =>
      c.contact_name.toLowerCase().includes(q) ||
      (c.profile_name ?? "").toLowerCase().includes(q) ||
      c.phone.includes(search)
  );

  const statsToday = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    const todayMsgs = (messagesData ?? []).filter((m) => m.received_at.startsWith(today));
    return {
      received: todayMsgs.filter((m) => m.direction === "inbound").length,
      sent:     todayMsgs.filter((m) => m.direction === "outbound").length,
    };
  }, [messagesData]);

  return (
    <FeatureGate
      minPlan="pro"
      featureName="WhatsApp"
      featureDescription="Conecta tu número de WhatsApp Business y gestiona todas las conversaciones con leads y clientes directamente desde el CRM."
      highlights={["Bandeja unificada de WhatsApp", "Respuestas rápidas y plantillas", "Historial de conversaciones en el CRM", "Asignación de chats a agentes"]}
    >
      <div className="flex h-screen flex-col overflow-hidden">
        <DashboardHeader title="WhatsApp" />
        <WhatsAppTabs />

        {!isConnected && integrations && <NotConnectedCard />}

        <div className="flex flex-1 overflow-hidden">

          {/* ── Col 1: Conversation list ──────────────────────────────────── */}
          <div className={`flex flex-col overflow-hidden border-r border-slate-800 bg-slate-950 ${mobileChatOpen ? "hidden lg:flex lg:w-[320px] lg:flex-shrink-0" : "flex-1 lg:w-[320px] lg:flex-none"}`}>

            <div className="flex items-center gap-2 border-b border-slate-800 px-3 py-3">
              <div className="relative flex-1">
                <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Buscar contacto..."
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 py-1.5 pl-8 pr-3 text-sm text-slate-200 placeholder-slate-400 focus:border-green-400 focus:outline-none"
                />
              </div>
              <button
                onClick={() => setShowNewMessage(true)}
                className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-green-600 text-white hover:bg-green-500"
                aria-label="Nuevo mensaje"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>

            {msgsLoading ? (
              <div className="flex flex-1 items-center justify-center">
                <Loader2 className="h-5 w-5 animate-spin text-slate-500" />
              </div>
            ) : filtered.length === 0 ? (
              <EmptyState isConnected={isConnected} />
            ) : (
              <ul className="flex-1 divide-y divide-slate-800/60 overflow-y-auto">
                {filtered.map((conv) => {
                  const unread = conv.unread > 0;
                  return (
                    <li key={conv.id}>
                      <button
                        onClick={() => handleSelectConversation(conv.id)}
                        className={`flex w-full items-start gap-3 px-3 py-3 text-left transition-colors hover:bg-slate-900 ${
                          selected?.id === conv.id ? "bg-green-950/30" : ""
                        }`}
                      >
                        <WaAvatar initials={conv.avatar_initials} color={conv.avatar_color} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1">
                            <span className={`truncate text-sm ${unread ? "font-semibold text-slate-100" : "font-medium text-slate-200"}`}>
                              {conv.contact_name}
                            </span>
                            <span className={`flex-shrink-0 text-xs ${unread ? "text-green-500" : "text-slate-400"}`}>{conv.last_time}</span>
                          </div>
                          <div className="mt-0.5 flex items-center justify-between gap-1">
                            <p className={`truncate text-xs ${unread ? "text-slate-300" : "text-slate-500"}`}>
                              {conv.last_direction === "outbound" && <span className="text-slate-500">Tú: </span>}
                              {conv.last_message}
                            </p>
                            {unread && (
                              <span className="flex h-5 min-w-5 flex-shrink-0 items-center justify-center rounded-full bg-green-600 px-1.5 text-[10px] font-bold text-white">
                                {conv.unread}
                              </span>
                            )}
                          </div>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* ── Col 2: Chat ───────────────────────────────────────────────── */}
          <div className={`flex flex-col overflow-hidden bg-slate-900 ${mobileChatOpen ? "flex-1" : "hidden lg:flex lg:flex-1"}`}>
            <button
              onClick={() => setMobileChatOpen(false)}
              className="flex items-center gap-2 border-b border-slate-800 bg-slate-950 px-4 py-2 text-sm text-slate-400 hover:text-slate-200 lg:hidden"
            >
              ← Volver
            </button>

            {!selected ? (
              <div className="flex flex-1 items-center justify-center">
                <p className="text-sm text-slate-500">Selecciona una conversación</p>
              </div>
            ) : (
              <WhatsAppChat
                key={selected.id}
                conv={selected}
                onDeleted={() => { setSelectedId(null); setMobileChatOpen(false); }}
                onLeadCreated={setLeadCreatedId}
              />
            )}
          </div>

          {/* ── Col 3: Contact info ───────────────────────────────────────── */}
          {selected && (
            <div className="hidden w-[280px] flex-shrink-0 flex-col overflow-y-auto border-l border-slate-800 bg-slate-950 xl:flex">

              <div className="flex flex-col items-center gap-2 border-b border-slate-800 px-4 py-5">
                <WaAvatar initials={selected.avatar_initials} color={selected.avatar_color} size="lg" />
                <div className="text-center">
                  <p className="font-semibold text-slate-100">{selected.contact_name}</p>
                  {selected.profile_name && selected.profile_name !== selected.contact_name && (
                    <p className="text-xs italic text-slate-400">~{selected.profile_name}</p>
                  )}
                  <p className="text-xs text-slate-500">{selected.phone}</p>
                </div>
                <Badge className="bg-green-950/40 text-xs text-green-400">WhatsApp</Badge>
              </div>

              <div className="border-b border-slate-800 px-4 py-4">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Vinculación CRM</p>
                {selected.crm ? (
                  <Link
                    href={crmRecordHref(selected.crm)}
                    className="flex w-full items-center gap-2 rounded-lg border border-green-700/50 bg-green-950/30 px-3 py-2 text-sm text-green-400 transition-colors hover:bg-green-950/50"
                  >
                    {selected.crm.kind === "customer" ? <UserCheck className="h-4 w-4 flex-shrink-0" /> : <Users className="h-4 w-4 flex-shrink-0" />}
                    <span className="flex-1 truncate">
                      {selected.crm.kind === "customer" ? "Cliente" : "Lead"}: {selected.crm.name}
                    </span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Link>
                ) : (
                  <div className="space-y-2">
                    <button
                      onClick={() => setShowCreateLead(true)}
                      className="flex w-full items-center gap-2 rounded-lg border border-dashed border-slate-700 px-3 py-2 text-sm text-slate-400 transition-colors hover:border-orange-400 hover:text-orange-500"
                    >
                      <UserPlus className="h-4 w-4" />
                      Crear Lead desde este chat
                    </button>
                    <button
                      onClick={() => setShowLink(true)}
                      className="flex w-full items-center gap-2 rounded-lg border border-dashed border-slate-700 px-3 py-2 text-sm text-slate-400 transition-colors hover:border-slate-500 hover:text-slate-200"
                    >
                      <Link2 className="h-4 w-4" />
                      Vincular a lead/cliente existente
                    </button>
                  </div>
                )}
              </div>

              <div className="border-b border-slate-800 px-4 py-4">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Información</p>
                <ul className="space-y-2 text-sm">
                  <li className="flex items-center gap-2 text-slate-400">
                    <Tag className="h-3.5 w-3.5 text-slate-400" />
                    <span>Sin etiquetas</span>
                  </li>
                  <li className="flex items-center gap-2 text-slate-400">
                    <Clock className="h-3.5 w-3.5 text-slate-400" />
                    <span>Último mensaje: {selected.last_time}</span>
                  </li>
                  <li className="flex items-center gap-2 text-slate-400">
                    <MessageCircle className="h-3.5 w-3.5 text-slate-400" />
                    <span>{selected.messages.length} mensajes en el hilo</span>
                  </li>
                </ul>
              </div>

              <div className="px-4 py-4">
                <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  Actividad del canal (hoy)
                </p>
                <ul className="space-y-2">
                  {[
                    { label: "Recibidos", value: statsToday.received, color: "text-green-400" },
                    { label: "Enviados",  value: statsToday.sent,     color: "text-slate-300" },
                  ].map(({ label, value, color }) => (
                    <li key={label} className="flex items-center justify-between text-sm">
                      <span className="text-slate-500">{label}</span>
                      <span className={`font-semibold ${color}`}>{value}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </div>

        {/* ── New message modal ──────────────────────────────────────────── */}
        {showNewMessage && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={() => setShowNewMessage(false)} />
            <div className="relative z-10 w-full max-w-md rounded-2xl border border-slate-800 bg-slate-950 shadow-2xl">
              <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
                <div className="flex items-center gap-2">
                  <div className="flex h-8 w-8 items-center justify-center rounded-full bg-green-600">
                    <MessageCircle className="h-4 w-4 text-white" />
                  </div>
                  <h3 className="font-semibold text-slate-100">Nuevo mensaje</h3>
                </div>
                <button onClick={() => setShowNewMessage(false)} className="rounded-full p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="space-y-4 p-5">
                <p className="rounded-lg border border-amber-800/40 bg-amber-950/20 px-3 py-2 text-xs text-slate-400">
                  WhatsApp solo permite iniciar conversaciones con plantillas aprobadas. Ve a{" "}
                  <Link href="/dashboard/whatsapp/plantillas" className="text-orange-400 underline">Plantillas</Link>{" "}
                  para usar una.
                </p>
                <div>
                  <label className="mb-1.5 block text-sm font-medium text-slate-400">Número de WhatsApp</label>
                  <div className="relative">
                    <Phone className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    <input
                      value={newPhone}
                      onChange={(e) => setNewPhone(e.target.value)}
                      placeholder="+502 5555 0000"
                      className="w-full rounded-lg border border-slate-700 bg-slate-900 py-2.5 pl-9 pr-3 text-sm text-slate-200 placeholder-slate-500 focus:border-green-400 focus:outline-none focus:ring-1 focus:ring-green-400/30"
                    />
                  </div>
                </div>
                <div>
                  <label className="mb-1.5 block text-sm font-medium text-slate-400">Mensaje</label>
                  <textarea
                    value={newBody}
                    onChange={(e) => setNewBody(e.target.value)}
                    placeholder="Escribe tu mensaje..."
                    rows={4}
                    className="w-full resize-none rounded-lg border border-slate-700 bg-slate-900 px-3 py-2.5 text-sm text-slate-200 placeholder-slate-500 focus:border-green-400 focus:outline-none focus:ring-1 focus:ring-green-400/30"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 border-t border-slate-800 px-5 py-4">
                <Button variant="ghost" size="sm" onClick={() => setShowNewMessage(false)}>Cancelar</Button>
                <Button
                  size="sm"
                  disabled={!newPhone.trim() || !newBody.trim()}
                  onClick={() => {
                    setShowNewMessage(false);
                    setNewPhone("");
                    setNewBody("");
                  }}
                  className="gap-1.5 bg-green-600 hover:bg-green-500"
                >
                  <Send className="h-3.5 w-3.5" />
                  Enviar mensaje
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ── Create Lead Modal (from contact panel) ─────────────────────── */}
      {showCreateLead && selected && (
        <CreateLeadModal
          conversation={selected}
          onClose={() => setShowCreateLead(false)}
          onSuccess={(id) => {
            setLeadCreatedId(id);
            setShowCreateLead(false);
            refreshContacts();
          }}
        />
      )}

      {showLink && selected && (
        <LinkContactModal
          conversation={selected}
          onClose={() => setShowLink(false)}
          onLinked={() => { setShowLink(false); refreshContacts(); }}
        />
      )}

      {/* ── Lead created toast ─────────────────────────────────────────── */}
      {leadCreatedId && (
        <div className="fixed bottom-6 right-6 z-50 flex items-center gap-3 rounded-xl border border-green-700/50 bg-slate-900 px-4 py-3 shadow-xl">
          <CheckCircle2 className="h-5 w-5 flex-shrink-0 text-green-400" />
          <div>
            <p className="text-sm font-semibold text-slate-100">Lead creado con éxito</p>
            <p className="text-xs text-slate-400">Puedes verlo en la sección de Leads</p>
          </div>
          <Link
            href={`/dashboard/leads?open=${leadCreatedId}`}
            className="ml-2 rounded-lg bg-green-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-500"
          >
            Ver Lead
          </Link>
          <button onClick={() => setLeadCreatedId(null)} className="ml-1 text-slate-500 hover:text-slate-300">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
    </FeatureGate>
  );
}
