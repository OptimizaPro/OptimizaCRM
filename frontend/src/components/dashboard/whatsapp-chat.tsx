"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Send, Phone, MoreVertical, Check, X, Sparkles, Loader2,
  MessageCircle, UserPlus, Copy, Trash2, Link2, Search, UserCheck, Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { crmApi, inboxApi, writingAssistantApi, type Message, type WritingAction } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import {
  buildConversations, contactKeyOf, crmRecordHref, dayLabel, isReplyWindowOpen, type WaConversation,
} from "@/lib/whatsapp-conversations";
import { WhatsAppMessageBody } from "@/components/dashboard/whatsapp-message-body";

// Query keys shared by every view that lists WhatsApp conversations.
export const whatsappMessagesKey = (orgId: string) => ["whatsapp-messages", orgId] as const;
export const whatsappContactsKey = (orgId: string) => ["whatsapp-contacts", orgId] as const;

/**
 * WhatsApp messages + CRM contact resolution, grouped into conversations.
 * The CRM name (lead/customer) wins over the name the contact set in WhatsApp.
 */
export function useWhatsAppConversations() {
  const { tokens, organization } = useAuthStore();
  const token = tokens?.access ?? "";
  const orgId = organization?.id ? String(organization.id) : "";
  const enabled = !!token && !!orgId;

  const messagesQuery = useQuery({
    queryKey: whatsappMessagesKey(orgId),
    queryFn: () => inboxApi.getWhatsAppMessages(token, orgId),
    enabled,
    refetchInterval: 10000, // poll every 10 s
  });

  // Re-resolve CRM names when a new number shows up via polling (the count is part of the key)
  const numberCount = useMemo(
    () => new Set((messagesQuery.data ?? []).map(contactKeyOf)).size,
    [messagesQuery.data],
  );
  const contactsQuery = useQuery({
    queryKey: [...whatsappContactsKey(orgId), numberCount],
    queryFn: () => inboxApi.getWhatsAppContacts(token, orgId),
    enabled: enabled && messagesQuery.isSuccess,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

  const conversations = useMemo(
    () => buildConversations(messagesQuery.data ?? [], contactsQuery.data ?? {}),
    [messagesQuery.data, contactsQuery.data],
  );

  return {
    messages: messagesQuery.data,
    conversations,
    isLoading: messagesQuery.isLoading,
  };
}

// ─── Link to existing Lead / Customer ─────────────────────────────────────────

type CrmCandidate = { kind: "lead" | "customer"; id: string; name: string; detail: string };

export function LinkContactModal({
  conversation,
  onClose,
  onLinked,
}: {
  conversation: WaConversation;
  onClose: () => void;
  onLinked: () => void;
}) {
  const { tokens, organization } = useAuthStore();
  const token = tokens?.access ?? "";
  const orgId = organization?.id ? String(organization.id) : "";
  const [term, setTerm] = useState(conversation.profile_name ?? "");
  const [debounced, setDebounced] = useState(term);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(term.trim()), 300);
    return () => clearTimeout(t);
  }, [term]);

  const { data: candidates = [], isFetching } = useQuery({
    queryKey: ["crm-contact-search", orgId, debounced],
    queryFn: async (): Promise<CrmCandidate[]> => {
      const q = `search=${encodeURIComponent(debounced)}&page_size=8`;
      const [leads, customers] = await Promise.all([
        crmApi.getLeads(token, orgId, q),
        crmApi.getCustomers(token, orgId, q),
      ]);
      return [
        ...customers.results.map((c) => ({
          kind: "customer" as const, id: c.id, name: c.name,
          detail: [c.company, c.phone, c.email].filter(Boolean).join(" · "),
        })),
        ...leads.results.map((l) => ({
          kind: "lead" as const, id: l.id, name: l.full_name || `${l.first_name} ${l.last_name ?? ""}`.trim(),
          detail: [l.company, l.phone, l.email].filter(Boolean).join(" · "),
        })),
      ];
    },
    enabled: !!token && !!orgId && debounced.length >= 2,
  });

  const linkMutation = useMutation({
    mutationFn: (c: CrmCandidate) => inboxApi.linkWhatsAppContact(token, orgId, conversation.id, c.kind, c.id),
    onSuccess: onLinked,
    onError: (e) => setError(e instanceof Error ? e.message : "No se pudo vincular"),
  });

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div className="relative z-10 flex max-h-[80vh] w-full max-w-md flex-col rounded-2xl border border-slate-800 bg-slate-950 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-orange-500/20">
              <Link2 className="h-4 w-4 text-orange-400" />
            </div>
            <div>
              <h3 className="font-semibold text-slate-100">Vincular a lead o cliente</h3>
              <p className="text-xs text-slate-500">{conversation.phone}{conversation.profile_name ? ` · ~${conversation.profile_name}` : ""}</p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-full p-1 text-slate-400 hover:bg-slate-800" aria-label="Cerrar">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="border-b border-slate-800 p-4">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              autoFocus
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              placeholder="Buscar por nombre, empresa, email o teléfono..."
              className="w-full rounded-lg border border-slate-700 bg-slate-900 py-2.5 pl-9 pr-3 text-sm text-slate-200 placeholder-slate-500 focus:border-orange-500 focus:outline-none focus:ring-1 focus:ring-orange-500/30"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2">
          {debounced.length < 2 ? (
            <p className="px-3 py-6 text-center text-xs text-slate-500">Escribe al menos 2 letras para buscar.</p>
          ) : isFetching ? (
            <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-slate-500" /></div>
          ) : candidates.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-slate-500">Sin resultados. Puedes crear un lead nuevo desde el chat.</p>
          ) : (
            <ul className="space-y-1">
              {candidates.map((c) => (
                <li key={`${c.kind}:${c.id}`}>
                  <button
                    onClick={() => linkMutation.mutate(c)}
                    disabled={linkMutation.isPending}
                    className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-slate-900 disabled:opacity-50"
                  >
                    {c.kind === "customer"
                      ? <UserCheck className="h-4 w-4 flex-shrink-0 text-green-400" />
                      : <Users className="h-4 w-4 flex-shrink-0 text-orange-400" />}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-slate-100">{c.name}</p>
                      {c.detail && <p className="truncate text-xs text-slate-500">{c.detail}</p>}
                    </div>
                    <span className={`flex-shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      c.kind === "customer" ? "bg-green-950/50 text-green-400" : "bg-orange-950/50 text-orange-400"
                    }`}>
                      {c.kind === "customer" ? "Cliente" : "Lead"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {error && <p className="border-t border-slate-800 px-5 py-2 text-xs text-red-400">{error}</p>}
      </div>
    </div>
  );
}

// ─── Avatar ───────────────────────────────────────────────────────────────────

export function WaAvatar({ initials, color, size = "md" }: { initials: string; color: string; size?: "sm" | "md" | "lg" }) {
  const sizes = { sm: "h-8 w-8 text-xs", md: "h-10 w-10 text-sm", lg: "h-12 w-12 text-base" };
  return (
    <div className={`${sizes[size]} ${color} flex flex-shrink-0 items-center justify-center rounded-full font-semibold text-white`}>
      {initials}
    </div>
  );
}

// ─── Create Lead Modal ────────────────────────────────────────────────────────

interface LeadForm {
  first_name: string;
  last_name: string;
  phone: string;
  email: string;
  company: string;
}

export function CreateLeadModal({
  conversation,
  onClose,
  onSuccess,
}: {
  conversation: WaConversation;
  onClose: () => void;
  onSuccess: (leadId: string) => void;
}) {
  const { tokens, organization } = useAuthStore();
  const hasName = conversation.contact_name !== conversation.phone;
  const nameParts = hasName ? conversation.contact_name.trim().split(/\s+/) : [];
  const [form, setForm] = useState<LeadForm>({
    first_name: nameParts[0] ?? "",
    last_name: nameParts.slice(1).join(" "),
    phone: conversation.phone,
    email: "",
    company: "",
  });
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: () =>
      crmApi.createLead(tokens!.access, String(organization!.id), {
        first_name: form.first_name,
        last_name:  form.last_name,
        phone:      form.phone,
        email:      form.email || undefined,
        company:    form.company || undefined,
        source:     "whatsapp",
      }),
    onSuccess: (lead) => onSuccess(lead.id),
    onError: (e) => setError(e instanceof Error ? e.message : "Error al crear el lead"),
  });

  const set = (k: keyof LeadForm, v: string) => setForm((p) => ({ ...p, [k]: v }));
  const inputCls = "w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-200 placeholder-slate-500 focus:border-orange-500 focus:outline-none focus:ring-1 focus:ring-orange-500/30";
  const labelCls = "mb-1 block text-xs font-medium text-slate-400";

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div className="relative z-10 w-full max-w-md rounded-2xl border border-slate-800 bg-slate-950 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-orange-500/20">
              <UserPlus className="h-4 w-4 text-orange-400" />
            </div>
            <div>
              <h3 className="font-semibold text-slate-100">Crear Lead</h3>
              <p className="text-xs text-slate-500">Desde conversación de WhatsApp</p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-full p-1 text-slate-400 hover:bg-slate-800">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-5">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Nombre *</label>
              <input className={inputCls} value={form.first_name} onChange={(e) => set("first_name", e.target.value)} placeholder="Carlos" />
            </div>
            <div>
              <label className={labelCls}>Apellido</label>
              <input className={inputCls} value={form.last_name} onChange={(e) => set("last_name", e.target.value)} placeholder="Méndez" />
            </div>
          </div>
          <div>
            <label className={labelCls}>Teléfono</label>
            <input className={inputCls} value={form.phone} onChange={(e) => set("phone", e.target.value)} placeholder="+502 5555 0000" />
          </div>
          <div>
            <label className={labelCls}>Email</label>
            <input className={inputCls} value={form.email} onChange={(e) => set("email", e.target.value)} placeholder="carlos@empresa.com" type="email" />
          </div>
          <div>
            <label className={labelCls}>Empresa</label>
            <input className={inputCls} value={form.company} onChange={(e) => set("company", e.target.value)} placeholder="Nombre de la empresa" />
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 px-3 py-2">
            <p className="text-xs text-slate-500">
              <span className="font-medium text-slate-400">Fuente:</span> WhatsApp — se registrará automáticamente
            </p>
          </div>
          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-800 px-5 py-4">
          <Button variant="ghost" size="sm" onClick={onClose}>Cancelar</Button>
          <Button
            size="sm"
            disabled={!form.first_name.trim() || mutation.isPending}
            onClick={() => mutation.mutate()}
            className="gap-1.5 bg-orange-600 text-white hover:bg-orange-500"
          >
            {mutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <UserPlus className="h-3.5 w-3.5" />}
            Crear Lead
          </Button>
        </div>
      </div>
    </div>
  );
}

// ─── Chat ─────────────────────────────────────────────────────────────────────

/**
 * Full WhatsApp conversation: header with actions, message thread (all media
 * types) and composer with AI assist. Used by /dashboard/whatsapp and the
 * omnichannel inbox. Render it with `key={conv.id}` so state resets per chat.
 */
export function WhatsAppChat({
  conv,
  onDeleted,
  onLeadCreated,
}: {
  conv: WaConversation;
  onDeleted?: () => void;
  onLeadCreated?: (leadId: string) => void;
}) {
  const { tokens, organization } = useAuthStore();
  const token = tokens?.access ?? "";
  const orgId = organization?.id ? String(organization.id) : "";
  const queryClient = useQueryClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const [input, setInput] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [showMenu, setShowMenu] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showCreateLead, setShowCreateLead] = useState(false);
  const [showLink, setShowLink] = useState(false);
  const [copied, setCopied] = useState(false);

  const canReply = !!conv.last_inbound_id;
  const windowOpen = isReplyWindowOpen(conv);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["whatsapp-messages"] });
  const refreshCounts = () => queryClient.invalidateQueries({ queryKey: ["unread-counts"] });
  const refreshContacts = () => queryClient.invalidateQueries({ queryKey: ["whatsapp-contacts"] });
  const showProfileName = !!conv.profile_name && conv.profile_name !== conv.contact_name;

  // Keep the view pinned to the latest message
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [conv.messages.length]);

  // Mark as read while open (also catches messages arriving via polling)
  const unreadKey = conv.unread_ids.join(",");
  useEffect(() => {
    if (!token || conv.unread_ids.length === 0) return;
    inboxApi.bulkMarkRead(token, orgId, conv.unread_ids)
      .then(() => { refresh(); refreshCounts(); })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unreadKey]);

  // Close menu on outside click
  useEffect(() => {
    if (!showMenu) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setShowMenu(false);
        setConfirmDelete(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showMenu]);

  const sendMutation = useMutation({
    mutationFn: (body: string) => inboxApi.replyMessage(token, orgId, conv.last_inbound_id!, body),
    onSuccess: (sent) => {
      setInput("");
      queryClient.setQueryData<Message[]>(whatsappMessagesKey(orgId), (old) =>
        old ? [sent, ...old.filter((m) => m.id !== sent.id)] : old
      );
      refresh();
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => inboxApi.bulkDeleteMessages(token, orgId, conv.message_ids),
    onSuccess: () => {
      setShowMenu(false);
      onDeleted?.();
      refresh();
      refreshCounts();
    },
  });

  const handleSend = () => {
    const body = input.trim();
    if (!body || !canReply || sendMutation.isPending) return;
    sendMutation.mutate(body);
  };

  const handleCopyPhone = () => {
    navigator.clipboard.writeText(conv.phone).catch(() => {});
    setCopied(true);
    setShowMenu(false);
    setTimeout(() => setCopied(false), 2000);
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

  const menuItem = "flex w-full items-center gap-2.5 px-4 py-2.5 text-sm text-slate-200 transition-colors hover:bg-slate-800";

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Header */}
      <div className="flex items-center gap-3 border-b border-slate-800 bg-slate-950 px-4 py-3">
        <WaAvatar initials={conv.avatar_initials} color={conv.avatar_color} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            {conv.crm ? (
              <Link
                href={crmRecordHref(conv.crm)}
                title={`Abrir ficha del ${conv.crm.kind === "customer" ? "cliente" : "lead"}`}
                className="truncate font-semibold text-slate-100 hover:text-orange-400 hover:underline"
              >
                {conv.contact_name}
              </Link>
            ) : (
              <p className="truncate font-semibold text-slate-100">{conv.contact_name}</p>
            )}
            {conv.crm && (
              <span className={`flex-shrink-0 rounded-full px-1.5 py-px text-[10px] font-medium ${
                conv.crm.kind === "customer" ? "bg-green-950/50 text-green-400" : "bg-orange-950/50 text-orange-400"
              }`}>
                {conv.crm.kind === "customer" ? "Cliente" : "Lead"}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500">
            {showProfileName && <span className="italic text-slate-400">~{conv.profile_name}</span>}
            {showProfileName && <span className="text-slate-700">·</span>}
            <Phone className="h-3 w-3" />
            <span>{conv.phone}</span>
            <span className="text-slate-700">·</span>
            <MessageCircle className="h-3 w-3 text-green-500" />
            <span className="text-green-500">WhatsApp</span>
            {copied && <span className="text-green-400">· ¡Copiado!</span>}
          </div>
        </div>
        <div className="relative" ref={menuRef}>
          <button
            onClick={() => { setShowMenu((v) => !v); setConfirmDelete(false); }}
            className="rounded-full p-2 text-slate-400 transition-colors hover:bg-slate-800"
            aria-label="Opciones de la conversación"
          >
            <MoreVertical className="h-4 w-4" />
          </button>
          {showMenu && (
            <div className="absolute right-0 top-9 z-30 w-56 rounded-xl border border-slate-700 bg-slate-900 py-1 shadow-xl">
              {conv.crm ? (
                <Link href={crmRecordHref(conv.crm)} className={menuItem}>
                  {conv.crm.kind === "customer" ? <UserCheck className="h-4 w-4 text-green-400" /> : <Users className="h-4 w-4 text-orange-400" />}
                  Ver ficha del {conv.crm.kind === "customer" ? "cliente" : "lead"}
                </Link>
              ) : (
                <button onClick={() => { setShowCreateLead(true); setShowMenu(false); }} className={menuItem}>
                  <UserPlus className="h-4 w-4 text-orange-400" />
                  Crear Lead
                </button>
              )}
              <button onClick={() => { setShowLink(true); setShowMenu(false); }} className={menuItem}>
                <Link2 className="h-4 w-4 text-slate-400" />
                {conv.crm ? "Vincular a otro registro" : "Vincular a existente"}
              </button>
              <button onClick={handleCopyPhone} className={menuItem}>
                <Copy className="h-4 w-4 text-slate-400" />
                Copiar teléfono
              </button>
              <div className="my-1 border-t border-slate-800" />
              {!confirmDelete ? (
                <button onClick={() => setConfirmDelete(true)} className={`${menuItem} text-red-400`}>
                  <Trash2 className="h-4 w-4" />
                  Eliminar conversación
                </button>
              ) : (
                <div className="flex items-center gap-2 px-4 py-2">
                  <span className="flex-1 text-xs text-red-400">¿Eliminar el chat completo?</span>
                  <button
                    onClick={() => deleteMutation.mutate()}
                    disabled={deleteMutation.isPending}
                    className="rounded bg-red-600 px-2 py-0.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                  >
                    {deleteMutation.isPending ? "..." : "Sí"}
                  </button>
                  <button onClick={() => setConfirmDelete(false)} className="rounded px-2 py-0.5 text-xs text-slate-400 hover:bg-slate-800">
                    No
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Not in CRM yet */}
      {!conv.crm && (
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 bg-slate-900/80 px-4 py-2 text-xs">
          <span className="flex-1 text-slate-400">
            Este número no está en tu CRM{conv.profile_name ? ". El nombre es el de su perfil de WhatsApp." : "."}
          </span>
          <button
            onClick={() => setShowCreateLead(true)}
            className="flex items-center gap-1 rounded-full border border-orange-500/40 px-2.5 py-1 font-medium text-orange-400 transition-colors hover:bg-orange-500/10"
          >
            <UserPlus className="h-3.5 w-3.5" /> Crear lead
          </button>
          <button
            onClick={() => setShowLink(true)}
            className="flex items-center gap-1 rounded-full border border-slate-700 px-2.5 py-1 font-medium text-slate-300 transition-colors hover:bg-slate-800"
          >
            <Link2 className="h-3.5 w-3.5" /> Vincular a existente
          </button>
        </div>
      )}

      {/* Thread */}
      <div ref={scrollRef} className="flex-1 space-y-1.5 overflow-y-auto px-3 py-4 sm:px-6">
        {conv.messages.map((msg, i) => {
          const prev = conv.messages[i - 1];
          const newDay = !prev || dayLabel(prev.received_at) !== dayLabel(msg.received_at);
          const outbound = msg.direction === "outbound";
          const grouped = !newDay && prev?.direction === msg.direction;
          const bare = msg.msg_type === "sticker" && !!msg.meta.media;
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
                  className={`max-w-[85%] rounded-2xl px-3 py-2 sm:max-w-[65%] ${
                    bare
                      ? outbound ? "text-white" : "text-slate-100"
                      : outbound
                        ? `bg-green-600 text-white shadow-sm ${grouped ? "" : "rounded-tr-sm"}`
                        : `bg-slate-800 text-slate-100 shadow-sm ${grouped ? "" : "rounded-tl-sm"}`
                  }`}
                >
                  <WhatsAppMessageBody msg={msg} />
                  <div className={`mt-0.5 flex items-center justify-end gap-1 ${outbound && !bare ? "text-white/70" : "text-slate-400"}`}>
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
            placeholder={canReply ? "Escribe un mensaje..." : "Solo puedes responder a conversaciones iniciadas por el contacto"}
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

      {showCreateLead && (
        <CreateLeadModal
          conversation={conv}
          onClose={() => setShowCreateLead(false)}
          onSuccess={(id) => {
            setShowCreateLead(false);
            refreshContacts();
            onLeadCreated?.(id);
          }}
        />
      )}

      {showLink && (
        <LinkContactModal
          conversation={conv}
          onClose={() => setShowLink(false)}
          onLinked={() => { setShowLink(false); refreshContacts(); }}
        />
      )}
    </div>
  );
}
