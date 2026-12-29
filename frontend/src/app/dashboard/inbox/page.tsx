"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { DashboardHeader } from "@/components/layout/dashboard-sidebar";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { useAuthStore } from "@/store/auth";
import { inboxApi, integrationsApi, writingAssistantApi, type Message, type Integration, type WritingAction } from "@/lib/api";
import { formatDate } from "@/lib/utils";
import {
  buildConversations, dayLabel, isReplyWindowOpen, type WaConversation,
} from "@/lib/whatsapp-conversations";
import {
  RefreshCw, Mail, CheckCheck, Check, Inbox, AlertCircle,
  Reply, Send, X, Trash2, Sparkles, Loader2, MessageCircle, Phone, ExternalLink,
} from "lucide-react";
import Link from "next/link";

// ─── Helpers ───────────────────────────────────────────────────────────────────

type Filter = "all" | "unread" | "sent";

type InboxItem =
  | { kind: "wa"; key: string; at: string; conv: WaConversation }
  | { kind: "email"; key: string; at: string; msg: Message };

type Selection = { kind: "wa" | "email"; id: string } | null;

function getChannelIcon(channelType: string) {
  if (channelType === "whatsapp") return <MessageCircle className="h-3.5 w-3.5 text-green-500" />;
  return <Mail className="h-3.5 w-3.5 text-orange-500" />;
}

function getSenderName(message: Message) {
  if (message.direction === "outbound") return `Para: ${message.to_address || "(sin destinatario)"}`;
  return message.metadata?.sender_name || message.from_address || "(sin remitente)";
}

function relativeDate(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMins = Math.floor((now.getTime() - date.getTime()) / 60000);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);
  if (diffMins < 1) return "ahora";
  if (diffMins < 60) return `${diffMins}m`;
  if (diffHours < 24) return `${diffHours}h`;
  if (diffDays < 7) return `${diffDays}d`;
  return formatDate(dateStr);
}

function MessageSkeleton() {
  return (
    <div className="space-y-2 p-3">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="rounded-lg border border-slate-800 p-3">
          <div className="mb-2 flex items-center justify-between">
            <div className="h-3.5 w-28 animate-pulse rounded bg-slate-700" />
            <div className="h-3 w-10 animate-pulse rounded bg-slate-700" />
          </div>
          <div className="mb-1 h-3.5 w-40 animate-pulse rounded bg-slate-700" />
          <div className="h-3 w-full animate-pulse rounded bg-slate-800" />
        </div>
      ))}
    </div>
  );
}

function Avatar({ initials, color, size = "md" }: { initials: string; color: string; size?: "sm" | "md" }) {
  const sizes = { sm: "h-8 w-8 text-xs", md: "h-10 w-10 text-sm" };
  return (
    <div className={`${sizes[size]} ${color} flex flex-shrink-0 items-center justify-center rounded-full font-semibold text-white`}>
      {initials}
    </div>
  );
}

// ─── WhatsApp chat panel ──────────────────────────────────────────────────────

function WhatsAppChat({
  conv,
  token,
  orgId,
  onDeleted,
}: {
  conv: WaConversation;
  token: string;
  orgId: string;
  onDeleted: () => void;
}) {
  const queryClient = useQueryClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [input, setInput] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const canReply = !!conv.last_inbound_id;
  const windowOpen = isReplyWindowOpen(conv);

  // Keep the view pinned to the latest message
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [conv.id, conv.messages.length]);

  const sendMutation = useMutation({
    mutationFn: (body: string) => inboxApi.replyMessage(token, orgId, conv.last_inbound_id!, body),
    onSuccess: (sent) => {
      setInput("");
      queryClient.setQueryData<Message[]>(["whatsapp-messages", orgId], (old) =>
        old ? [sent, ...old.filter((m) => m.id !== sent.id)] : old
      );
      queryClient.invalidateQueries({ queryKey: ["whatsapp-messages"] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => inboxApi.bulkDeleteMessages(token, orgId, conv.message_ids),
    onSuccess: () => {
      onDeleted();
      queryClient.invalidateQueries({ queryKey: ["whatsapp-messages"] });
    },
  });

  const handleSend = () => {
    const body = input.trim();
    if (!body || !canReply || sendMutation.isPending) return;
    sendMutation.mutate(body);
  };

  const handleAiAssist = async (action: WritingAction) => {
    const lastInbound = [...conv.messages].reverse().find((m) => m.direction === "inbound");
    const text = action === "improve" ? input : (lastInbound?.body ?? "");
    if (!text.trim()) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const { result } = await writingAssistantApi.assist(token, orgId, action, text, "whatsapp");
      setInput(result);
    } catch (e) {
      setAiError(e instanceof Error ? e.message : "Error del asistente IA");
    } finally {
      setAiLoading(false);
    }
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Header */}
      <div className="flex items-center gap-3 border-b border-slate-800 bg-slate-950 px-4 py-3">
        <Avatar initials={conv.avatar_initials} color={conv.avatar_color} />
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold text-slate-100">{conv.contact_name}</p>
          <div className="flex items-center gap-1.5 text-xs text-slate-500">
            <Phone className="h-3 w-3" />
            <span>{conv.phone}</span>
            <span className="text-slate-700">·</span>
            <MessageCircle className="h-3 w-3 text-green-500" />
            <span className="text-green-500">WhatsApp</span>
          </div>
        </div>
        <Link
          href="/dashboard/whatsapp"
          title="Abrir en WhatsApp (crear lead, más opciones)"
          className="hidden rounded-full p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-200 sm:block"
        >
          <ExternalLink className="h-4 w-4" />
        </Link>
        {!confirmDelete ? (
          <button
            onClick={() => setConfirmDelete(true)}
            title="Eliminar conversación"
            className="rounded-full p-2 text-slate-400 hover:bg-slate-800 hover:text-red-500"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        ) : (
          <div className="flex items-center gap-1.5 rounded-lg border border-red-900 bg-red-950/30 px-2 py-1">
            <span className="text-xs text-red-400">¿Eliminar chat?</span>
            <button
              onClick={() => deleteMutation.mutate()}
              disabled={deleteMutation.isPending}
              className="rounded px-1.5 py-0.5 text-xs font-medium text-red-400 hover:bg-red-900/40"
            >
              {deleteMutation.isPending ? "..." : "Sí"}
            </button>
            <button
              onClick={() => setConfirmDelete(false)}
              className="rounded px-1.5 py-0.5 text-xs text-slate-500 hover:bg-slate-800"
            >
              No
            </button>
          </div>
        )}
      </div>

      {/* Thread */}
      <div ref={scrollRef} className="flex-1 space-y-1.5 overflow-y-auto px-3 py-4 sm:px-6">
        {conv.messages.map((msg, i) => {
          const prev = conv.messages[i - 1];
          const newDay = !prev || dayLabel(prev.received_at) !== dayLabel(msg.received_at);
          const outbound = msg.direction === "outbound";
          const grouped = !newDay && prev?.direction === msg.direction;
          return (
            <Fragment key={msg.id}>
              {newDay && (
                <div className="flex justify-center py-2">
                  <span className="rounded-full bg-slate-800 px-3 py-0.5 text-xs capitalize text-slate-400">
                    {dayLabel(msg.received_at)}
                  </span>
                </div>
              )}
              <div className={`flex ${outbound ? "justify-end" : "justify-start"} ${grouped ? "" : "pt-1"}`}>
                <div
                  className={`max-w-[80%] rounded-2xl px-3 py-2 shadow-sm sm:max-w-[65%] ${
                    outbound
                      ? `bg-green-600 text-white ${grouped ? "" : "rounded-tr-sm"}`
                      : `bg-slate-800 text-slate-100 ${grouped ? "" : "rounded-tl-sm"}`
                  }`}
                >
                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                    {msg.body || "(sin contenido)"}
                  </p>
                  <div className={`mt-0.5 flex items-center justify-end gap-1 ${outbound ? "text-white/70" : "text-slate-400"}`}>
                    <span className="text-[10px]">{msg.timestamp}</span>
                    {outbound && <Check className="h-3 w-3" />}
                  </div>
                </div>
              </div>
            </Fragment>
          );
        })}
      </div>

      {/* Composer */}
      <div className="border-t border-slate-800 bg-slate-950">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 bg-slate-900/60 px-4 py-2">
          <span className="flex items-center gap-1 text-xs font-medium text-slate-400">
            <Sparkles className="h-3.5 w-3.5 text-orange-500" />
            IA:
          </span>
          {([
            { action: "professional" as WritingAction, label: "Respuesta" },
            { action: "improve" as WritingAction, label: "Mejorar" },
            { action: "informal" as WritingAction, label: "Informal" },
            { action: "summarize" as WritingAction, label: "Resumir" },
          ] as const).map(({ action, label }) => (
            <button
              key={action}
              onClick={() => handleAiAssist(action)}
              disabled={aiLoading || !canReply || (action === "improve" && !input.trim())}
              className="rounded-full border border-slate-700 bg-slate-800 px-2.5 py-0.5 text-xs text-slate-400 transition-colors hover:border-orange-500 hover:text-orange-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {label}
            </button>
          ))}
          {aiLoading && <Loader2 className="h-3.5 w-3.5 animate-spin text-orange-500" />}
          {aiError && <span className="text-xs text-red-500">{aiError}</span>}
        </div>

        {canReply && !windowOpen && (
          <p className="border-b border-amber-900/50 bg-amber-950/20 px-4 py-1.5 text-xs text-amber-400">
            Han pasado más de 24 h desde el último mensaje del contacto. WhatsApp puede rechazar mensajes libres; usa una plantilla aprobada.
          </p>
        )}
        {sendMutation.isError && (
          <p className="px-4 pt-2 text-xs text-red-500">
            {sendMutation.error instanceof Error ? sendMutation.error.message : "Error al enviar"}
          </p>
        )}

        <div className="flex items-end gap-2 px-4 py-3">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder={
              canReply
                ? "Escribe un mensaje..."
                : "Solo puedes responder a conversaciones iniciadas por el contacto"
            }
            disabled={!canReply || sendMutation.isPending}
            rows={1}
            className="max-h-32 min-h-[42px] flex-1 resize-none rounded-2xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-sm text-slate-200 placeholder-slate-500 focus:border-green-500 focus:outline-none focus:ring-1 focus:ring-green-500/30 disabled:opacity-50"
          />
          <button
            onClick={handleSend}
            disabled={!input.trim() || !canReply || sendMutation.isPending}
            className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-green-600 text-white transition-colors hover:bg-green-500 disabled:opacity-40"
            aria-label="Enviar"
          >
            {sendMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </button>
        </div>
        <p className="hidden pb-2 text-center text-[10px] text-slate-500 sm:block">
          Enter para enviar · Shift+Enter para nueva línea
        </p>
      </div>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function InboxPage() {
  const { tokens, organization } = useAuthStore();
  const queryClient = useQueryClient();
  const [selection, setSelection] = useState<Selection>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [showReply, setShowReply] = useState(false);
  const [replyBody, setReplyBody] = useState("");
  const [replySuccess, setReplySuccess] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  const token = tokens?.access ?? "";
  const orgId = organization?.id ?? "";

  const { data: integrationsData } = useQuery({
    queryKey: ["integrations", orgId],
    queryFn: () => integrationsApi.getAll(token, orgId),
    enabled: !!token && !!orgId,
  });

  const emailIntegration: Integration | undefined = integrationsData?.results?.find(
    (i) => i.channel_type === "email" && i.status === "connected"
  );
  const hasAnyIntegration = (integrationsData?.results?.length ?? 0) > 0;

  // ── Email (and other non-WhatsApp) messages: one row per message ───────────
  const emailParams = [
    filter === "unread" ? "is_read=false" : filter === "sent" ? "direction=outbound" : "",
    "exclude_channel=whatsapp",
    "page_size=200",
  ].filter(Boolean).join("&");

  const { data: emailData, isLoading: emailLoading } = useQuery({
    queryKey: ["messages", orgId, filter],
    queryFn: () => inboxApi.getMessages(token, orgId, emailParams),
    enabled: !!token && !!orgId,
  });
  const emails = useMemo(() => emailData?.results ?? [], [emailData]);

  // ── WhatsApp messages: grouped into chat conversations ─────────────────────
  const { data: waData, isLoading: waLoading } = useQuery({
    queryKey: ["whatsapp-messages", orgId],
    queryFn: () => inboxApi.getWhatsAppMessages(token, orgId),
    enabled: !!token && !!orgId,
    refetchInterval: 10000,
  });
  const conversations = useMemo(() => buildConversations(waData ?? []), [waData]);

  // ── Unified list ───────────────────────────────────────────────────────────
  const items: InboxItem[] = useMemo(() => {
    const convs = conversations.filter((c) =>
      filter === "unread" ? c.unread > 0
        : filter === "sent" ? c.messages.some((m) => m.direction === "outbound")
        : true
    );
    const list: InboxItem[] = [
      ...convs.map((conv) => ({ kind: "wa" as const, key: `wa:${conv.id}`, at: conv.last_at, conv })),
      ...emails.map((msg) => ({ kind: "email" as const, key: `email:${msg.id}`, at: msg.received_at, msg })),
    ];
    return list.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  }, [conversations, emails, filter]);

  const selectedConv = selection?.kind === "wa" ? conversations.find((c) => c.id === selection.id) ?? null : null;
  const selectedMessage = selection?.kind === "email" ? emails.find((m) => m.id === selection.id) ?? null : null;

  const unreadCount =
    emails.filter((m) => !m.is_read && m.direction === "inbound").length +
    conversations.reduce((n, c) => n + c.unread, 0);

  const invalidateAll = () => {
    queryClient.invalidateQueries({ queryKey: ["messages", orgId] });
    queryClient.invalidateQueries({ queryKey: ["whatsapp-messages"] });
  };

  // Mark WhatsApp messages read while the chat is open (including ones arriving via polling)
  const unreadKey = selectedConv?.unread_ids.join(",") ?? "";
  useEffect(() => {
    if (!selectedConv || selectedConv.unread_ids.length === 0) return;
    inboxApi.bulkMarkRead(token, orgId, selectedConv.unread_ids)
      .then(() => queryClient.invalidateQueries({ queryKey: ["whatsapp-messages"] }))
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedConv?.id, unreadKey]);

  // ── Checkbox selection ─────────────────────────────────────────────────────
  const allChecked = items.length > 0 && items.every((it) => checkedKeys.has(it.key));
  const someChecked = items.some((it) => checkedKeys.has(it.key));

  const toggleCheck = (key: string, checked: boolean) => {
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const toggleAll = () => {
    setCheckedKeys(allChecked ? new Set() : new Set(items.map((it) => it.key)));
  };

  const clearSelection = () => {
    setCheckedKeys(new Set());
    setConfirmBulkDelete(false);
  };

  const checkedMessageIds = () =>
    items
      .filter((it) => checkedKeys.has(it.key))
      .flatMap((it) => (it.kind === "wa" ? it.conv.message_ids : [it.msg.id]));

  // ── Mutations ──────────────────────────────────────────────────────────────
  const markReadMutation = useMutation({
    mutationFn: (id: string) => inboxApi.markRead(token, orgId, id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["messages", orgId] }),
  });

  const markAllReadMutation = useMutation({
    mutationFn: () => inboxApi.markAllRead(token, orgId),
    onSuccess: invalidateAll,
  });

  const fetchMutation = useMutation({
    mutationFn: () => {
      if (!emailIntegration) throw new Error("No email integration connected");
      return inboxApi.fetchEmails(token, orgId, emailIntegration.id);
    },
    onSuccess: invalidateAll,
  });

  const replyMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: string }) =>
      inboxApi.replyMessage(token, orgId, id, body),
    onSuccess: () => {
      setReplyBody("");
      setShowReply(false);
      setReplySuccess(true);
      setTimeout(() => setReplySuccess(false), 3000);
      queryClient.invalidateQueries({ queryKey: ["messages", orgId] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => inboxApi.deleteMessage(token, orgId, id),
    onSuccess: () => {
      setSelection(null);
      setConfirmDelete(false);
      queryClient.invalidateQueries({ queryKey: ["messages", orgId] });
    },
  });

  const bulkDeleteMutation = useMutation({
    mutationFn: (ids: string[]) => inboxApi.bulkDeleteMessages(token, orgId, ids),
    onSuccess: () => {
      if (selection && checkedKeys.has(`${selection.kind}:${selection.id}`)) setSelection(null);
      clearSelection();
      invalidateAll();
    },
  });

  const handleAiAssist = async (action: WritingAction) => {
    const textToSend = action === "improve" ? replyBody : selectedMessage?.body_text ?? "";
    if (!textToSend.trim()) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const { result } = await writingAssistantApi.assist(token, orgId, action, textToSend, "email");
      setReplyBody(result);
    } catch (e) {
      setAiError(e instanceof Error ? e.message : "Error del asistente IA");
    } finally {
      setAiLoading(false);
    }
  };

  const handleSelectEmail = (message: Message) => {
    setSelection({ kind: "email", id: message.id });
    setShowReply(false);
    setReplyBody("");
    setConfirmDelete(false);
    setMobileDetailOpen(true);
    if (!message.is_read) markReadMutation.mutate(message.id);
  };

  const handleSelectConv = (conv: WaConversation) => {
    setSelection({ kind: "wa", id: conv.id });
    setShowReply(false);
    setMobileDetailOpen(true);
  };

  const isLoading = emailLoading || waLoading;

  return (
    <div className="flex h-screen flex-col overflow-hidden">
      <DashboardHeader title={filter === "sent" ? "Enviados" : "Bandeja de Entrada"} />

      <div className="flex flex-1 flex-col overflow-hidden">
        {/* Top action bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-950 px-4 py-2">
          <div className="flex items-center gap-2">
            <Inbox className="h-5 w-5 text-slate-500" />
            <span className="text-sm font-medium text-slate-300">
              {items.length} {items.length === 1 ? "conversación" : "conversaciones"}
            </span>
            {unreadCount > 0 && (
              <Badge variant="default" className="bg-orange-600 text-xs">
                {unreadCount} no leídos
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {filter !== "sent" && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => markAllReadMutation.mutate()}
                disabled={markAllReadMutation.isPending || unreadCount === 0}
              >
                <CheckCheck className="mr-1.5 h-4 w-4" />
                <span className="hidden sm:inline">Marcar todo leído</span>
                <span className="sm:hidden">Leído</span>
              </Button>
            )}
            <Button
              size="sm"
              onClick={() => fetchMutation.mutate()}
              disabled={fetchMutation.isPending || !emailIntegration}
            >
              <RefreshCw className={`mr-1.5 h-4 w-4 ${fetchMutation.isPending ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">Sincronizar</span>
            </Button>
          </div>
        </div>

        {!emailIntegration && !hasAnyIntegration && (
          <div className="border-b border-amber-900 bg-amber-950/30 px-4 py-2">
            <p className="flex items-center gap-2 text-sm text-amber-400">
              <AlertCircle className="h-4 w-4 flex-shrink-0" />
              No hay ninguna integración de email conectada.{" "}
              <Link href="/dashboard/integrations" className="font-medium underline underline-offset-2 hover:text-amber-800">
                Conecta Gmail aquí
              </Link>
            </p>
          </div>
        )}

        {/* Main two-panel layout */}
        <div className="flex flex-1 overflow-hidden lg:grid lg:grid-cols-[360px_1fr]">
          {/* Left panel — conversation list */}
          <div className={`flex-col overflow-hidden border-r border-slate-800 bg-slate-950 lg:flex ${mobileDetailOpen ? "hidden" : "flex w-full"}`}>

            <div className="flex items-center gap-1 border-b border-slate-800 px-3 py-2">
              <label className="flex h-7 w-7 flex-shrink-0 cursor-pointer items-center justify-center rounded hover:bg-slate-800">
                <input
                  type="checkbox"
                  checked={allChecked}
                  ref={(el) => { if (el) el.indeterminate = someChecked && !allChecked; }}
                  onChange={toggleAll}
                  className="h-4 w-4 cursor-pointer accent-orange-500"
                />
              </label>
              {(["all", "unread", "sent"] as const).map((f) => (
                <button
                  key={f}
                  onClick={() => { setFilter(f); setSelection(null); clearSelection(); }}
                  className={`rounded-md px-3 py-1 text-sm font-medium transition-colors ${
                    filter === f
                      ? "bg-orange-950/40 text-orange-400"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {f === "all" ? "Recibidos" : f === "unread" ? "No leídos" : "Enviados"}
                  {f === "unread" && unreadCount > 0 && (
                    <span className="ml-1.5 rounded-full bg-orange-600 px-1.5 py-0.5 text-xs text-white">
                      {unreadCount}
                    </span>
                  )}
                </button>
              ))}
            </div>

            {/* Bulk action bar */}
            {checkedKeys.size > 0 && (
              <div className="flex items-center gap-2 border-b border-red-900 bg-red-950/20 px-3 py-2">
                <span className="flex-1 text-sm font-medium text-red-400">
                  {checkedKeys.size} seleccionado{checkedKeys.size !== 1 ? "s" : ""}
                </span>
                {!confirmBulkDelete ? (
                  <button
                    onClick={() => setConfirmBulkDelete(true)}
                    className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-red-400 hover:bg-red-900/40"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Eliminar seleccionados
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs text-red-400">¿Confirmar?</span>
                    <button
                      onClick={() => bulkDeleteMutation.mutate(checkedMessageIds())}
                      disabled={bulkDeleteMutation.isPending}
                      className="rounded bg-red-600 px-2 py-0.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                    >
                      {bulkDeleteMutation.isPending ? "..." : "Sí, eliminar"}
                    </button>
                    <button
                      onClick={() => setConfirmBulkDelete(false)}
                      className="rounded px-2 py-0.5 text-xs text-slate-500 hover:bg-slate-800"
                    >
                      No
                    </button>
                  </div>
                )}
                <button onClick={clearSelection} className="rounded p-1 text-slate-400 hover:text-slate-300">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {/* List */}
            <div className="flex-1 overflow-y-auto">
              {isLoading ? (
                <MessageSkeleton />
              ) : items.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
                  <Inbox className="h-10 w-10 text-slate-300" />
                  <p className="text-sm text-slate-500">
                    {filter === "unread" ? "No hay mensajes sin leer"
                      : filter === "sent" ? "No hay mensajes enviados"
                      : "No hay mensajes en la bandeja"}
                  </p>
                </div>
              ) : (
                <ul className="divide-y divide-slate-800">
                  {items.map((it) => {
                    const isSelected = selection !== null && `${selection.kind}:${selection.id}` === it.key;
                    const isChecked = checkedKeys.has(it.key);
                    const rowCls = `flex items-start gap-2 px-3 py-3 transition-colors hover:bg-slate-900 ${
                      isSelected ? "bg-orange-950/40" : ""
                    } ${isChecked ? "bg-red-950/20" : ""}`;
                    const checkbox = (
                      <label className="mt-0.5 flex-shrink-0 cursor-pointer" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={(e) => toggleCheck(it.key, e.target.checked)}
                          className="h-4 w-4 cursor-pointer accent-orange-500"
                        />
                      </label>
                    );

                    if (it.kind === "wa") {
                      const c = it.conv;
                      const unread = c.unread > 0;
                      return (
                        <li key={it.key} className={rowCls}>
                          {checkbox}
                          <button onClick={() => handleSelectConv(c)} className="flex min-w-0 flex-1 items-start gap-2.5 text-left">
                            <Avatar initials={c.avatar_initials} color={c.avatar_color} size="sm" />
                            <div className="min-w-0 flex-1">
                              <div className="mb-0.5 flex items-center gap-2">
                                <span className={`flex-1 truncate text-sm ${unread ? "font-semibold text-slate-100" : "font-medium text-slate-300"}`}>
                                  {c.contact_name}
                                </span>
                                <span className={`flex-shrink-0 text-xs ${unread ? "text-green-500" : "text-slate-400"}`}>
                                  {relativeDate(c.last_at)}
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5">
                                {getChannelIcon("whatsapp")}
                                <span className={`flex-1 truncate text-sm ${unread ? "text-slate-200" : "text-slate-400"}`}>
                                  {c.last_direction === "outbound" && <span className="text-slate-500">Tú: </span>}
                                  {c.last_message || "(sin contenido)"}
                                </span>
                                {unread && (
                                  <span className="flex h-5 min-w-5 flex-shrink-0 items-center justify-center rounded-full bg-green-600 px-1.5 text-[10px] font-bold text-white">
                                    {c.unread}
                                  </span>
                                )}
                              </div>
                            </div>
                          </button>
                        </li>
                      );
                    }

                    const message = it.msg;
                    const isUnread = !message.is_read && filter !== "sent";
                    return (
                      <li key={it.key} className={rowCls}>
                        {checkbox}
                        <button onClick={() => handleSelectEmail(message)} className="min-w-0 flex-1 text-left">
                          <div className="mb-1 flex items-center gap-2">
                            {isUnread && <span className="h-2 w-2 flex-shrink-0 rounded-full bg-orange-500" />}
                            <span className={`flex-1 truncate text-sm ${isUnread ? "font-semibold text-slate-100" : "font-medium text-slate-300"}`}>
                              {getSenderName(message)}
                            </span>
                            <span className="flex-shrink-0 text-xs text-slate-400">
                              {relativeDate(message.received_at)}
                            </span>
                          </div>
                          <div className="mb-1 flex items-center gap-1.5">
                            {getChannelIcon(message.channel_type)}
                            <span className={`truncate text-sm ${isUnread ? "font-semibold text-slate-200" : "text-slate-400"}`}>
                              {message.subject || "(sin asunto)"}
                            </span>
                          </div>
                          <p className="line-clamp-1 text-xs text-slate-500">
                            {message.body_text?.slice(0, 120) || ""}
                          </p>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {/* Right panel — chat or email detail */}
          <div className={`flex-col overflow-hidden bg-slate-900 lg:static lg:inset-auto lg:z-auto lg:flex ${mobileDetailOpen ? "fixed inset-0 z-50 flex" : "hidden"}`}>
            <button
              onClick={() => setMobileDetailOpen(false)}
              className="flex items-center gap-2 border-b border-slate-800 bg-slate-950 px-4 py-2 text-sm text-slate-400 hover:text-slate-200 lg:hidden"
            >
              ← Volver
            </button>

            {selectedConv ? (
              <WhatsAppChat
                key={selectedConv.id}
                conv={selectedConv}
                token={token}
                orgId={orgId}
                onDeleted={() => { setSelection(null); setMobileDetailOpen(false); }}
              />
            ) : !selectedMessage ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
                <Mail className="h-12 w-12 text-slate-300" />
                <p className="text-sm text-slate-400">Selecciona una conversación o un correo</p>
              </div>
            ) : (
              <div className="flex flex-1 flex-col overflow-hidden">
                {/* Email header */}
                <div className="border-b border-slate-800 bg-slate-950 px-4 py-3 sm:px-6 sm:py-4">
                  <div className="mb-3 flex items-start justify-between gap-3">
                    <h2 className="truncate text-base font-semibold text-slate-100 sm:text-lg">
                      {selectedMessage.subject || "(sin asunto)"}
                    </h2>
                    <div className="flex flex-shrink-0 items-center gap-2">
                      {selectedMessage.direction === "inbound" && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => { setShowReply(!showReply); setReplyBody(""); }}
                          className="gap-1.5"
                        >
                          <Reply className="h-3.5 w-3.5" />
                          Responder
                        </Button>
                      )}
                      {!confirmDelete ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setConfirmDelete(true)}
                          className="gap-1.5 text-slate-500 hover:text-red-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      ) : (
                        <div className="flex items-center gap-1.5 rounded-lg border border-red-900 bg-red-950/30 px-2 py-1">
                          <span className="text-xs text-red-400">¿Eliminar?</span>
                          <button
                            onClick={() => deleteMutation.mutate(selectedMessage.id)}
                            disabled={deleteMutation.isPending}
                            className="rounded px-1.5 py-0.5 text-xs font-medium text-red-400 hover:bg-red-900/40"
                          >
                            {deleteMutation.isPending ? "..." : "Sí"}
                          </button>
                          <button
                            onClick={() => setConfirmDelete(false)}
                            className="rounded px-1.5 py-0.5 text-xs text-slate-500 hover:bg-slate-800"
                          >
                            No
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                  <dl className="space-y-1 text-sm">
                    <div className="flex gap-2">
                      <dt className="w-10 flex-shrink-0 font-medium text-slate-500">De</dt>
                      <dd className="flex items-center gap-2 text-slate-300">
                        {getChannelIcon(selectedMessage.channel_type)}
                        {selectedMessage.from_address || "—"}
                      </dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="w-10 flex-shrink-0 font-medium text-slate-500">Para</dt>
                      <dd className="text-slate-300">{selectedMessage.to_address || "—"}</dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="w-10 flex-shrink-0 font-medium text-slate-500">Fecha</dt>
                      <dd className="text-slate-400">
                        {new Date(selectedMessage.received_at).toLocaleString("es-ES", {
                          year: "numeric", month: "long", day: "numeric",
                          hour: "2-digit", minute: "2-digit",
                        })}
                      </dd>
                    </div>
                  </dl>
                </div>

                {/* Email body */}
                <div className="flex-1 overflow-y-auto p-4 sm:p-6">
                  {replySuccess && (
                    <div className="mb-4 rounded-lg border border-green-800 bg-green-950 px-4 py-2 text-sm text-green-300">
                      Respuesta enviada correctamente.
                    </div>
                  )}
                  <Card className="bg-slate-950">
                    <CardContent className="p-4">
                      {selectedMessage.body_html ? (
                        <iframe
                          srcDoc={selectedMessage.body_html}
                          className="h-64 w-full border-0 sm:h-[500px]"
                          sandbox="allow-same-origin"
                          title="Contenido del mensaje"
                        />
                      ) : (
                        <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-slate-300">
                          {selectedMessage.body_text || "(sin contenido)"}
                        </pre>
                      )}
                    </CardContent>
                  </Card>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Email reply modal */}
      {showReply && selectedMessage && (
        <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
          <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={() => setShowReply(false)} />
          <div className="relative z-10 w-full max-w-2xl rounded-t-2xl border border-slate-800 bg-slate-950 shadow-2xl sm:rounded-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3">
              <div className="text-sm text-slate-300">
                <span className="font-semibold text-slate-100">Responder a:</span>{" "}
                {selectedMessage.from_address}
              </div>
              <button
                onClick={() => setShowReply(false)}
                className="rounded-full p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="border-b border-slate-800 px-5 py-2 text-xs text-slate-400">
              Asunto:{" "}
              <span className="text-slate-300">
                {selectedMessage.subject?.startsWith("Re:")
                  ? selectedMessage.subject
                  : `Re: ${selectedMessage.subject}`}
              </span>
            </div>
            <div className="border-b border-slate-800 bg-slate-900/60 px-5 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="flex items-center gap-1 text-xs font-medium text-slate-400">
                  <Sparkles className="h-3.5 w-3.5 text-orange-500" />
                  IA:
                </span>
                {([
                  { action: "professional" as WritingAction, label: "Respuesta profesional" },
                  { action: "improve" as WritingAction, label: "Mejorar borrador" },
                  { action: "informal" as WritingAction, label: "Tono informal" },
                  { action: "summarize" as WritingAction, label: "Resumir mensaje" },
                ] as const).map(({ action, label }) => (
                  <button
                    key={action}
                    onClick={() => handleAiAssist(action)}
                    disabled={aiLoading || (action === "improve" && !replyBody.trim())}
                    className="rounded-full border border-slate-700 bg-slate-800 px-2.5 py-0.5 text-xs text-slate-400 transition-colors hover:border-orange-500 hover:text-orange-400 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {label}
                  </button>
                ))}
                {aiLoading && <Loader2 className="h-3.5 w-3.5 animate-spin text-orange-500" />}
              </div>
              {aiError && <p className="mt-1 text-xs text-red-500">{aiError}</p>}
            </div>

            <div className="p-5">
              <textarea
                autoFocus
                value={replyBody}
                onChange={(e) => setReplyBody(e.target.value)}
                placeholder="Escribe tu respuesta o usa el asistente IA..."
                rows={6}
                className="w-full resize-none rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-200 placeholder-slate-500 focus:border-orange-400 focus:outline-none focus:ring-2 focus:ring-orange-400/20"
              />
              {replyMutation.isError && (
                <p className="mt-2 text-xs text-red-500">
                  {(replyMutation.error as Error)?.message || "Error al enviar"}
                </p>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-800 px-5 py-3">
              <Button variant="ghost" size="sm" onClick={() => setShowReply(false)}>
                Cancelar
              </Button>
              <Button
                size="sm"
                disabled={!replyBody.trim() || replyMutation.isPending}
                onClick={() => replyMutation.mutate({ id: selectedMessage.id, body: replyBody })}
                className="gap-1.5"
              >
                <Send className="h-3.5 w-3.5" />
                {replyMutation.isPending ? "Enviando..." : "Enviar respuesta"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
