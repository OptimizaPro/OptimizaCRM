import type { Message, WhatsAppCrmRef, WhatsAppMessageMeta } from "@/lib/api";

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface WaMessage {
  id: string;
  body: string;
  direction: "inbound" | "outbound";
  received_at: string;    // ISO date — used for day separators
  timestamp: string;      // formatted short time
  status?: "sent" | "delivered" | "read";
  raw_id: string;         // backend message id for reply
  msg_type: string;       // text | image | audio | video | document | sticker | contacts | location | reaction | ...
  meta: WhatsAppMessageMeta;
}

export interface WaConversation {
  id: string;             // wa_id (phone without +)
  contact_name: string;   // CRM name if linked, else WhatsApp profile name, else phone
  profile_name: string | null; // name the contact set in their own WhatsApp profile
  crm: WhatsAppCrmRef | null;  // Lead/Customer this number belongs to
  phone: string;
  avatar_initials: string;
  avatar_color: string;
  last_message: string;
  last_direction: "inbound" | "outbound";
  last_time: string;
  last_at: string;        // ISO date of the last message
  unread: number;
  unread_ids: string[];
  message_ids: string[];
  messages: WaMessage[];
  last_inbound_id: string | null; // id of last inbound message for reply
  last_inbound_at: string | null;
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

const AVATAR_COLORS = [
  "bg-emerald-500", "bg-violet-500", "bg-blue-500",
  "bg-rose-500", "bg-amber-500", "bg-teal-500", "bg-indigo-500",
];

export function colorFor(id: string) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) & 0xffff;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

export function initialsFor(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function formatTime(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 86400000;
  if (d.getTime() >= startOfToday) return d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
  if (d.getTime() >= startOfToday - dayMs) return "Ayer";
  if (d.getTime() >= startOfToday - 6 * dayMs) return d.toLocaleDateString("es-ES", { weekday: "short" });
  return d.toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" });
}

export function formatClock(iso: string) {
  return new Date(iso).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
}

/** Label for the day separator in a chat ("Hoy", "Ayer", "lunes, 3 de marzo"). */
export function dayLabel(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (t === startOfToday) return "Hoy";
  if (t === startOfToday - 86400000) return "Ayer";
  return d.toLocaleDateString("es-ES", {
    weekday: "long", day: "numeric", month: "long",
    ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

/** Contact key of a WhatsApp message: the other party's phone, digits only. */
export function contactKeyOf(msg: Message): string {
  const raw =
    msg.metadata?.wa_id ||
    (msg.direction === "inbound" ? msg.from_address : msg.to_address) ||
    "";
  return raw.replace(/^\+/, "");
}

/**
 * Groups WhatsApp messages by contact into chat conversations, most recent first.
 * `contacts` (wa_id → CRM record) makes the CRM name win over the WhatsApp profile name.
 */
export function buildConversations(
  messages: Message[],
  contacts: Record<string, WhatsAppCrmRef> = {},
): WaConversation[] {
  const map = new Map<string, { msgs: Message[]; name: string | null }>();

  for (const msg of messages) {
    const waId = contactKeyOf(msg);
    if (!waId) continue;
    if (!map.has(waId)) map.set(waId, { msgs: [], name: null });
    const entry = map.get(waId)!;
    entry.msgs.push(msg);
    // prefer inbound sender_name as the display name
    if (msg.direction === "inbound" && msg.metadata?.sender_name) {
      entry.name = msg.metadata.sender_name;
    }
  }

  const convs: WaConversation[] = [];

  map.forEach(({ msgs, name }, waId) => {
    const sorted = [...msgs].sort(
      (a, b) => new Date(a.received_at).getTime() - new Date(b.received_at).getTime()
    );
    const last = sorted[sorted.length - 1];
    const unreadMsgs = sorted.filter((m) => m.direction === "inbound" && !m.is_read);
    const lastInbound = [...sorted].reverse().find((m) => m.direction === "inbound");
    const phone = "+" + waId;
    const crm = contacts[waId] ?? null;
    const crmName = crm?.name?.trim() || null;
    const displayName = crmName ?? name ?? phone;

    convs.push({
      id: waId,
      contact_name: displayName,
      profile_name: name,
      crm,
      phone,
      avatar_initials: initialsFor(crmName ?? name ?? waId.slice(-2)),
      avatar_color: colorFor(waId),
      last_message: last.body_text,
      last_direction: last.direction,
      last_time: formatTime(last.received_at),
      last_at: last.received_at,
      unread: unreadMsgs.length,
      unread_ids: unreadMsgs.map((m) => m.id),
      message_ids: sorted.map((m) => m.id),
      messages: sorted.map((m) => ({
        id: m.id,
        raw_id: m.id,
        body: m.body_text,
        direction: m.direction,
        received_at: m.received_at,
        timestamp: formatClock(m.received_at),
        status: m.direction === "outbound" ? "sent" : undefined,
        msg_type: m.metadata?.msg_type || "text",
        meta: m.metadata ?? {},
      })),
      last_inbound_id: lastInbound?.id ?? null,
      last_inbound_at: lastInbound?.received_at ?? null,
    });
  });

  convs.sort((a, b) => new Date(b.last_at).getTime() - new Date(a.last_at).getTime());
  return convs;
}

/** Dashboard URL of the CRM record behind a conversation (opens its panel). */
export function crmRecordHref(crm: WhatsAppCrmRef): string {
  return crm.kind === "customer"
    ? `/dashboard/customers?open=${crm.id}`
    : `/dashboard/leads?open=${crm.id}`;
}

/** Meta only allows free-form replies within 24 h of the contact's last message. */
export function isReplyWindowOpen(conv: WaConversation): boolean {
  if (!conv.last_inbound_at) return false;
  return Date.now() - new Date(conv.last_inbound_at).getTime() < 24 * 3600 * 1000;
}
